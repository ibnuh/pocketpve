import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { Config } from "./config.ts";
import { CT_UPGRADE_LABEL } from "./ct-updates.ts";
import type { Host, Hosts } from "./hosts.ts";
import { NODE_NAME, clientIp, forwardedHost, hostAllowed, isHttps, parseVmid } from "./http.ts";
import { whoFromHeaders } from "./activity/device.ts";
import type { Activity } from "./activity/log.ts";
import type { ActivityGuest } from "./activity/types.ts";
import { PveError } from "./pve.ts";
import { Sessions } from "./auth/sessions.ts";
import type { Session } from "./session.ts";
import { MAX_QUEUED_BYTES, onBrowserMessage, parseTermFrame, sshShellCommand, stop, toBuffer } from "./shell.ts";
import { createOutput } from "./term-output.ts";
import { createVncLogin, type VncLogin } from "./vnc-login.ts";
import type { AppLock } from "./auth/applock.ts";

const KEEPALIVE_MS = 30_000;
const VNC_PENDING_MS = 30_000;
const HIGH_WATER = 4 * 1024 * 1024;
/** Browser frames: terminal input and resizes, VNC key/pointer events. All tiny. */
export const MAX_BROWSER_FRAME = 1024 * 1024;
/** Open console websockets, and VNC sessions waiting for their browser. */
export const MAX_CONSOLES = 16;
export const MAX_PENDING_VNC = 8;
/** Browser sockets are pinged this often and dropped when the previous ping went unanswered. */
const HEARTBEAT_MS = 30_000;
/** Heartbeats a socket paused for backpressure may miss before it is dropped anyway. */
const MAX_PAUSED_BEATS = 4;
/** Pings in a row a Proxmox host may leave unanswered before its console is closed. */
const MAX_UNANSWERED = 2;
/** A console closed for lock or sign-out is cut off when the browser has not answered by then. */
const CLOSE_GRACE_MS = 3000;

export type TermKind = "node" | "upgrade" | "ct-upgrade" | "lxc" | "qemu";
export interface TermTarget {
  kind: TermKind;
  node: string;
  vmid: number | null;
}

export function parseTermTarget(params: URLSearchParams): TermTarget | null {
  const kind = params.get("kind");
  const node = params.get("node") ?? "";
  if ((kind !== "node" && kind !== "upgrade" && kind !== "ct-upgrade" && kind !== "lxc" && kind !== "qemu") || !NODE_NAME.test(node)) return null;
  if (kind === "node" || kind === "upgrade") return params.has("vmid") ? null : { kind, node, vmid: null };
  const vmid = parseVmid(params.get("vmid"));
  return vmid === null ? null : { kind, node, vmid };
}

/** `&cols=<n>&rows=<n>`: the size to start with, as the resize frame the browser would send. */
function initialResize(params: URLSearchParams): Buffer | null {
  const frame = Buffer.from(`1:${params.get("cols")}:${params.get("rows")}:`);
  return parseTermFrame(frame) ? frame : null;
}

/**
 * Browsers always send Origin on websocket handshakes; it must name the host we were reached
 * on (Host, or a trusted proxy's X-Forwarded-Host). With the connection (`req`) at hand the
 * scheme must match too: an http:// page on the same host name cannot open an https console.
 */
export function sameOrigin(headers: IncomingMessage["headers"], req?: IncomingMessage, trustedProxies: readonly string[] = []): boolean {
  const origin = headers.origin;
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  const originHost = url.host.toLowerCase();
  if (req && url.protocol !== (isHttps(req, trustedProxies) ? "https:" : "http:")) return false;
  const host = headers.host?.split(",")[0]?.trim().toLowerCase();
  return host === originHost || forwardedHost({ "x-forwarded-host": headers["x-forwarded-host"] }, req, trustedProxies) === originHost;
}

/**
 * What a terminal answers by itself when the program on the other end asks, one or more of them:
 * cursor position, device attributes, status, mode and window size, focus in and out, and the
 * OSC (colours) and DCS (settings) answers.
 */
const TERMINAL_REPLIES =
  /^(?:\x1b\[(?:\??\d+;\d+R|[?>][\d;]*c|0n|\??\d+;\d+\$y|[468];\d+;\d+t|[IO])|\x1b\]\d[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

/**
 * Whether a terminal frame is the person at the device: input that is not the terminal's own
 * answer. Sizes, acks and the like are the page's doing, and a guest that writes queries must
 * not keep an unattended session unlocked.
 */
function typedByPerson(frame: Buffer): boolean {
  const parsed = parseTermFrame(frame);
  return parsed?.type === "input" && !TERMINAL_REPLIES.test(parsed.data.toString("utf8"));
}

/** Length of the RFB client message at `at`; undefined for an unknown or cut off header. */
function rfbLength(frame: Buffer, at: number): number | undefined {
  const has = (bytes: number) => at + bytes <= frame.length;
  switch (frame[at]) {
    case 0: // SetPixelFormat
      return 20;
    case 2: // SetEncodings
      return has(4) ? 4 + 4 * frame.readUInt16BE(at + 2) : undefined;
    case 3: // FramebufferUpdateRequest
    case 150: // EnableContinuousUpdates
      return 10;
    case 4: // KeyEvent
      return 8;
    case 5: // PointerEvent, one byte longer in its extended form
      return has(2) ? (frame[at + 1]! & 0x80 ? 7 : 6) : undefined;
    case 6: // ClientCutText, a negative length in its extended form
      return has(8) ? 8 + Math.abs(frame.readInt32BE(at + 4)) : undefined;
    case 248: // ClientFence
      return has(9) ? 9 + frame[at + 8]! : undefined;
    case 250: // xvp
      return 4;
    case 251: // SetDesktopSize
      return has(7) ? 8 + 16 * frame[at + 6]! : undefined;
    case 255: // QEMU, of which only the extended key event is used
      return has(2) && frame[at + 1] === 0 ? 12 : undefined;
    default:
      return undefined;
  }
}

/**
 * Whether a VNC frame (one or more RFB messages) holds a key, pointer or paste. The viewer asks
 * for screen updates by itself for as long as the screen changes, which must not keep an
 * unattended session unlocked. Of the extended clipboard messages only "notify" is a paste:
 * the viewer sends the others in answer to the guest.
 */
function vncByPerson(frame: Buffer): boolean {
  for (let at = 0; at < frame.length; ) {
    const type = frame[at];
    const length = rfbLength(frame, at);
    if (length === undefined) return false;
    // A long paste goes out in several frames: its header is enough.
    if (type === 6 && (frame.readInt32BE(at + 4) >= 0 || frame[at + 8] === 0x08)) return true;
    if (at + length > frame.length) return false;
    if (type === 4 || type === 5 || type === 255) return true;
    at += length;
  }
  return false;
}

/** Forwards binary data and pauses the source while the sink is backed up (slow phone link). */
function forward(from: WebSocket, to: WebSocket, data: Buffer): void {
  if (to.readyState !== WebSocket.OPEN || !data.length) return;
  to.send(data, { binary: true }, () => {
    if (from.isPaused && to.bufferedAmount < HIGH_WATER / 4) from.resume();
  });
  if (to.bufferedAmount > HIGH_WATER && !from.isPaused) from.pause();
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Tells the terminal why it gets no session, and closes it. */
function refuse(browser: WebSocket, message: string): void {
  if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify({ type: "error", message }));
  stop(browser);
}

interface PendingVnc {
  label: string;
  host: Host;
  node: string;
  vmid: number;
  upstream: WebSocket;
  login: VncLogin;
  buffered: Buffer[];
  /** Fills `buffered` until the browser is there. */
  hold: (data: RawData) => void;
  timer: NodeJS.Timeout;
}

export interface ConsoleLimits {
  maxConsoles?: number;
  maxPendingVnc?: number;
  heartbeatMs?: number;
  closeGraceMs?: number;
}

/**
 * Consoles for every host. A host's `shells`, when set, serve `kind=node` terminals for the node
 * its URL points at (the machine its SSH target reaches); every other terminal goes through PVE
 * termproxy. A host's `upgrades` serve `kind=upgrade` (apt-get dist-upgrade over SSH) for that
 * node only: PVE's own termproxy `cmd=upgrade` gives an API token nothing but a login prompt, so
 * there is no fallback. A host's `ctUpgrades` serve `kind=ct-upgrade` (the same inside a container,
 * over `pct exec`), also without one. The websocket names its host in the `host` query parameter.
 */
export function createConsoles(
  config: Config,
  hosts: Hosts,
  limits: ConsoleLimits = {},
  activity: Activity | null = null,
  lock: AppLock | null = null,
  signedIn: Sessions = Sessions.memory(config.sessionKey),
) {
  const { maxConsoles = MAX_CONSOLES, maxPendingVnc = MAX_PENDING_VNC, heartbeatMs = HEARTBEAT_MS, closeGraceMs = CLOSE_GRACE_MS } = limits;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_BROWSER_FRAME });
  // A phone that drops off the network never sends a close; without this its console (and
  // one of the few SSH shells) would stay open until TCP gives up, which can take hours.
  const alive = new WeakSet<WebSocket>();
  // The session behind each open console: the heartbeat closes the ones that locked or ran out.
  const sessions = new WeakMap<WebSocket, Session>();
  const pausedBeats = new WeakMap<WebSocket, number>();
  /** Closes a console of a session that locked or signed out, soon also when the browser does not answer. */
  const shut = (ws: WebSocket) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.close(1008, "Locked");
    if (ws.isPaused) ws.resume(); // paused for backpressure: let the close handshake through
    const timer = setTimeout(() => ws.terminate(), closeGraceMs);
    ws.once("close", () => clearTimeout(timer));
  };
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const session = sessions.get(ws);
      // Asked of every session: the lock may have been turned on after the console opened.
      if (session && (lock?.state(session).locked || session.exp * 1000 <= Date.now())) {
        shut(ws);
        continue;
      }
      // A socket paused for backpressure does not read its pongs: it is busy, not gone. But
      // only for a few beats, or one whose peer vanished while paused would never go.
      if (!alive.has(ws)) {
        const beats = (pausedBeats.get(ws) ?? 0) + 1;
        if (!ws.isPaused || beats > MAX_PAUSED_BEATS) {
          ws.terminate();
          continue;
        }
        pausedBeats.set(ws, beats);
      } else pausedBeats.delete(ws);
      alive.delete(ws);
      ws.ping();
    }
    beatUpstreams();
  }, heartbeatMs);
  heartbeat.unref();
  // The consoles of each session, closed the moment it locks or signs out.
  const bySid = new Map<string, Set<WebSocket>>();
  lock?.onLock((sid) => {
    for (const ws of bySid.get(sid) ?? []) shut(ws);
  });
  // "Sign out other devices": every console opened with an older cookie closes. That includes
  // this device's own, which a copy of its cookie could have opened.
  signedIn.onEndOthers((before) => {
    for (const ws of wss.clients) if ((sessions.get(ws)?.iat ?? 0) <= before) shut(ws);
  });
  const accept = (ws: WebSocket, session: Session, byPerson: (frame: Buffer) => boolean) => {
    ws.on("error", () => {}); // until a bridge attaches its own; an unhandled one would crash the server
    alive.add(ws);
    ws.on("pong", () => alive.add(ws));
    sessions.set(ws, session);
    const sid = session.sid;
    if (!lock || !sid) return;
    const set = bySid.get(sid) ?? new Set<WebSocket>();
    set.add(ws);
    bySid.set(sid, set);
    ws.once("close", () => {
      set.delete(ws);
      if (!set.size && bySid.get(sid) === set) bySid.delete(sid);
    });
    // What a person does in a console is activity; once the time is up the console closes
    // instead. What the page or the viewer sends by itself is not.
    // Registered before any bridge, so a frame that finds the session locked reaches none of them.
    onBrowserMessage(ws, (data) => {
      if (lock.state(session).locked) shut(ws);
      else if (byPerson(toBuffer(data))) lock.touch(session);
    });
  };
  const pendingVnc = new Map<string, PendingVnc>();
  const upstreams = new Set<WebSocket>();
  /** Pings each upstream left without a sign of life since; kept only for those that answer pings. */
  const unanswered = new Map<WebSocket, number>();

  function track(upstream: WebSocket): WebSocket {
    upstreams.add(upstream);
    upstream.once("close", () => {
      upstreams.delete(upstream);
      unanswered.delete(upstream);
    });
    upstream.on("pong", () => unanswered.set(upstream, 0));
    // In a flood the answer waits behind megabytes of output.
    upstream.on("message", () => unanswered.has(upstream) && unanswered.set(upstream, 0));
    return upstream;
  }

  /**
   * A host that lost power or its network closes nothing, and TCP takes a quarter of an hour to
   * give up. Only an upstream that has answered a ping before is held to it, and not while it is
   * paused: then nothing it sends is read.
   */
  function beatUpstreams(): void {
    for (const up of upstreams) {
      if (up.readyState !== WebSocket.OPEN || up.isPaused) continue;
      const missed = unanswered.get(up);
      if (missed !== undefined && missed >= MAX_UNANSWERED) {
        up.emit("error", new Error("the Proxmox host stopped answering"));
        up.terminate();
        continue;
      }
      if (missed !== undefined) unanswered.set(up, missed + 1);
      up.ping();
    }
  }

  function session(label: string) {
    const started = Date.now();
    console.log(`console open ${label}`);
    let done = false;
    return (why?: string) => {
      if (done) return;
      done = true;
      const secs = Math.round((Date.now() - started) / 1000);
      console.log(`console close ${label} after ${secs}s${why ? ` (${why})` : ""}`);
    };
  }

  /**
   * In a cluster only the local node is behind the host's SSH target. Frames that arrive while
   * that is looked up (the first resize) are held; `replay` hands them to whoever attached since.
   */
  async function localNodeHolding(browser: WebSocket, { pve }: Host): Promise<{ local: string | null; replay: () => void }> {
    const early = holding(browser);
    const local = await pve.localNode();
    early.stop();
    return { local, replay: early.replay };
  }

  function holding(browser: WebSocket): { stop: () => void; replay: () => void } {
    const early: [RawData, boolean][] = [];
    let earlyBytes = 0;
    const hold = (data: RawData, isBinary: boolean) => {
      earlyBytes += toBuffer(data).length;
      if (earlyBytes <= MAX_QUEUED_BYTES) early.push([data, isBinary]);
    };
    const listener = onBrowserMessage(browser, hold);
    return { stop: () => void browser.off("message", listener), replay: () => early.forEach(([data, isBinary]) => browser.emit("message", data, isBinary)) };
  }

  async function openTerm(browser: WebSocket, host: Host, target: TermTarget): Promise<void> {
    const { shells } = host;
    if (target.kind === "upgrade") return openUpgrade(browser, host, target.node);
    if (target.kind === "ct-upgrade") throw new Error("ct-upgrade terminals are opened by openCtUpgrade");
    if (target.kind !== "node" || !shells) return bridgeTerm(browser, host, target);
    const { local, replay } = await localNodeHolding(browser, host);
    if (local === null || local === target.node) shells.attach(browser, `shell nodes/${target.node}`);
    else void bridgeTerm(browser, host, target);
    replay();
  }

  /** Never falls back to termproxy: with an API token that would be a login prompt, not apt. */
  async function openUpgrade(browser: WebSocket, host: Host, node: string): Promise<void> {
    const { upgrades } = host;
    if (!upgrades) return refuse(browser, "Upgrading from PocketPVE needs SSH_TARGET (and python3 on the PocketPVE machine).");
    const { local, replay } = await localNodeHolding(browser, host);
    if (local !== null && local !== node) return refuse(browser, `Only ${local}, the node behind SSH_TARGET, can be upgraded from here.`);
    upgrades.attach(browser, `upgrade nodes/${node}`);
    replay();
  }

  /**
   * apt-get dist-upgrade inside a container. The guards come first, then the container is
   * looked up in the host's own answer: the command is built from that row's id.
   */
  async function openCtUpgrade(browser: WebSocket, host: Host, node: string, vmid: number, opened: (name: string) => void): Promise<void> {
    const { ctUpgrades, ctUpdates } = host;
    if (!ctUpgrades) return refuse(browser, "Updating from PocketPVE needs SSH_TARGET (and python3 on the PocketPVE machine).");
    if (host.config.protectedVmids.includes(vmid)) return refuse(browser, `CT ${vmid} is protected (PROTECTED_VMIDS): PocketPVE only reads it.`);
    const early = holding(browser);
    let ct;
    try {
      ct = await ctUpdates.find(vmid);
    } catch (e) {
      const why = (e as Error).message;
      console.warn(`console: cannot look up CT ${vmid}: ${why}`);
      return refuse(browser, `Cannot look up CT ${vmid}: ${why}`);
    } finally {
      early.stop();
    }
    const args = ct && ct.node === node ? ctUpdates.upgradeArgs(ct.vmid) : null;
    if (!ct || !args) return refuse(browser, `CT ${vmid} is not a running container on the node behind SSH_TARGET.`);
    if (browser.readyState !== WebSocket.OPEN) return;
    opened(ct.name);
    const invalidate = () => ctUpdates.invalidate(ct.vmid);
    ctUpgrades.attach(browser, `upgrade lxc/${ct.vmid}`, {
      command: sshShellCommand(host.config.sshTarget!, host.config.sshPort, args.join(" ")),
      reportExit: `${CT_UPGRADE_LABEL} in CT ${ct.vmid}`,
      onEnd: invalidate,
    });
    invalidate();
    early.replay();
  }

  async function bridgeTerm(browser: WebSocket, { pve }: Host, target: TermTarget): Promise<void> {
    if (browser.readyState !== WebSocket.OPEN) return;
    const base = target.kind === "node" ? `nodes/${target.node}` : `nodes/${target.node}/${target.kind}/${target.vmid}`;
    const logClose = session(`term ${base}`);
    let upstream: WebSocket | undefined;
    let keepalive: NodeJS.Timeout | undefined;
    let ready = false;
    let closed = false;
    let head = Buffer.alloc(0);
    const queued: string[] = [];
    let queuedBytes = 0;
    const output = createOutput(browser);

    const close = (why?: string) => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      output.close();
      stop(upstream);
      stop(browser);
      logClose(why);
    };
    const failWith = (message: string) => {
      if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify({ type: "error", message }));
      close(message);
    };

    onBrowserMessage(browser, (data, isBinary) => {
      if (isBinary) return;
      const raw = toBuffer(data);
      const frame = parseTermFrame(raw);
      if (frame?.type === "ack") return output.ack(frame.total);
      if (frame?.type === "skip") return output.skip();
      if (frame?.type === "unwatched") return output.unwatched();
      if (frame?.type === "input") output.typed();
      const text = raw.toString("utf8");
      if (!/^[01]:/.test(text)) return; // only input and resize frames; the keepalive is ours
      if (ready && upstream) {
        // A slow PVE link: stop reading the browser until the upstream has caught up.
        const up = upstream;
        up.send(text, () => {
          if (browser.isPaused && up.bufferedAmount < HIGH_WATER / 4) browser.resume();
        });
        if (up.bufferedAmount > HIGH_WATER && !browser.isPaused) browser.pause();
      } else if (queuedBytes + text.length <= MAX_QUEUED_BYTES) {
        queuedBytes += text.length;
        queued.push(text);
      }
    });
    browser.on("close", () => close());
    browser.on("error", () => close("browser socket error"));

    let ticket: { port: number | string; ticket: string; user: string };
    try {
      const { data } = await pve.request("POST", `${base}/termproxy`, { form: "" });
      ticket = data as typeof ticket;
      if (!ticket?.port || !ticket.ticket || !ticket.user) throw new Error("Proxmox returned no terminal ticket");
    } catch (e) {
      return failWith(errorMessage(e));
    }
    if (closed) return;

    upstream = track(
      pve.websocket(`${base}/vncwebsocket?port=${encodeURIComponent(ticket.port)}&vncticket=${encodeURIComponent(ticket.ticket)}`),
    );
    const up = upstream;
    up.on("open", () => up.send(`${ticket.user}:${ticket.ticket}\n`));
    up.on("message", (data) => {
      const chunk = toBuffer(data);
      if (ready) return output.send(chunk, up);
      // termproxy answers the ticket line with "OK", alone or glued to the first output.
      head = Buffer.concat([head, chunk]);
      if (head.length < 2) return;
      if (head.subarray(0, 2).toString("latin1") !== "OK") return failWith("Proxmox refused the terminal ticket");
      ready = true;
      browser.send(JSON.stringify({ type: "ready" }));
      if (browser.readyState === WebSocket.OPEN) for (const text of queued.splice(0)) up.send(text);
      keepalive = setInterval(() => up.readyState === WebSocket.OPEN && up.send("2"), KEEPALIVE_MS);
      if (head.length > 2) output.send(head.subarray(2), up);
    });
    up.on("error", (e) => failWith(`Console connection failed: ${e.message}`));
    up.on("close", () => (ready ? close() : failWith("Proxmox closed the console before it was ready")));
  }

  /** VNC sessions being opened right now (ticket asked, upstream not open yet). */
  let openingVnc = 0;

  /** Opens the upstream VNC socket right away: PVE only waits about 10 s for a client on the port. */
  async function vnc(host: Host, node: string, vmid: number): Promise<{ id: string; password: string }> {
    // Reserved before any await, so concurrent requests cannot all pass the check.
    if (pendingVnc.size + openingVnc >= maxPendingVnc) throw new PveError(429, "Too many graphical consoles are being opened at once");
    openingVnc++;
    let opened: Awaited<ReturnType<typeof openVncUpstream>>;
    const base = `nodes/${node}/qemu/${vmid}`;
    try {
      opened = await openVncUpstream(host, base);
    } finally {
      openingVnc--;
    }
    const { upstream, login, buffered, hold, password } = opened;

    const id = randomBytes(16).toString("hex");
    const entry: PendingVnc = {
      label: `vnc ${base}`,
      host,
      node,
      vmid,
      upstream,
      login,
      buffered,
      hold,
      timer: setTimeout(() => drop("not opened in time"), VNC_PENDING_MS),
    };
    const drop = (why: string) => {
      if (pendingVnc.get(id) !== entry) return;
      pendingVnc.delete(id);
      clearTimeout(entry.timer);
      upstream.terminate();
      console.log(`console drop ${entry.label} (${why})`);
    };
    // A display that refused the login closes at once. The browser still has to hear why, and asks
    // for a new ticket then: what the display said waits for it, as long as an open one would.
    const gone = (why: string) => void (login.refused || drop(why));
    upstream.on("error", () => gone("upstream error"));
    upstream.on("close", () => gone("upstream closed"));
    pendingVnc.set(id, entry);
    return { id, password };
  }

  async function openVncUpstream({ pve }: Host, base: string) {
    const { data } = await pve.request("POST", `${base}/vncproxy`, { form: "websocket=1" });
    const proxy = data as { port?: number | string; ticket?: unknown; password?: unknown } | null;
    const password = proxy?.password ?? proxy?.ticket;
    if (!proxy?.port || !proxy.ticket || typeof proxy.ticket !== "string" || typeof password !== "string") throw new PveError(502, "Proxmox returned no VNC ticket");

    const upstream = track(
      pve.websocket(`${base}/vncwebsocket?port=${encodeURIComponent(proxy.port)}&vncticket=${encodeURIComponent(proxy.ticket)}`),
    );
    // Listen before the socket opens: the RFB greeting can arrive in the same tick as "open".
    const buffered: Buffer[] = [];
    const login = createVncLogin(password, (bytes) => upstream.readyState === WebSocket.OPEN && upstream.send(bytes, { binary: true }));
    const hold = (d: RawData) => {
      try {
        buffered.push(...login.fromHost(toBuffer(d)));
      } catch (e) {
        console.warn(`console vnc ${base} login failed: ${errorMessage(e)}`);
        upstream.terminate();
      }
    };
    upstream.on("message", hold);
    try {
      await new Promise<void>((resolve, reject) => {
        upstream.once("open", resolve);
        upstream.once("error", (e) => reject(new PveError(502, `VNC connection failed: ${e.message}`)));
        // A close before "open" without an error event must not leave the request hanging.
        upstream.once("close", () => reject(new PveError(502, "VNC connection closed before it opened")));
      });
    } catch (e) {
      upstream.on("error", () => {});
      upstream.terminate();
      throw e;
    }
    return { upstream, login, buffered, hold, password };
  }

  function bridgeVnc(browser: WebSocket, entry: PendingVnc): void {
    const { upstream, login } = entry;
    const logClose = session(entry.label);
    let closed = false;
    const close = (why?: string) => {
      if (closed) return;
      closed = true;
      stop(upstream);
      stop(browser);
      logClose(why);
    };
    upstream.off("message", entry.hold);
    for (const chunk of entry.buffered.splice(0)) forward(upstream, browser, chunk);
    // Thrown in a listener, an error would stop the whole server: here it ends this console.
    const pass = (from: WebSocket, to: WebSocket, take: (bytes: Buffer) => Buffer[]) => (d: RawData) => {
      try {
        for (const bytes of take(toBuffer(d))) forward(from, to, bytes);
      } catch (e) {
        close(`login failed: ${errorMessage(e)}`);
      }
    };
    upstream.on("message", pass(upstream, browser, login.fromHost));
    onBrowserMessage(browser, pass(browser, upstream, (bytes) => [login.fromBrowser(bytes)]));
    upstream.on("close", () => close());
    upstream.on("error", (e) => close(e.message));
    browser.on("close", () => close());
    browser.on("error", () => close("browser socket error"));
    if (upstream.readyState !== WebSocket.OPEN) close("upstream closed");
  }

  /**
   * Activity log: one event when a console opens and one when it closes, with how long it
   * was open. Hooked on the browser socket, so every kind of console and every way of ending
   * one (closed tab, shell exit, refusal, heartbeat timeout, shutdown) is covered.
   */
  function logSession(ws: WebSocket, req: IncomingMessage, host: Host, term: string, node: string, guest: ActivityGuest | null): void {
    if (!activity) return;
    const who = whoFromHeaders(config.sessionKey, req.headers.cookie, req.headers["user-agent"]);
    const ip = clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], config.trustedProxies);
    const common = { kind: "console" as const, ok: true, host: host.id, hostName: host.name, node, ...(guest ? { guest } : {}), ...who, ip, fields: { term } };
    const started = Date.now();
    activity.record({ ...common, action: "console.open" });
    ws.once("close", () => activity.record({ ...common, action: "console.close", durationS: Math.round((Date.now() - started) / 1000) }));
  }

  function reject(socket: Duplex, status: number, reason: string): void {
    // `end` closes our half only, and no timeout of the server covers an upgraded socket: a
    // client that never closes its half would keep it, without having signed in.
    socket.once("finish", () => socket.destroy());
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => {});
    try {
      upgrade(req, socket, head);
    } catch (e) {
      // Anything thrown here would otherwise take the whole server down (it runs outside Hono).
      console.warn(`WS upgrade failed: ${errorMessage(e)}`);
      reject(socket, 400, "Bad Request");
    }
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return reject(socket, 400, "Bad Request");
    }
    const refuse = (status: number, reason: string) => {
      console.warn(`WS ${url.pathname} ${status} ${reason}`);
      reject(socket, status, reason);
    };

    if (!hostAllowed(config.allowedHosts, req.headers.host, req.headers["x-forwarded-host"])) return refuse(421, "Misdirected Request");
    const session = signedIn.fromCookies(req.headers.cookie);
    if (!session || session.ending) return refuse(401, "Unauthorized");
    if (lock?.state(session).locked) return refuse(423, "Locked");
    if (!sameOrigin(req.headers, req, config.trustedProxies)) return refuse(403, "Forbidden");
    if (config.readOnly) return refuse(403, "Forbidden");
    if (wss.clients.size >= maxConsoles) return refuse(503, "Service Unavailable");

    if (url.pathname === "/api/console/term") {
      const target = parseTermTarget(url.searchParams);
      // Browsers cannot set headers on a websocket, so the host comes in the query string.
      const host = hosts.pick(url.searchParams.get("host"));
      if (!target || !host) return refuse(400, "Bad Request");
      return wss.handleUpgrade(req, socket, head, (ws) => {
        accept(ws, session, typedByPerson);
        const guest: ActivityGuest | null = target.vmid === null ? null : { type: target.kind === "qemu" ? "qemu" : "lxc", vmid: target.vmid };
        const log = (name?: string) => logSession(ws, req, host, target.kind, target.node, guest && name ? { ...guest, name } : guest);
        // A container upgrade is recorded once the container is known, with its name.
        if (target.kind !== "ct-upgrade") log();
        const opening = target.kind === "ct-upgrade" ? openCtUpgrade(ws, host, target.node, target.vmid!, log) : openTerm(ws, host, target);
        void opening.catch((e) => {
          console.warn(`console term failed: ${errorMessage(e)}`);
          ws.terminate();
        });
        // As if it were the first frame: whoever opens the terminal is listening by now.
        const size = initialResize(url.searchParams);
        if (size) ws.emit("message", size, false);
      });
    }

    const vncId = /^\/api\/console\/vnc\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
    const entry = vncId ? pendingVnc.get(vncId) : undefined;
    if (!vncId || !entry) return refuse(404, "Not Found");
    pendingVnc.delete(vncId); // single use
    clearTimeout(entry.timer);
    wss.handleUpgrade(req, socket, head, (ws) => {
      accept(ws, session, vncByPerson);
      logSession(ws, req, entry.host, "vnc", entry.node, { type: "qemu", vmid: entry.vmid });
      bridgeVnc(ws, entry);
    });
  }

  function closeAll(): void {
    clearInterval(heartbeat);
    for (const entry of pendingVnc.values()) clearTimeout(entry.timer);
    pendingVnc.clear();
    for (const ws of wss.clients) ws.terminate();
    for (const ws of upstreams) ws.terminate();
    for (const host of hosts.list) {
      host.shells?.closeAll();
      host.upgrades?.closeAll();
      host.ctUpgrades?.closeAll();
    }
  }

  return { vnc, handleUpgrade, closeAll };
}
