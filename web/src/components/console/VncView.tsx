import type RFB from "@novnc/novnc";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Hand,
  Keyboard,
  KeyboardOff,
  Maximize,
  Minimize,
  MousePointer2,
  Power,
  RotateCw,
  Scan,
  SquareTerminal,
  Unplug,
  ZoomIn,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { app, errorMessage } from "../../lib/api.ts";
import { cx } from "../../lib/cx.ts";
import { mutationBlock, useSession } from "../../lib/queries.ts";
import { useHasSerial } from "../../lib/task-queries.ts";
import { wsUrl } from "../../lib/term-socket.ts";
import { Button, ConfirmSheet, IconButton } from "../ui/index.ts";
import { ConsoleFrame, ConsoleOverlay } from "./ConsoleFrame.tsx";
import type { ConnState } from "./ConsoleFrame.tsx";
import { KEYSYM, charKeysym, diffInput, namedKeysym } from "./keysym.ts";
import { HARBOR } from "./term-schemes.ts";
import { useWakeLock } from "./useWakeLock.ts";

export interface VncViewProps {
  node: string;
  vmid: number;
  title: string;
  detail: string;
  backTo: string;
  serialPath: string;
  allowSwitch: boolean;
  currentKey: string;
}

type Mod = "ctrl" | "alt" | "super";
const MOD_KEYS: Record<Mod, { keysym: number; code: string; label: string; name: string }> = {
  ctrl: { keysym: KEYSYM.ControlLeft, code: "ControlLeft", label: "Ctrl", name: "Control" },
  alt: { keysym: KEYSYM.AltLeft, code: "AltLeft", label: "Alt", name: "Alt" },
  super: { keysym: KEYSYM.SuperLeft, code: "MetaLeft", label: "Super", name: "Super (Windows key)" },
};
const NO_MODS: Record<Mod, boolean> = { ctrl: false, alt: false, super: false };

/** The hidden input always holds this, so that Backspace has something to delete (a
 *  phone keyboard does not report Backspace on an empty field). */
const FILLER = "_".repeat(24);

type Conn = { status: ConnState; reason?: string; wasConnected?: boolean };

function ToolKey({
  label,
  active,
  onPress,
  children,
  wide,
}: {
  label: string;
  active?: boolean;
  onPress: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      title={label}
      aria-pressed={active}
      // Do not take focus from the hidden keyboard input (the keyboard would close).
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPress}
      className={cx(
        "no-callout flex h-10 shrink-0 select-none items-center justify-center gap-1 rounded-chip border text-[13px] font-medium leading-none active:bg-surface-3",
        wide ? "min-w-12 px-2.5" : "min-w-10 px-1.5",
        active ? "border-accent bg-accent text-accent-fg" : "border-line bg-surface-2 text-fg",
      )}
    >
      {children}
    </button>
  );
}

/** noVNC display of a VM. Two-step connect (POST for a one-time id + password, then the
 *  websocket); every attempt needs a fresh POST. */
export default function VncView({ node, vmid, title, detail, backTo, serialPath, allowSwitch, currentKey }: VncViewProps) {
  const me = useSession();
  const screen = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const rfb = useRef<RFB | undefined>(undefined);
  const [conn, setConn] = useState<Conn>({ status: "connecting" });
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const [mods, setModsState] = useState(NO_MODS);
  const modsRef = useRef(NO_MODS);
  const [kbd, setKbd] = useState(false);
  const [pan, setPan] = useState(false);
  const [fit, setFit] = useState(true);
  const [full, setFull] = useState(false);
  const [confirmCad, setConfirmCad] = useState(false);
  const viewRef = useRef({ pan, fit });
  viewRef.current = { pan, fit };
  const hasSerial = useHasSerial(node, vmid, true);
  const connected = conn.status === "connected";
  useWakeLock(connected);

  const applyView = useCallback((r: RFB, v: { pan: boolean; fit: boolean }) => {
    r.scaleViewport = v.fit;
    r.clipViewport = !v.fit;
    r.dragViewport = !v.fit && v.pan;
  }, []);

  // Depends only on the target and the attempt counter (Reconnect bumps it).
  useEffect(() => {
    let cancelled = false;
    let instance: RFB | undefined;
    let wasConnected = false;
    let authFailed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setConn({ status: "connecting" });
    // A new session holds no key.
    modsRef.current = NO_MODS;
    setModsState(NO_MODS);

    // Deferred a tick: StrictMode's throw-away first mount must not request a ticket.
    const starter = setTimeout(() => {
      void (async () => {
        let Rfb: typeof RFB;
        let ticket: { id: string; password: string };
        try {
          const [mod, t] = await Promise.all([
            import("@novnc/novnc"),
            app.post<{ id: string; password: string }>("console/vnc", { node, vmid }),
          ]);
          Rfb = mod.default;
          ticket = t;
        } catch (e) {
          if (!cancelled) setConn({ status: "closed", reason: errorMessage(e), wasConnected: false });
          return;
        }
        const el = screen.current;
        if (cancelled || !el) return;
        try {
          instance = new Rfb(el, wsUrl(`/api/console/vnc/${ticket.id}`, window.location), {
            credentials: { password: ticket.password },
            shared: true,
          });
        } catch (e) {
          setConn({ status: "closed", reason: errorMessage(e), wasConnected: false });
          return;
        }
        const r = instance;
        rfb.current = r;
        // The display keeps PocketPVE's dark terminal colours, whatever scheme the text terminal uses.
        r.background = HARBOR.background;
        r.resizeSession = false;
        r.focusOnClick = false; // focus belongs to the hidden input while the keyboard is up
        applyView(r, viewRef.current);

        let failure: string | undefined;
        r.addEventListener("connect", () => {
          if (cancelled) return;
          wasConnected = true;
          retried.current = false;
          setConn({ status: "connected" });
        });
        r.addEventListener("disconnect", (e) => {
          instance = undefined; // already gone: cleanup must not disconnect() it again
          if (cancelled) return;
          const clean = (e as CustomEvent<{ clean?: boolean }>).detail?.clean;
          rfb.current = undefined;
          // Seen in testing: opening a display right after another session for the same
          // VM closed was refused once with "password check failed" (probably the VM's VNC
          // password being replaced per ticket; cause not confirmed). One quiet retry with
          // a fresh ticket, never a loop.
          if (authFailed && !wasConnected && !retried.current) {
            retried.current = true;
            retryTimer = setTimeout(() => setAttempt((n) => n + 1), 900);
            return;
          }
          setConn({
            status: "closed",
            reason: failure ?? (wasConnected ? (clean ? "The display connection was closed" : "Connection lost") : "Could not connect to the display"),
            wasConnected,
          });
        });
        r.addEventListener("securityfailure", (e) => {
          const d = (e as CustomEvent<{ reason?: string; status?: number }>).detail;
          failure = `Authentication failed${d?.reason ? `: ${d.reason}` : ""}`;
          authFailed = true;
        });
        r.addEventListener("credentialsrequired", () => {
          failure = "The display asked for credentials the server did not provide";
          r.disconnect();
        });
      })();
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(starter);
      clearTimeout(retryTimer);
      rfb.current = undefined;
      try {
        instance?.disconnect();
      } catch {
        // already gone
      }
    };
  }, [node, vmid, attempt, applyView]);

  useEffect(() => {
    if (rfb.current) applyView(rfb.current, { pan, fit });
  }, [pan, fit, applyView]);

  // --- keys --------------------------------------------------------------------------------
  const setMods = (next: Record<Mod, boolean>) => {
    modsRef.current = next;
    setModsState(next);
  };
  const releaseMods = () => {
    const r = rfb.current;
    const held = modsRef.current;
    if (!held.ctrl && !held.alt && !held.super) return;
    for (const m of Object.keys(MOD_KEYS) as Mod[]) if (held[m]) r?.sendKey(MOD_KEYS[m].keysym, MOD_KEYS[m].code, false);
    setMods(NO_MODS);
  };
  /** Press + release one key, then let go of the sticky modifiers (one-shot). */
  const tapKey = (keysym: number, code: string | null) => {
    const r = rfb.current;
    if (!r) return;
    r.sendKey(keysym, code);
    releaseMods();
  };
  const toggleMod = (m: Mod) => {
    const r = rfb.current;
    if (!r) return;
    const on = !modsRef.current[m];
    r.sendKey(MOD_KEYS[m].keysym, MOD_KEYS[m].code, on);
    setMods({ ...modsRef.current, [m]: on });
  };
  const typeChar = (ch: string) => {
    const sym = charKeysym(ch);
    if (sym !== undefined) tapKey(sym, null);
  };

  // --- hidden input: the only way to raise a phone keyboard for a <canvas> -------------------
  const last = useRef(FILLER);
  const composing = useRef(false);
  const resetInput = () => {
    const ta = input.current;
    if (!ta) return;
    ta.value = FILLER;
    last.current = FILLER;
    try {
      ta.setSelectionRange(FILLER.length, FILLER.length);
    } catch {
      // not focusable right now
    }
  };
  const onInput = () => {
    const ta = input.current;
    if (!ta) return;
    const { backspaces, added } = diffInput(last.current, ta.value);
    for (let i = 0; i < backspaces; i++) tapKey(KEYSYM.BackSpace, "Backspace");
    for (const ch of added) typeChar(ch);
    last.current = ta.value;
    // While an IME composes, the field must be left alone or the composition breaks.
    if (!composing.current) resetInput();
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 229 / "Unidentified" / "Process": a soft keyboard or IME; the input event has the text.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const named = namedKeysym(e.key);
    if (named) {
      e.preventDefault();
      tapKey(named.keysym, named.code);
      return;
    }
    // Hardware keyboard shortcuts (Ctrl+C ...) produce no input event.
    if ((e.ctrlKey || e.altKey || e.metaKey) && [...e.key].length === 1) {
      const sym = charKeysym(e.key);
      const r = rfb.current;
      if (sym === undefined || !r) return;
      e.preventDefault();
      const held: Mod[] = [];
      if (e.ctrlKey) held.push("ctrl");
      if (e.altKey) held.push("alt");
      if (e.metaKey) held.push("super");
      for (const m of held) r.sendKey(MOD_KEYS[m].keysym, MOD_KEYS[m].code, true);
      r.sendKey(sym, e.code || null);
      for (const m of held.reverse()) r.sendKey(MOD_KEYS[m].keysym, MOD_KEYS[m].code, false);
    }
  };
  const toggleKeyboard = () => {
    const ta = input.current;
    if (!ta) return;
    if (document.activeElement === ta) ta.blur();
    else {
      resetInput();
      ta.focus({ preventScroll: true });
    }
  };

  // --- fullscreen (not available on iPhone Safari: the button is hidden there) --------------
  const canFullscreen = typeof document !== "undefined" && document.fullscreenEnabled === true;
  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
  };

  const reconnect = () => {
    retried.current = false;
    setAttempt((n) => n + 1);
  };
  const cadBlock = mutationBlock(me, vmid);

  return (
    <>
      <ConsoleFrame
        title={title}
        detail={detail}
        state={conn.status}
        backTo={backTo}
        allowSwitch={allowSwitch}
        currentKey={currentKey}
        actions={
          hasSerial ? <IconButton label="Switch to the serial console" icon={<SquareTerminal size={20} />} to={serialPath} /> : undefined
        }
        bar={(area) => (
          <div
            role="toolbar"
            aria-label="Display keys"
            data-testid="vnc-bar"
            className={cx(
              "flex shrink-0 items-center border-t border-line bg-surface py-1 pl-[var(--sal)] pr-[var(--sar)]",
              !(kbd || area.keyboardOpen) && "pb-[calc(var(--sab)+4px)]",
              !connected && "pointer-events-none opacity-50",
            )}
          >
            <div className="shrink-0 border-r border-line px-1">
              <ToolKey label={kbd ? "Hide keyboard" : "Show keyboard"} active={kbd} onPress={toggleKeyboard}>
                {kbd ? <KeyboardOff size={18} aria-hidden /> : <Keyboard size={18} aria-hidden />}
              </ToolKey>
            </div>
            <div className="no-scrollbar flex min-w-0 flex-1 touch-pan-x items-center gap-1 overflow-x-auto overscroll-x-contain px-1">
              <ToolKey label="Escape" wide onPress={() => tapKey(KEYSYM.Escape, "Escape")}>
                Esc
              </ToolKey>
              <ToolKey label="Tab" wide onPress={() => tapKey(KEYSYM.Tab, "Tab")}>
                Tab
              </ToolKey>
              {(Object.keys(MOD_KEYS) as Mod[]).map((m) => (
                <ToolKey key={m} label={`${MOD_KEYS[m].name} (held for the next key)`} wide active={mods[m]} onPress={() => toggleMod(m)}>
                  {MOD_KEYS[m].label}
                </ToolKey>
              ))}
              <ToolKey label="Send Ctrl+Alt+Del" wide onPress={() => setConfirmCad(true)}>
                <Power size={14} aria-hidden />
                C-A-Del
              </ToolKey>
              <span className="mx-0.5 h-5 w-px shrink-0 bg-line-strong" aria-hidden />
              <ToolKey
                label={pan ? "Touch drags the view. Switch to mouse pointer" : "Touch moves the mouse pointer. Switch to drag to pan"}
                wide
                active={pan}
                onPress={() => {
                  // Panning only means something when the display is larger than the screen.
                  if (!pan) setFit(false);
                  setPan(!pan);
                }}
              >
                {pan ? <Hand size={16} aria-hidden /> : <MousePointer2 size={16} aria-hidden />}
                {pan ? "Pan" : "Pointer"}
              </ToolKey>
              <ToolKey
                label={fit ? "Display is scaled to fit. Switch to actual size" : "Display at actual size. Switch to fit the screen"}
                wide
                onPress={() => {
                  if (!fit) setPan(false);
                  setFit(!fit);
                }}
              >
                {fit ? <Scan size={16} aria-hidden /> : <ZoomIn size={16} aria-hidden />}
                {fit ? "Fit" : "1:1"}
              </ToolKey>
              {canFullscreen && (
                <ToolKey label={full ? "Leave fullscreen" : "Fullscreen"} onPress={toggleFullscreen}>
                  {full ? <Minimize size={16} aria-hidden /> : <Maximize size={16} aria-hidden />}
                </ToolKey>
              )}
              <span className="mx-0.5 h-5 w-px shrink-0 bg-line-strong" aria-hidden />
              <ToolKey label="Arrow left" onPress={() => tapKey(KEYSYM.Left, "ArrowLeft")}>
                <ArrowLeft size={16} aria-hidden />
              </ToolKey>
              <ToolKey label="Arrow down" onPress={() => tapKey(KEYSYM.Down, "ArrowDown")}>
                <ArrowDown size={16} aria-hidden />
              </ToolKey>
              <ToolKey label="Arrow up" onPress={() => tapKey(KEYSYM.Up, "ArrowUp")}>
                <ArrowUp size={16} aria-hidden />
              </ToolKey>
              <ToolKey label="Arrow right" onPress={() => tapKey(KEYSYM.Right, "ArrowRight")}>
                <ArrowRight size={16} aria-hidden />
              </ToolKey>
              <ToolKey label="Enter" wide onPress={() => tapKey(KEYSYM.Return, "Enter")}>
                Enter
              </ToolKey>
            </div>
          </div>
        )}
      >
        {() => (
          <div className="absolute inset-0" style={{ backgroundColor: HARBOR.background }}>
            {/* noVNC appends its own scroll container + canvas here and handles touch itself. */}
            <div ref={screen} data-testid="vnc-screen" className={cx("absolute inset-0 touch-none", conn.status === "closed" && "opacity-50")} />
            {/* Focus target that raises the on-screen keyboard; what is typed is forwarded
                key by key with RFB.sendKey. 16 px font so iOS does not zoom the page. */}
            <textarea
              ref={input}
              data-testid="vnc-input"
              aria-label="Keyboard input for the display"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="enter"
              defaultValue={FILLER}
              onInput={onInput}
              onKeyDown={onKeyDown}
              onCompositionStart={() => (composing.current = true)}
              onCompositionEnd={() => {
                composing.current = false;
                onInput();
              }}
              onFocus={() => {
                setKbd(true);
                resetInput();
              }}
              onBlur={() => {
                setKbd(false);
                composing.current = false;
                releaseMods();
              }}
              className="pointer-events-none absolute left-0 top-0 h-px w-px resize-none overflow-hidden border-0 bg-transparent p-0 text-transparent caret-transparent opacity-0 outline-none"
              style={{ fontSize: 16 }}
            />
            {conn.status === "connecting" && (
              <p className="absolute inset-x-0 top-1/3 text-center text-13 opacity-70" style={{ color: HARBOR.foreground }} role="status">
                Opening the display…
              </p>
            )}
            {conn.status === "closed" && (
              <ConsoleOverlay>
                <div className="flex items-start gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-off-soft text-fg-2">
                    <Unplug size={18} aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-15 font-semibold">{conn.wasConnected ? "Disconnected" : "Could not connect"}</h2>
                    <p tabIndex={-1} className="mt-0.5 select-text break-words text-13 leading-snug text-fg-2">{conn.reason}</p>
                  </div>
                </div>
                <div className="mt-3 flex gap-2">
                  {hasSerial && (
                    <Button full to={serialPath} icon={<SquareTerminal size={18} aria-hidden />}>
                      Serial
                    </Button>
                  )}
                  <Button variant="primary" full icon={<RotateCw size={18} aria-hidden />} onClick={reconnect}>
                    Reconnect
                  </Button>
                </div>
              </ConsoleOverlay>
            )}
          </div>
        )}
      </ConsoleFrame>
      <ConfirmSheet
        open={confirmCad}
        onClose={() => setConfirmCad(false)}
        onConfirm={() => rfb.current?.sendCtrlAltDel()}
        title="Send Ctrl+Alt+Del?"
        subject={title}
        subjectDetail={`VM ${vmid} on ${node}`}
        message="Most operating systems reboot immediately when they receive Ctrl+Alt+Del on the console."
        confirmLabel="Send Ctrl+Alt+Del"
        blocked={cadBlock}
      />
    </>
  );
}
