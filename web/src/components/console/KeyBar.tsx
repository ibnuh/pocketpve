import { ArrowBigUp, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ClipboardPaste, Keyboard, KeyboardOff, SquareTerminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { BUILTIN_KEYS } from "./keybar-config.ts";
import type { KeyDef } from "./keybar-config.ts";
import { padDragArrow, padRepeatInterval, padTapArrow, planBar } from "./keybar-layout.ts";
import type { ArrowKey, KeyLayout } from "./keybar-layout.ts";
import type { Mods, SpecialKey } from "./keys.ts";

const REPEAT_DELAY = 380;
const REPEAT_EVERY = 70;

interface KeyProps {
  label: string;
  children: ReactNode;
  onPress: () => void;
  /** Key repeat while held.
   *  - "down": fires on touch-down, then repeats. Only for keys OUTSIDE a scrollable strip.
   *  - "hold": fires on release (a tap), or starts repeating once held for a moment. A
   *    drag that starts on the key scrolls the strip and sends nothing.
   *  Without it the key fires on release, and only if the finger did not move. */
  repeat?: "down" | "hold" | undefined;
  active?: boolean | undefined;
  wide?: boolean | undefined;
  /** Replaces the default width classes (min width + padding) of the key. */
  fit?: string | undefined;
  /** Half height, for the stacked ↑ ↓ of the compact layout. The hit area reaches past the
   *  key on its outer side only (`before:`), so the two halves never overlap. */
  half?: "top" | "bottom" | undefined;
  /** One size smaller label, for the 34 px keys of the tight one-row layouts. */
  small?: boolean | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

/** One key. It never takes focus: the terminal's hidden textarea must stay focused or the
 *  on-screen keyboard closes (pointerdown/mousedown are cancelled, tabIndex is -1). */
function Key({ label, children, onPress, repeat, active, wide, fit, half, small, id, className }: KeyProps) {
  const press = useRef(onPress);
  press.current = onPress;
  const timers = useRef<{ delay?: ReturnType<typeof setTimeout>; every?: ReturnType<typeof setInterval> }>({});
  const down = useRef<{ x: number; y: number; id: number; fired: boolean } | undefined>(undefined);

  const stop = () => {
    clearTimeout(timers.current.delay);
    clearInterval(timers.current.every);
    timers.current = {};
  };
  useEffect(() => stop, []);

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Keep focus where it is (no compatibility mousedown -> no blur of the terminal).
    e.preventDefault();
    const d = { x: e.clientX, y: e.clientY, id: e.pointerId, fired: false };
    down.current = d;
    if (!repeat) return;
    stop();
    if (repeat === "down") {
      d.fired = true;
      press.current();
    }
    timers.current.delay = setTimeout(() => {
      d.fired = true;
      if (repeat === "hold") press.current();
      timers.current.every = setInterval(() => press.current(), REPEAT_EVERY);
    }, REPEAT_DELAY);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = down.current;
    if (!d || d.id !== e.pointerId || repeat === "down") return;
    // The finger travels: this is a scroll of the strip, not a key press.
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10) {
      down.current = undefined;
      stop();
    }
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = down.current;
    down.current = undefined;
    stop();
    if (!d || d.id !== e.pointerId || d.fired) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10) return; // it was a scroll
    press.current();
  };
  const cancel = () => {
    down.current = undefined;
    stop();
  };

  return (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      aria-pressed={active}
      data-key={id}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={cancel}
      onPointerLeave={repeat ? cancel : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onContextMenu={(e) => e.preventDefault()}
      // Keyboard / assistive activation (detail 0 = not from a pointer).
      onClick={(e) => {
        if (e.detail === 0) press.current();
      }}
      className={cx(
        "no-callout flex shrink-0 select-none items-center justify-center rounded-chip border font-mono font-medium leading-none transition-colors duration-75 active:bg-surface-3",
        small ? "text-12" : "text-13",
        half ? "relative h-5 before:absolute before:inset-x-0" : "h-10",
        half === "top" && "before:-top-1 before:bottom-0",
        half === "bottom" && "before:top-0 before:-bottom-1",
        fit ?? (wide ? "min-w-12 px-2.5" : "min-w-10 px-1.5"),
        active ? "border-accent bg-accent text-accent-fg" : "border-line bg-surface-2 text-fg",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Round pad for the arrows (the "pad" layout). Touching near an edge sends that arrow and
 *  repeats while held; pressing anywhere and dragging past a few px sends the direction of
 *  the drag and repeats, faster the further the finger goes. The centre does nothing on
 *  its own. Like Key, it never takes focus from the terminal. Assistive tech gets four
 *  visually hidden arrow buttons instead of the gesture surface. */
function SwipePad({ onArrow }: { onArrow: (key: ArrowKey) => void }) {
  const fire = useRef(onArrow);
  fire.current = onArrow;
  const [active, setActive] = useState<ArrowKey | undefined>(undefined);
  const st = useRef<{ id: number; x: number; y: number; dir?: ArrowKey | undefined; drag: boolean; dist: number; timer?: ReturnType<typeof setTimeout> } | undefined>(undefined);

  const stop = () => {
    clearTimeout(st.current?.timer);
    st.current = undefined;
    setActive(undefined);
  };
  useEffect(() => () => clearTimeout(st.current?.timer), []);

  const tick = () => {
    const s = st.current;
    if (!s?.dir) return;
    fire.current(s.dir);
    s.timer = setTimeout(tick, s.drag ? padRepeatInterval(s.dist) : REPEAT_EVERY);
  };
  /** Send `dir` now, then repeat after the usual delay. */
  const start = (dir: ArrowKey) => {
    const s = st.current;
    if (!s) return;
    clearTimeout(s.timer);
    s.dir = dir;
    setActive(dir);
    fire.current(dir);
    s.timer = setTimeout(tick, REPEAT_DELAY);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    stop();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const r = e.currentTarget.getBoundingClientRect();
    st.current = { id: e.pointerId, x: e.clientX, y: e.clientY, drag: false, dist: 0 };
    const dir = padTapArrow(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2), r.width / 2);
    if (dir) start(dir);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = st.current;
    if (!s || s.id !== e.pointerId) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    s.dist = Math.hypot(dx, dy);
    const dir = padDragArrow(dx, dy);
    if (!dir) return;
    // From here on the repeat rate follows the distance. Same direction as the edge press
    // that already fired: no second key, only the new rate (from the next repeat on).
    s.drag = true;
    if (dir !== s.dir) start(dir);
  };
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (st.current?.id === e.pointerId) stop();
  };

  const ARROWS: { key: ArrowKey; name: string; icon: ReactNode; pos: string }[] = [
    { key: "ArrowUp", name: "Arrow up", icon: <ChevronUp size={16} aria-hidden />, pos: "left-1/2 top-1 -translate-x-1/2" },
    { key: "ArrowLeft", name: "Arrow left", icon: <ChevronLeft size={16} aria-hidden />, pos: "left-1 top-1/2 -translate-y-1/2" },
    { key: "ArrowRight", name: "Arrow right", icon: <ChevronRight size={16} aria-hidden />, pos: "right-1 top-1/2 -translate-y-1/2" },
    { key: "ArrowDown", name: "Arrow down", icon: <ChevronDown size={16} aria-hidden />, pos: "bottom-1 left-1/2 -translate-x-1/2" },
  ];
  return (
    <div role="group" aria-label="Arrow pad: tap an edge or swipe to send arrow keys" className="relative shrink-0">
      <div
        aria-hidden
        data-testid="swipe-pad"
        data-active={active}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={end}
        onPointerCancel={end}
        onLostPointerCapture={end}
        onMouseDown={(e) => e.preventDefault()}
        onContextMenu={(e) => e.preventDefault()}
        className="no-callout relative size-19 touch-none select-none rounded-full border border-line bg-surface-2"
      >
        <span className="absolute left-1/2 top-1/2 size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-line bg-surface" />
        {ARROWS.map((a) => (
          <span
            key={a.key}
            className={cx(
              "absolute flex size-6 items-center justify-center rounded-full transition-colors duration-75",
              a.pos,
              active === a.key ? "bg-accent text-accent-fg" : "text-fg-2",
            )}
          >
            {a.icon}
          </span>
        ))}
      </div>
      {ARROWS.map((a) => (
        <button key={a.key} type="button" tabIndex={-1} className="sr-only" onMouseDown={(e) => e.preventDefault()} onClick={() => fire.current(a.key)}>
          {a.name}
        </button>
      ))}
    </div>
  );
}

export interface KeyBarProps {
  /** The user's keys, in order (see keybar-config.ts). */
  keys: readonly KeyDef[];
  /** Arrangement (see keybar-layout.ts); defaults to classic. */
  layout?: KeyLayout;
  mods: Mods;
  onToggleMod: (mod: keyof Mods) => void;
  /** Special key, with the sticky modifiers applied by the receiver. */
  onKey: (key: SpecialKey) => void;
  /** Literal text (symbols); sticky modifiers apply. */
  onText: (text: string) => void;
  /** Raw bytes that ignore the sticky modifiers (the ^C shortcuts, custom keys). */
  onRaw: (data: string) => void;
  onPaste: () => void;
  onSnippets: () => void;
  keyboardOpen: boolean;
  onToggleKeyboard: () => void;
  /** One row instead of two (landscape, or very little height left). The two-row layouts
   *  then fall back to the compact one. */
  compact: boolean;
  disabled?: boolean;
}

const ICONS: Record<string, ReactNode> = {
  left: <ArrowLeft size={16} aria-hidden />,
  down: <ArrowDown size={16} aria-hidden />,
  up: <ArrowUp size={16} aria-hidden />,
  right: <ArrowRight size={16} aria-hidden />,
  paste: <ClipboardPaste size={15} aria-hidden />,
  snippets: <SquareTerminal size={15} aria-hidden />,
};
const SHIFT_ICON = <ArrowBigUp size={17} aria-hidden />;
const ARROW_IDS = new Set(["left", "right", "up", "down"]);
const fixedKey = (id: string): KeyDef => BUILTIN_KEYS.get(id)!;

/** Width of a fixed key in the tight one-row layouts: at least 34 px, growing to 56. */
const TIGHT = "min-w-8.5 flex-1 basis-0 max-w-14 px-0";
/** Fixed groups next to a strip: a hairline marks where the scrolling keys end. */
const LEFT_EDGE = "flex shrink-0 items-center border-r border-line";
const RIGHT_EDGE = "flex shrink-0 items-center border-l border-line";
/** The three columns of the laptop layout's inverted T (identical on both rows). */
const T_CELL = "w-10 px-0";

/** Accessory keys for a terminal on a phone: everything a touch keyboard hides or lacks, in
 *  the layout and order the user chose. Rendered by ConsoleFrame directly above the
 *  on-screen keyboard. */
export function KeyBar({ keys, layout = "classic", mods, onToggleMod, onKey, onText, onRaw, onPaste, onSnippets, keyboardOpen, onToggleKeyboard, compact, disabled }: KeyBarProps) {
  /** `fixed`: outside a scrolling strip (repeating keys fire on touch-down). `tight`: a
   *  34 px key: smaller label, and Shift shows an arrow glyph instead of its word. */
  const render = (k: KeyDef, where: "strip" | "fixed", opts: { fit?: string; half?: "top" | "bottom"; tight?: boolean } = {}) => {
    const press = () => {
      if (k.kind === "special") onKey(k.key);
      else if (k.kind === "mod") onToggleMod(k.mod);
      else if (k.kind === "text") onText(k.text);
      else if (k.kind === "raw") onRaw(k.data);
      else if (k.action === "paste") onPaste();
      else onSnippets();
    };
    const icon = opts.tight && k.id === "shift" ? SHIFT_ICON : ICONS[k.id];
    const repeat = k.kind === "special" && k.repeat ? (where === "strip" ? "hold" : "down") : undefined;
    const isArrow = ARROW_IDS.has(k.id);
    const wide = k.label.length > 1 && !isArrow;
    return (
      <Key
        key={k.id}
        id={k.id}
        label={k.name}
        wide={wide}
        fit={opts.fit}
        half={opts.half}
        small={opts.tight}
        repeat={repeat}
        active={k.kind === "mod" ? mods[k.mod] : undefined}
        onPress={press}
        className={cx(k.kind === "action" && "gap-1 font-sans", k.id.startsWith("c:") && "font-sans")}
      >
        {icon}
        {isArrow ? null : k.kind === "action" || !icon ? <span className="max-w-24 truncate">{k.label}</span> : null}
      </Key>
    );
  };
  const fixed = (id: string, opts: { fit?: string; half?: "top" | "bottom"; tight?: boolean } = {}) => render(fixedKey(id), "fixed", opts);

  const keyboardKey = (fit?: string) => (
    <Key id="keyboard" label={keyboardOpen ? "Hide keyboard" : "Show keyboard"} onPress={onToggleKeyboard} fit={fit} className="text-fg-2">
      {keyboardOpen ? <KeyboardOff size={18} aria-hidden /> : <Keyboard size={18} aria-hidden />}
    </Key>
  );
  const strip = "no-scrollbar flex min-w-0 flex-1 touch-pan-x items-center gap-1 overflow-x-auto overscroll-x-contain px-1";
  const stripOf = (list: readonly KeyDef[]) => (
    <div className={strip} data-testid="key-strip">
      {list.map((k) => render(k, "strip"))}
    </div>
  );

  const plan = planBar(layout, keys, compact);
  let body: ReactNode;
  if (plan.layout === "classic") {
    body = compact ? (
      <div className="flex items-center py-1">
        {stripOf(plan.strip)}
        <div className="shrink-0 border-l border-line px-1">{keyboardKey()}</div>
      </div>
    ) : (
      <>
        <div className={cx("flex items-center gap-1 px-1 pt-1", plan.strip.length === 0 && "pb-1")}>
          <div className="flex min-w-0 flex-1 items-center gap-1 [&>button]:min-w-0 [&>button]:flex-1 [&>button]:px-0">
            {plan.top.map((k) => render(k, "fixed"))}
          </div>
          {keyboardKey()}
        </div>
        {plan.strip.length > 0 && <div className="flex items-center py-1">{stripOf(plan.strip)}</div>}
      </>
    );
  } else if (plan.layout === "compact") {
    // One row: modifiers | strip | ← ↑↓ → (MacBook-style half keys) and the keyboard key.
    const fit = compact ? undefined : "w-8.5 px-0";
    body = (
      <div className="flex items-center gap-0.5 px-1 py-1">
        <div className={cx(LEFT_EDGE, "pr-0.5", compact ? "gap-1" : "gap-0.5")}>
          {["esc", "shift", "ctrl", "alt", "tab"].map((id) => fixed(id, { fit: compact ? undefined : "min-w-8.5 px-0.5", tight: !compact }))}
        </div>
        {stripOf(plan.strip)}
        <div className={cx(RIGHT_EDGE, "pl-0.5", compact ? "gap-1" : "gap-0.5")}>
          {fixed("left", { fit })}
          <div className="flex flex-col gap-0" data-testid="half-keys">
            {fixed("up", { fit: fit ?? "w-10 px-0", half: "top" })}
            {fixed("down", { fit: fit ?? "w-10 px-0", half: "bottom" })}
          </div>
          {fixed("right", { fit })}
          {keyboardKey(fit)}
        </div>
      </div>
    );
  } else if (plan.layout === "split") {
    // Row 1 fixed: Esc ⇧ Ctrl Alt Tab … ← ↑ ↓ → ⌨; row 2: the strip.
    body = (
      <>
        <div className="flex items-center justify-between gap-2 px-1 pt-1">
          <div className="flex min-w-0 flex-1 items-center gap-0.5">{["esc", "shift", "ctrl", "alt", "tab"].map((id) => fixed(id, { fit: TIGHT, tight: true }))}</div>
          <div className="flex min-w-0 flex-1 items-center justify-end gap-0.5">
            {["left", "up", "down", "right"].map((id) => fixed(id, { fit: TIGHT }))}
            {keyboardKey(TIGHT)}
          </div>
        </div>
        <div className="flex items-center py-1">{stripOf(plan.strip)}</div>
      </>
    );
  } else if (plan.layout === "laptop") {
    // Inverted T on the right: [ ] ↑ ⌨ over ← ↓ →, so ↑ is exactly above ↓.
    const left = "px-1.5";
    body = (
      <div className="flex flex-col gap-1 px-1 py-1">
        <div className="flex items-center">
          <div className={cx(LEFT_EDGE, "gap-1 pr-1")}>{["esc", "tab"].map((id) => fixed(id, { fit: cx("min-w-10", left) }))}</div>
          {stripOf(plan.strip1)}
          <div className={cx(RIGHT_EDGE, "gap-1 pl-1")}>
            <span aria-hidden className="w-10 shrink-0" />
            {fixed("up", { fit: T_CELL })}
            {keyboardKey(T_CELL)}
          </div>
        </div>
        <div className="flex items-center">
          <div className={cx(LEFT_EDGE, "gap-1 pr-1")}>{["shift", "ctrl", "alt"].map((id) => fixed(id, { fit: cx("min-w-10", left) }))}</div>
          {stripOf(plan.strip2)}
          <div className={cx(RIGHT_EDGE, "gap-1 pl-1")}>{["left", "down", "right"].map((id) => fixed(id, { fit: T_CELL }))}</div>
        </div>
      </div>
    );
  } else {
    // Pad: laptop-style modifiers and two strips on the left, the swipe pad right.
    const left = "min-w-10 px-1.5";
    body = (
      <div className="flex items-center gap-1 py-1 pl-1 pr-1.5">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-center">
            <div className={cx(LEFT_EDGE, "gap-1 pr-1")}>{["esc", "tab"].map((id) => fixed(id, { fit: left }))}</div>
            {stripOf(plan.strip1)}
            <div className={cx(RIGHT_EDGE, "pl-1")}>{keyboardKey()}</div>
          </div>
          <div className="flex items-center">
            <div className={cx(LEFT_EDGE, "gap-1 pr-1")}>{["shift", "ctrl", "alt"].map((id) => fixed(id, { fit: left }))}</div>
            {stripOf(plan.strip2)}
          </div>
        </div>
        <SwipePad onArrow={onKey} />
      </div>
    );
  }

  return (
    <div
      role="toolbar"
      aria-label="Terminal keys"
      data-testid="key-bar"
      data-layout={plan.layout}
      className={cx(
        "shrink-0 border-t border-line bg-surface pl-[var(--sal)] pr-[var(--sar)]",
        // With the keyboard up there is no home indicator below the bar.
        !keyboardOpen && "pb-sab",
        disabled && "pointer-events-none opacity-50",
      )}
    >
      {body}
    </div>
  );
}
