import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { AArrowDown, AArrowUp, ArrowDown, Copy, Ellipsis, Keyboard, KeyboardOff, Monitor, RotateCw, ScrollText, Settings2, SquareTerminal, TextSelect, Unplug } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { cx } from "../../lib/cx.ts";
import { FINE_POINTER_QUERY, useFinePointer } from "../../lib/media.ts";
import { qk, queryClient } from "../../lib/queries.ts";
import { cleanPaste, guardPaste } from "../../lib/paste.ts";
import { TermSocket, termSocketPath, wsUrl } from "../../lib/term-socket.ts";
import type { SocketLike, TermState, TermTarget } from "../../lib/term-socket.ts";
import { BottomSheet, Button, IconButton, Meta, SheetAction, Textarea } from "../ui/index.ts";
import { copyText, readClipboard } from "./clipboard.ts";
import { ConsoleFrame, ConsoleOverlay } from "./ConsoleFrame.tsx";
import { attachEchoGuess } from "./echo-guess.ts";
import { drawWithGpu, loadGpu } from "./gpu.ts";
import { KeyBar } from "./KeyBar.tsx";
import { lastSize, rememberSize, sizeKey } from "./last-size.ts";
import { NO_MODS, anyMod, applyMods, keySequence } from "./keys.ts";
import type { Mods, SpecialKey } from "./keys.ts";
import { useWakeLock } from "./useWakeLock.ts";
import { resolveKey } from "./keybar-config.ts";
import type { KeyDef } from "./keybar-config.ts";
import { fontStack, isFontLoaded, loadFont } from "./term-fonts.ts";
import { LIMITS, setTermPrefs, snippetPayload, useTermPrefs } from "./term-prefs.ts";
import type { Snippet, TermPrefs } from "./term-prefs.ts";
import type { TermColors } from "./term-schemes.ts";
import { SnippetPicker, TerminalSettingsSheet, useSchemeColors } from "./TerminalSettingsSheet.tsx";
import type { TermSettingsTab } from "./TerminalSettingsSheet.tsx";
import { attachTouch } from "./touch.ts";

export interface TerminalViewProps {
  target: TermTarget;
  title: string;
  detail: string;
  backTo: string;
  /** Enable the in-console quick switcher. */
  allowSwitch?: boolean | undefined;
  /** Active console identifier for the switcher checkmark. */
  currentKey?: string | undefined;
  /** Link to the graphical console (VMs). */
  vncPath?: string | undefined;
  /** A command that runs once (the upgrade), not a shell: when it ends there is no Reconnect,
   *  which would run it again, but a way back. `onEnd` runs once when the session closes. */
  oneShot?: { endedTitle: string; doneLabel: string; doneTo: string; onEnd?: () => void } | undefined;
}

const FONT_MIN = LIMITS.fontSize.min;
const FONT_MAX = LIMITS.fontSize.max;
/** Bounded backoff (seconds) for automatic reconnects after an unexpected drop. */
const RECONNECT_DELAYS = [1, 3, 6, 12] as const;
/** Scrolled up by more than this many rows, the way back to the end is offered. */
const AWAY_ROWS = 2;

/** xterm options that follow the preferences (everything except the font family, which
 *  waits for a bundled font to load). */
function prefOptions(p: TermPrefs, colors: TermColors) {
  return {
    fontSize: p.fontSize,
    lineHeight: p.lineHeight,
    letterSpacing: p.letterSpacing,
    theme: colors,
    cursorStyle: p.cursorStyle,
    cursorBlink: p.cursorBlink,
    scrollback: p.scrollback,
    // Option/Alt on a hardware keyboard behaves like the sticky Alt key.
    macOptionIsMeta: p.altIsMeta,
  };
}

/** xterm.js terminal on the PocketPVE terminal websocket, built for a phone: sized to the
 *  visible viewport, with an accessory key bar on top of the on-screen keyboard. */
export default function TerminalView({ target, title, detail, backTo, allowSwitch, currentKey, vncPath, oneShot }: TerminalViewProps) {
  const navigate = useNavigate();
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | undefined>(undefined);
  const fit = useRef<FitAddon | undefined>(undefined);
  const sock = useRef<TermSocket | undefined>(undefined);
  const guess = useRef<ReturnType<typeof attachEchoGuess> | undefined>(undefined);
  const gpu = useRef<(() => void) | undefined>(undefined);
  const [state, setState] = useState<TermState>({ status: "connecting" });
  // Scrolled up into the scrollback; "new" once something was printed since.
  const [away, setAway] = useState<false | "up" | "new">(false);
  // Bumped to start over when the terminal itself could not be loaded.
  const [round, setRound] = useState(0);
  const prefs = useTermPrefs();
  const colors = useSchemeColors(prefs.scheme);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const colorsRef = useRef(colors);
  colorsRef.current = colors;
  const fontSize = prefs.fontSize;
  // Bumped once the terminal exists, so the prefs effect runs against it.
  const [ready, setReady] = useState(0);
  const mouse = useFinePointer();
  const keyBar = !mouse || prefs.keyBarWithMouse;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<TermSettingsTab>("look");
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [bellFlash, setBellFlash] = useState(0);
  const [mods, setModsState] = useState<Mods>(NO_MODS);
  const modsRef = useRef<Mods>(NO_MODS);
  const [focused, setFocused] = useState(false);
  const [menu, setMenu] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [textSheet, setTextSheet] = useState<string | undefined>(undefined);
  const [flash, setFlash] = useState<string | undefined>(undefined);
  const [hasSelection, setHasSelection] = useState(false);
  const [size, setSize] = useState<{ cols: number; rows: number } | undefined>(undefined);
  // A container or serial console that sits at a login prompt prints nothing until a key is
  // pressed, which looks like a dead black screen. Offer an Enter after a quiet moment.
  const gotOutput = useRef(false);
  const [quiet, setQuiet] = useState(false);
  // Bounded auto-reconnect after an unexpected drop (never for oneShot or user disconnect).
  const userDisconnectedRef = useRef(false);
  const hadConnectedRef = useRef(false);
  const autoAttemptsRef = useRef(0);
  const [retry, setRetry] = useState<{ seconds: number; attempt: number } | undefined>(undefined);
  const [autoExhausted, setAutoExhausted] = useState(false);

  const setMods = useCallback((next: Mods) => {
    modsRef.current = next;
    setModsState(next);
  }, []);

  const say = useCallback((text: string) => {
    setFlash(text);
    window.setTimeout(() => setFlash((cur) => (cur === text ? undefined : cur)), 1800);
  }, []);
  // Stable: an inline ref would run (and replay the flash) on every re-render. The overlay is
  // keyed by the bell count, so each bell mounts a new node and animates once.
  const flashBell = useCallback((node: HTMLDivElement | null) => {
    node?.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: 350, easing: "ease-out", fill: "forwards" });
  }, []);
  const sayRef = useRef(say);
  sayRef.current = say;

  /** Everything that goes to the host. */
  const transmit = useCallback((data: string) => {
    if (sock.current?.send(data) && prefsRef.current.instantEcho) guess.current?.typed(data);
  }, []);
  const refit = useCallback(() => {
    try {
      fit.current?.fit();
    } catch {
      // not laid out yet
    }
  }, []);

  const path = termSocketPath(target);
  const targetRef = useRef(target);
  targetRef.current = target;

  // --- terminal + socket lifecycle. Depends ONLY on the target: guest names from the 5 s
  // poll, the font size or the modifiers must never reconnect. ---------------------------
  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    userDisconnectedRef.current = false;
    hadConnectedRef.current = false;
    autoAttemptsRef.current = 0;
    setRetry(undefined);
    setAutoExhausted(false);
    setState({ status: "connecting" });

    // Deferred by a tick so that React StrictMode's mount/unmount/mount in development
    // does not open (and abandon) a first console session: each one is a PVE task.
    const starter = setTimeout(() => {
      void (async () => {
        const demo = import.meta.env.VITE_DEMO ? import("../../demo/shell.ts") : undefined;
        const loading = Promise.all([
          import("@xterm/xterm"),
          import("@xterm/addon-fit"),
          prefsRef.current.gpu ? loadGpu() : undefined,
          // The demo build answers the console from a pretend shell, never a websocket.
          demo?.then((m) => m.createDemoSocket),
          import("@xterm/xterm/css/xterm.css"),
        ]);

        // The connection opens while the terminal's code is still on its way: each takes a few
        // round trips. Output that comes first waits here.
        let live: Terminal | undefined;
        const spaceKey = () => sizeKey(host.current?.clientWidth ?? 0, host.current?.clientHeight ?? 0, prefsRef.current);
        const early: Parameters<Terminal["write"]>[] = [];
        let createDemoSocket: ((url: string) => SocketLike) | undefined;
        const s = new TermSocket({
          url: () => wsUrl(termSocketPath(targetRef.current, live ?? lastSize(spaceKey())), window.location),
          createSocket: (url) => createDemoSocket?.(url) ?? (new WebSocket(url) as unknown as SocketLike),
          onState: (next) => {
            if (disposed) return;
            if (next.status === "connecting") gotOutput.current = false;
            if (next.status !== "connected") guess.current?.reset();
            setState(next);
            if (next.status === "closed" && !next.wasConnected) {
              // A refused upgrade looks like a network error to scripts. If the session
              // expired, this flips the app to the login screen.
              void queryClient.invalidateQueries({ queryKey: qk.me });
            }
          },
          canSkip: () => live?.buffer.active.type === "normal",
          // Bytes, not strings: xterm keeps UTF-8 state across frames.
          onData: (bytes, drawn) => {
            if (!gotOutput.current) {
              gotOutput.current = true;
              setQuiet(false);
            }
            if (live) live.write(bytes, drawn);
            else early.push([bytes, drawn]);
          },
        });
        const onVisibility = () => s.setWatched(document.visibilityState === "visible");
        onVisibility();
        document.addEventListener("visibilitychange", onVisibility);
        const close = () => {
          document.removeEventListener("visibilitychange", onVisibility);
          s.dispose();
        };
        cleanup = close;
        if (!import.meta.env.VITE_DEMO) s.connect();

        let mod: Awaited<typeof loading>;
        try {
          mod = await loading;
        } catch {
          close();
          if (!disposed) setState({ status: "closed", reason: "Could not load the terminal. Check the connection and try again.", wasConnected: false });
          return;
        }
        const el = host.current;
        if (disposed || !el) return close();
        const [{ Terminal: Xterm }, { FitAddon: Fit }, gpuModule] = mod;
        createDemoSocket = mod[3];

        const p0 = prefsRef.current;
        const t = new Xterm({
          ...prefOptions(p0, colorsRef.current),
          // A bundled font that is not loaded yet is switched to by the prefs effect.
          fontFamily: fontStack(isFontLoaded(p0.font) ? p0.font : "system"),
          // Phones: no hover scrollbars, and long-press must not select words half-way.
          rightClickSelectsWord: false,
        });
        const f = new Fit();
        t.loadAddon(f);
        t.open(el);
        const pasteOff = guardPaste(el, (text) => t.paste(text));
        // Before the first fit: the size the session starts with is the GPU renderer's.
        if (gpuModule) gpu.current = drawWithGpu(t, gpuModule, refit);
        term.current = t;
        fit.current = f;
        sock.current = s;
        guess.current = attachEchoGuess(t, el, () => colorsRef.current);

        const dataSub = t.onData((data) => {
          const m = modsRef.current;
          if (anyMod(m)) {
            const res = applyMods(data, m);
            if (res.used) setMods(NO_MODS);
            transmit(res.data);
          } else transmit(data);
        });
        const resizeSub = t.onResize(({ cols, rows }) => {
          s.resize(cols, rows);
          setSize({ cols, rows });
          rememberSize(spaceKey(), { cols, rows });
        });
        let copyTimer: ReturnType<typeof setTimeout> | undefined;
        const selSub = t.onSelectionChange(() => {
          const has = t.hasSelection();
          setHasSelection(has);
          clearTimeout(copyTimer);
          if (!has || !prefsRef.current.copyOnSelect) return;
          // Wait until the selection settles (drag), then copy it once.
          copyTimer = setTimeout(() => {
            const text = t.getSelection();
            if (text) void copyText(text).then((ok) => ok && sayRef.current("Copied"));
          }, 450);
        });
        const bellSub = t.onBell(() => {
          const mode = prefsRef.current.bell;
          if (mode === "off") return;
          if (mode === "vibrate") {
            try {
              if (typeof navigator.vibrate === "function" && navigator.vibrate(40)) return;
            } catch {
              // not allowed: flash instead
            }
          }
          setBellFlash((n) => n + 1);
        });

        const doFit = () => {
          if (!disposed && el.clientWidth >= 20 && el.clientHeight >= 20) refit();
        };
        doFit();
        s.resize(t.cols, t.rows);
        setSize({ cols: t.cols, rows: t.rows });
        rememberSize(spaceKey(), t);
        live = t;
        for (const args of early.splice(0)) t.write(...args);
        if (import.meta.env.VITE_DEMO) s.connect();

        const isAway = () => t.buffer.active.baseY - t.buffer.active.viewportY > AWAY_ROWS;
        let shown: false | "up" | "new" = false;
        const showAway = (next: typeof shown) => {
          if (next === shown) return;
          shown = next;
          setAway(next);
        };
        const awaySubs = [t.onRender(() => showAway(isAway() && (shown || "up"))), t.onWriteParsed(() => shown && isAway() && showAway("new"))];

        // Every layout change (keyboard, rotation, key bar rows) refits, debounced.
        let fitTimer: ReturnType<typeof setTimeout> | undefined;
        const ro = new ResizeObserver(() => {
          clearTimeout(fitTimer);
          fitTimer = setTimeout(() => {
            const reading = isAway();
            doFit();
            // Keep the prompt in view when the keyboard takes half the screen, unless the
            // user is reading further up.
            if (!reading) t.scrollToBottom();
          }, 60);
        });
        ro.observe(el);
        // Web fonts / first paint can change the cell size after open().
        const late = setTimeout(doFit, 250);

        const ta = t.textarea;
        const onFocus = () => setFocused(true);
        const onBlur = () => setFocused(false);
        ta?.addEventListener("focus", onFocus);
        ta?.addEventListener("blur", onBlur);
        if (ta) {
          // Soft keyboards: no autocorrect, no capitalised first letter, no suggestions.
          ta.setAttribute("autocapitalize", "none");
          ta.setAttribute("autocorrect", "off");
          ta.setAttribute("autocomplete", "off");
          ta.setAttribute("spellcheck", "false");
          ta.setAttribute("enterkeyhint", "send");
        }

        let pinchFrom = p0.fontSize;
        const touchOff = attachTouch({
          term: t,
          el,
          onPinchStart: () => (pinchFrom = prefsRef.current.fontSize),
          onPinch: (factor) => {
            const next = Math.round(Math.min(FONT_MAX, Math.max(FONT_MIN, pinchFrom * factor)));
            if (next !== prefsRef.current.fontSize) setTermPrefs({ fontSize: next });
          },
        });
        setReady((n) => n + 1);

        cleanup = () => {
          clearTimeout(fitTimer);
          clearTimeout(late);
          ro.disconnect();
          touchOff();
          pasteOff();
          for (const sub of awaySubs) sub.dispose();
          setAway(false);
          clearTimeout(copyTimer);
          bellSub.dispose();
          ta?.removeEventListener("focus", onFocus);
          ta?.removeEventListener("blur", onBlur);
          dataSub.dispose();
          resizeSub.dispose();
          selSub.dispose();
          close();
          guess.current?.dispose();
          gpu.current?.();
          t.dispose();
          guess.current = undefined;
          gpu.current = undefined;
          term.current = undefined;
          fit.current = undefined;
          sock.current = undefined;
        };
        if (disposed) cleanup();
      })();
    }, 0);

    return () => {
      disposed = true;
      clearTimeout(starter);
      cleanup?.();
    };
  }, [path, round, setMods, transmit, refit]);

  // Preferences: applied in place, never reconnect. A font change refits, and the new
  // cols x rows reach the server through onResize.
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    if (prefs.gpu && !gpu.current) gpu.current = drawWithGpu(t, undefined, refit);
    else if (!prefs.gpu && gpu.current) {
      gpu.current();
      gpu.current = undefined;
      refit();
    }
    if (!prefs.instantEcho) guess.current?.reset();
    const opts = prefOptions(prefs, colors);
    let changed = false;
    for (const [k, v] of Object.entries(opts) as [keyof typeof opts, unknown][]) {
      if (t.options[k] !== v) {
        (t.options as Record<string, unknown>)[k] = v;
        changed = true;
      }
    }
    if (changed) refit();
    let live = true;
    const wanted = prefs.font;
    void loadFont(wanted).then((ok) => {
      const family = fontStack(ok ? wanted : "system");
      if (!live || term.current !== t || t.options.fontFamily === family) return;
      t.options.fontFamily = family;
      refit();
    });
    return () => {
      live = false;
    };
  }, [prefs, colors, ready, refit]);

  const changeFont = (delta: number) => setTermPrefs((p) => ({ fontSize: p.fontSize + delta }));

  // Keep the screen awake while connected (best effort; needs a secure context).
  const connected = state.status === "connected";
  useWakeLock(connected && prefs.wakeLock);

  useEffect(() => {
    if (!connected) {
      setQuiet(false);
      return;
    }
    const id = window.setTimeout(() => setQuiet(!gotOutput.current), 2000);
    return () => window.clearTimeout(id);
  }, [connected]);

  useEffect(() => {
    if (connected && window.matchMedia(FINE_POINTER_QUERY).matches) term.current?.focus();
  }, [connected, ready]);

  // --- input from the key bar -------------------------------------------------------------
  const sendKey = useCallback(
    (key: SpecialKey) => {
      const t = term.current;
      const seq = keySequence(key, modsRef.current, t?.modes.applicationCursorKeysMode ?? false);
      if (anyMod(modsRef.current)) setMods(NO_MODS);
      if (seq) transmit(seq);
      t?.scrollToBottom();
    },
    [setMods, transmit],
  );
  const sendText = useCallback(
    (text: string) => {
      const res = applyMods(text, modsRef.current);
      if (res.used) setMods(NO_MODS);
      transmit(res.data);
      term.current?.scrollToBottom();
    },
    [setMods, transmit],
  );
  const sendRaw = useCallback((data: string) => {
    transmit(data);
    term.current?.scrollToBottom();
  }, [transmit]);
  const sendSnippet = useCallback(
    (snip: Snippet) => {
      setSnippetsOpen(false);
      if (anyMod(modsRef.current)) setMods(NO_MODS);
      transmit(snippetPayload(snip));
      term.current?.scrollToBottom();
    },
    [setMods, transmit],
  );
  const barKeys = useMemo(
    () => prefs.keys.map((id) => resolveKey(id, prefs.customKeys)).filter((k): k is KeyDef => k !== undefined),
    [prefs.keys, prefs.customKeys],
  );
  const openSettings = (tab: TermSettingsTab) => {
    setMenu(false);
    setSnippetsOpen(false);
    setSettingsTab(tab);
    setSettingsOpen(true);
  };
  const toggleMod = useCallback(
    (mod: keyof Mods) => setMods({ ...modsRef.current, [mod]: !modsRef.current[mod] }),
    [setMods],
  );

  const paste = useCallback(async () => {
    const text = await readClipboard();
    if (text === undefined) {
      // No clipboard API (plain http) or permission denied: let the user paste into a field.
      setPasteText("");
      setPasteOpen(true);
      return;
    }
    if (text) term.current?.paste(cleanPaste(text));
    else say("Clipboard is empty");
  }, [say]);

  const toggleKeyboard = useCallback(() => {
    const t = term.current;
    if (!t) return;
    if (document.activeElement === t.textarea) t.blur();
    else t.focus();
  }, []);

  const screenText = (all: boolean): string => {
    const t = term.current;
    if (!t) return "";
    const buf = t.buffer.active;
    const from = all ? 0 : buf.viewportY;
    const to = all ? buf.length : Math.min(buf.length, buf.viewportY + t.rows);
    const out: string[] = [];
    for (let y = from; y < to; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      // Re-join lines that only wrapped because the screen is narrow.
      if (line.isWrapped && out.length) out[out.length - 1] += text;
      else out.push(text);
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    return out.join("\n");
  };

  const copy = async (text: string, what: string) => {
    setMenu(false);
    if (!text) return say("Nothing to copy");
    if (await copyText(text)) say(`${what} copied`);
    else setTextSheet(text); // no clipboard access: show it for manual selection
  };

  const reconnect = useCallback(() => {
    setMenu(false);
    setRetry(undefined);
    setAutoExhausted(false);
    userDisconnectedRef.current = false;
    autoAttemptsRef.current = 0;
    if (!sock.current) return setRound((n) => n + 1);
    term.current?.write("\r\n\x1b[2m--- reconnecting ---\x1b[0m\r\n");
    sock.current.connect();
  }, []);

  const cancelAutoReconnect = useCallback(() => {
    setRetry(undefined);
  }, []);

  const closed = state.status === "closed" ? state : undefined;
  const [hideEnded, setHideEnded] = useState(false);
  const onEnd = useRef(oneShot?.onEnd);
  onEnd.current = oneShot?.onEnd;
  useEffect(() => {
    if (closed) onEnd.current?.();
  }, [closed]);

  // Reset attempt counter on successful connection; schedule bounded backoff on unexpected drop.
  useEffect(() => {
    if (state.status === "connected") {
      hadConnectedRef.current = true;
      autoAttemptsRef.current = 0;
      setRetry(undefined);
      setAutoExhausted(false);
      return;
    }
    if (state.status !== "closed") return;
    if (oneShot || !sock.current || userDisconnectedRef.current) return;
    // Clean shell exit (e.g. user ran `exit`) should stay closed.
    if (state.wasConnected && state.reason === "Session ended") return;
    // Only auto-reconnect after an established session dropped unexpectedly.
    if (!hadConnectedRef.current) return;
    const idx = autoAttemptsRef.current;
    if (idx < RECONNECT_DELAYS.length) {
      setRetry({ seconds: RECONNECT_DELAYS[idx]!, attempt: idx + 1 });
    } else {
      setRetry(undefined);
      setAutoExhausted(true);
    }
  }, [state, oneShot]);

  // 1-second countdown driver for scheduled auto-reconnect.
  useEffect(() => {
    if (!retry) return;
    if (retry.seconds <= 0) {
      setRetry(undefined);
      autoAttemptsRef.current = retry.attempt;
      term.current?.write("\r\n\x1b[2m--- reconnecting ---\x1b[0m\r\n");
      sock.current?.connect();
      return;
    }
    const id = window.setTimeout(() => {
      setRetry((cur) => (cur ? { ...cur, seconds: cur.seconds - 1 } : undefined));
    }, 1000);
    return () => window.clearTimeout(id);
  }, [retry]);
  // A phone drops the connection of an app in the background, and tries made meanwhile are
  // wasted: when the user is back, or the network is, connect at once and count from the start.
  const wantsBack = retry !== undefined || autoExhausted;
  useEffect(() => {
    if (!wantsBack) return;
    const back = () => {
      if (document.visibilityState !== "visible") return;
      setAutoExhausted(false);
      setRetry({ seconds: 0, attempt: 1 });
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("online", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("online", back);
    };
  }, [wantsBack]);
  const afterSheet = () => {
    // Give the keyboard back to the terminal on desktop; on phones the user taps.
    if (window.matchMedia(FINE_POINTER_QUERY).matches) term.current?.focus();
  };

  return (
    <>
      <ConsoleFrame
        title={title}
        detail={size && connected ? `${detail} · ${size.cols}×${size.rows}` : detail}
        state={state.status === "idle" ? "connecting" : state.status}
        backTo={backTo}
        allowSwitch={allowSwitch}
        currentKey={currentKey}
        actions={
          <>
            {hasSelection && mouse && (
              <IconButton
                label="Copy selection"
                icon={<Copy size={19} />}
                onClick={() => void copy(term.current?.getSelection() ?? "", "Selection")}
              />
            )}
            <IconButton label="Terminal options" icon={<Ellipsis size={20} />} onClick={() => setMenu(true)} />
          </>
        }
        bar={!keyBar ? undefined : (area) => (
          <KeyBar
            keys={barKeys}
            layout={prefs.keyLayout}
            onSnippets={() => setSnippetsOpen(true)}
            mods={mods}
            onToggleMod={toggleMod}
            onKey={sendKey}
            onText={sendText}
            onRaw={sendRaw}
            onPaste={() => void paste()}
            keyboardOpen={focused || area.keyboardOpen}
            onToggleKeyboard={toggleKeyboard}
            compact={area.height < 480}
            disabled={!connected}
          />
        )}
      >
        {() => (
          <>
            <div
              ref={host}
              data-testid="terminal"
              className={cx(
                "absolute inset-0 touch-none overflow-hidden pl-[max(4px,var(--sal))] pr-[max(2px,var(--sar))] pt-1 transition-opacity",
                closed && !oneShot && "opacity-50",
              )}
              style={{ backgroundColor: colors.background }}
            />
            {(away || (hasSelection && !mouse)) && !closed && (
              <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center gap-2 px-3 [&>*]:pointer-events-auto">
                {hasSelection && !mouse && (
                  <Button
                    size="sm"
                    variant="primary"
                    className="animate-pop-in shadow-pop"
                    aria-label="Copy selection"
                    icon={<Copy size={16} aria-hidden />}
                    onClick={() => {
                      void copy(term.current?.getSelection() ?? "", "Selection");
                      term.current?.clearSelection();
                    }}
                  >
                    Copy
                  </Button>
                )}
                {away && (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="animate-pop-in shadow-pop"
                    icon={<ArrowDown size={16} aria-hidden />}
                    onClick={() => {
                      term.current?.scrollToBottom();
                      if (mouse) term.current?.focus();
                    }}
                  >
                    {away === "new" ? "New output" : "Latest"}
                  </Button>
                )}
              </div>
            )}
            {bellFlash > 0 && (
              <div
                key={bellFlash}
                aria-hidden
                data-testid="bell-flash"
                ref={flashBell}
                className="pointer-events-none absolute inset-0 z-10 border-4 border-warn opacity-0"
              />
            )}
            {flash && (
              <div
                role="status"
                className="pointer-events-none absolute left-1/2 top-2 z-10 -translate-x-1/2 animate-pop-in rounded-full border border-line-strong bg-surface-2 px-3 py-1 text-xs font-medium shadow-pop"
              >
                {flash}
              </div>
            )}
            {quiet && connected && (
              <div className="absolute inset-x-0 top-10 z-10 flex justify-center px-4">
                <div role="status" className="flex animate-pop-in items-center gap-3 rounded-card border border-line-strong bg-surface-2 py-2 pl-3 pr-2 text-sm shadow-pop">
                  <span className="text-fg-2">Nothing on screen yet. A login prompt may be waiting.</span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      sock.current?.send("\r");
                      setQuiet(false);
                    }}
                  >
                    Press Enter
                  </Button>
                </div>
              </div>
            )}
            {closed && oneShot && !hideEnded && (
              // No scrim: the last lines of the output are what the user wants to read now.
              <div className="absolute inset-x-0 top-2 z-10 flex justify-center px-3">
                <div role="status" className="w-full max-w-sm animate-pop-in rounded-card border border-line-strong bg-surface p-3 shadow-pop">
                  <h2 className="text-15 font-semibold">{closed.wasConnected ? oneShot.endedTitle : "Could not start"}</h2>
                  <p tabIndex={-1} className="mt-0.5 select-text break-words text-13 leading-snug text-fg-2">{closed.reason}</p>
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setHideEnded(true)}>
                      Read output
                    </Button>
                    <Button size="sm" variant="primary" to={oneShot.doneTo}>
                      {oneShot.doneLabel}
                    </Button>
                  </div>
                </div>
              </div>
            )}
            {closed && !oneShot && (
              <ConsoleOverlay>
                <div className="flex items-start gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-off-soft text-fg-2">
                    <Unplug size={18} aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 className="text-15 font-semibold">{closed.wasConnected ? "Disconnected" : "Could not connect"}</h2>
                    <p tabIndex={-1} className="mt-0.5 select-text break-words text-13 leading-snug text-fg-2">{closed.reason}</p>
                    {retry && (
                      <p role="status" className="num mt-1.5 text-13 font-medium text-fg">
                        Reconnecting in {retry.seconds} s (attempt {retry.attempt} of {RECONNECT_DELAYS.length})
                      </p>
                    )}
                    {!retry && autoExhausted && (
                      <p className="num mt-1.5 text-13 text-fg-3">
                        Automatic reconnect stopped after {RECONNECT_DELAYS.length} attempts.
                      </p>
                    )}
                  </div>
                </div>
                {retry ? (
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <Button variant="secondary" full onClick={cancelAutoReconnect}>
                      Stop retrying
                    </Button>
                    <Button variant="primary" full icon={<RotateCw size={18} aria-hidden />} onClick={reconnect}>
                      Reconnect now
                    </Button>
                  </div>
                ) : (
                  <Button variant="primary" full className="mt-3" icon={<RotateCw size={18} aria-hidden />} onClick={reconnect}>
                    Reconnect
                  </Button>
                )}
              </ConsoleOverlay>
            )}
          </>
        )}
      </ConsoleFrame>

      <BottomSheet
        pad="none"
        open={menu}
        onClose={() => {
          setMenu(false);
          afterSheet();
        }}
        title="Terminal"
        subtitle={<Meta items={[title, detail]} />}
      >
        <div className="flex items-center gap-3 px-gutter py-2">
          <span className="min-w-0 flex-1 text-15">
            Text size <span className="num text-fg-2">{fontSize} px</span>
          </span>
          <Button
            aria-label="Smaller text"
            icon={<AArrowDown size={20} aria-hidden />}
            disabled={fontSize <= FONT_MIN}
            onClick={() => changeFont(-1)}
          />
          <Button aria-label="Larger text" icon={<AArrowUp size={20} aria-hidden />} disabled={fontSize >= FONT_MAX} onClick={() => changeFont(1)} />
        </div>
        <SheetAction
          icon={<Settings2 size={18} />}
          label="Terminal settings"
          onClick={() => openSettings("look")}
        />
        <SheetAction
          icon={<SquareTerminal size={18} />}
          label="Snippets"
          onClick={() => {
            setMenu(false);
            setSnippetsOpen(true);
          }}
        />
        <SheetAction
          icon={<TextSelect size={18} />}
          label="Copy screen"
          description="The text that is visible right now"
          onClick={() => void copy(screenText(false), "Screen")}
        />
        <SheetAction
          icon={<ScrollText size={18} />}
          label="Copy everything"
          description="Screen and scrollback"
          onClick={() => void copy(screenText(true), "Scrollback")}
        />
        {mouse && (
          <SheetAction
            icon={keyBar ? <KeyboardOff size={18} /> : <Keyboard size={18} />}
            label={keyBar ? "Hide key bar" : "Show key bar"}
            description="On-screen Esc, Ctrl, arrows and your own keys"
            onClick={() => {
              setMenu(false);
              setTermPrefs({ keyBarWithMouse: !keyBar });
              afterSheet();
            }}
          />
        )}
        {vncPath && (
          <SheetAction
            icon={<Monitor size={18} />}
            label="Graphical console"
            description="Switch to the VM's display (noVNC)"
            onClick={() => {
              setMenu(false);
              void navigate(vncPath, { replace: true });
            }}
          />
        )}
        {oneShot ? null : connected ? (
          <SheetAction
            icon={<Unplug size={18} />}
            label="Disconnect"
            description={target.kind === "node" ? "Closes this shell session" : "Closes this console session; the guest keeps running"}
            onClick={() => {
              userDisconnectedRef.current = true;
              setRetry(undefined);
              setMenu(false);
              sock.current?.disconnect("You disconnected");
            }}
          />
        ) : (
          <SheetAction icon={<RotateCw size={18} />} label="Reconnect" disabled={state.status === "connecting"} onClick={reconnect} />
        )}
      </BottomSheet>

      <TerminalSettingsSheet
        open={settingsOpen}
        tab={settingsTab}
        onClose={() => {
          setSettingsOpen(false);
          afterSheet();
        }}
      />
      <SnippetPicker
        open={snippetsOpen}
        onClose={() => {
          setSnippetsOpen(false);
          afterSheet();
        }}
        onSend={sendSnippet}
        onManage={() => openSettings("snippets")}
      />

      <BottomSheet
        open={pasteOpen}
        onClose={() => setPasteOpen(false)}
        title="Paste into terminal"
        subtitle="This browser does not let the page read the clipboard. Paste here instead."
        footer={
          <div className="flex gap-3">
            <Button full onClick={() => setPasteOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              full
              disabled={!pasteText}
              onClick={() => {
                term.current?.paste(cleanPaste(pasteText));
                setPasteOpen(false);
                setPasteText("");
              }}
            >
              Send
            </Button>
          </div>
        }
      >
        <div>
          <Textarea
            label="Text to send"
            value={pasteText}
            onChange={setPasteText}
            rows={4}
            mono
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            data-autofocus
          />
        </div>
      </BottomSheet>

      <BottomSheet
        open={textSheet !== undefined}
        onClose={() => setTextSheet(undefined)}
        title="Copy text"
        subtitle="Clipboard access is blocked here. Select the text and copy it."
      >
        <div className="pb-2">
          <textarea
            readOnly
            aria-label="Terminal text"
            value={textSheet ?? ""}
            rows={10}
            onFocus={(e) => e.currentTarget.select()}
            className="w-full rounded-control border border-line bg-surface-2 p-2 font-mono leading-snug text-fg pointer-fine:text-xs"
          />
        </div>
      </BottomSheet>
    </>
  );
}
