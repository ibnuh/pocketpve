import { X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "../../lib/cx.ts";
import { useDesk } from "../../lib/media.ts";
import { menuAnchor, placeMenu, type Anchor } from "../../lib/menu-anchor.ts";
import { joinSheets } from "../../lib/sheets.ts";
import { Button, IconButton } from "./Button.tsx";
import { SHEET_BUTTONS } from "./SheetFooter.tsx";

let openSheets = 0;
/** Scroll lock, and the app behind the sheets (portalled to <body>) taken out of reach:
 *  `inert` stops focus, clicks and find-in-page; `aria-hidden` hides it from screen readers
 *  on browsers that do not know `inert` yet. */
function lockScroll(lock: boolean): void {
  openSheets = Math.max(0, openSheets + (lock ? 1 : -1));
  const root = document.getElementById("root");
  if (openSheets > 0) {
    document.documentElement.dataset.sheetOpen = "";
    if (root) {
      root.inert = true;
      root.setAttribute("aria-hidden", "true");
    }
  } else {
    delete document.documentElement.dataset.sheetOpen;
    if (root) {
      root.inert = false;
      root.removeAttribute("aria-hidden");
    }
  }
}

/** Who opened each sheet, so a sheet opened from inside another (menu -> confirm) can
 *  hand focus back past the menu once that has gone. */
const openers = new WeakMap<HTMLElement, HTMLElement | undefined>();

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const EXIT_MS = 180;

/** A field whose content would be lost with the sheet: not a search, not a "type the name". */
const draftField = (t: EventTarget | null) =>
  (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) && !t.matches('[type="search"],[role="combobox"],[data-no-draft]') ? t : undefined;
const fieldValue = (f: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => (f.type === "checkbox" ? String((f as HTMLInputElement).checked) : f.value);

export type BottomSheetDesktopMode = "dialog" | "drawer" | "menu";

export interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** Line under the title (e.g. "CT 104 · running"). */
  subtitle?: ReactNode;
  /** Sticky area under the scrollable body for the main buttons. A sheet with a footer asks
   *  before the scrim, a drag, Escape or Back discard what was typed in it. */
  footer?: ReactNode;
  /** Prevent dismissal by scrim, Escape or drag (while a request is in flight). */
  locked?: boolean;
  /** Body padding. "gutter" (default) insets the content by the page gutter, so text and
   *  fields never touch the screen edges. "none" is for edge-to-edge content (KeyValue
   *  lists, sticky Tabs, menus of SheetActions): inset anything else in it with px-gutter. */
  pad?: "gutter" | "none";
  /** Desktop presentation (>= 1200 px): centred "dialog" (default), right-edge slide-over "drawer", or
   *  "menu" for a list of SheetActions: a small menu at the button or right click that opened it
   *  (a dialog when nothing on the page did, as from the command palette). */
  desktopMode?: BottomSheetDesktopMode;
  children?: ReactNode;
}

/** True inside a BottomSheet body that pads its content, so SheetAction can bleed to the edges. */
const PaddedSheet = createContext(false);
/** True inside a desktop menu: SheetAction is then one compact line. */
const InMenu = createContext(false);

/** The part of the window the user can see: neither Android Chrome nor iOS Safari shrink
 *  the layout viewport for the on-screen keyboard, so a sheet pinned to `bottom: 0` ends up
 *  with its footer (and often the field being typed in) behind the keyboard. Undefined when
 *  it is the whole window, and while the page is pinch-zoomed. */
function useVisibleArea(active: boolean): { top: number; height: number } | undefined {
  const [area, setArea] = useState<{ top: number; height: number }>();
  useEffect(() => {
    const vv = window.visualViewport;
    if (!active || !vv) return;
    const update = () => {
      const zoomed = Math.abs(vv.scale - 1) > 0.01;
      const top = Math.max(0, Math.round(vv.offsetTop));
      const height = Math.round(vv.height);
      const whole = top === 0 && height >= window.innerHeight - 1;
      setArea((prev) => (zoomed || whole ? undefined : prev?.top === top && prev.height === height ? prev : { top, height }));
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      setArea(undefined);
    };
  }, [active]);
  return area;
}

/** Modal sheet anchored to the bottom (centred column on wide screens, a centred dialog on desktop).
 *  Drag the header down to dismiss; Escape, Back and scrim tap close it; focus is trapped inside
 *  and restored to the opener; the page behind does not scroll. */
export function BottomSheet({ open, onClose, title, subtitle, footer, locked, pad = "gutter", desktopMode = "dialog", children }: BottomSheetProps) {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const drag = useRef<{ y: number; t: number; dy: number } | undefined>(undefined);
  const [dragY, setDragY] = useState(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const footerRef = useRef(!!footer);
  footerRef.current = !!footer;
  const [asking, setAsking] = useState(false);
  const dirty = useRef<() => boolean>(() => false);
  const keepEditing = useRef<HTMLDivElement>(null);
  const visible = useVisibleArea(mounted);
  const desk = useDesk();
  const [anchor, setAnchor] = useState<Anchor>();
  const isMenu = desk && desktopMode === "menu" && !!anchor;
  const menuRef = useRef(isMenu);
  menuRef.current = isMenu;

  // Measured before the first paint, and again as what it lists changes.
  useLayoutEffect(() => {
    const el = panel.current;
    if (!mounted || !isMenu || !el) return;
    const place = () => {
      const { left, top } = placeMenu(anchor, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight });
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [mounted, isMenu, anchor]);

  useEffect(() => {
    if (open) {
      setAnchor(menuAnchor());
      setMounted(true);
      setClosing(false);
      setDragY(0);
      return;
    }
    if (!mounted) return;
    setClosing(true);
    const id = setTimeout(() => {
      setMounted(false);
      setClosing(false);
    }, EXIT_MS);
    return () => clearTimeout(id);
  }, [open, mounted]);

  /** A dismissal that was not asked for by name. False when the sheet stays. */
  const requestClose = useCallback(() => {
    if (lockedRef.current) return false;
    if (footerRef.current && dirty.current()) {
      setAsking(true);
      return false;
    }
    onCloseRef.current();
    return true;
  }, []);

  useEffect(() => (open ? joinSheets({ close: requestClose }) : undefined), [open, requestClose]);

  // What was typed or picked. Before the focus effect below, to see the first value.
  useEffect(() => {
    const el = panel.current;
    if (!open || !mounted || !el) return;
    setAsking(false);
    const first = new Map<Element, string>();
    const changed = new Set<Element>();
    const onFocus = (e: Event) => {
      const f = draftField(e.target);
      if (f && !first.has(f)) first.set(f, fieldValue(f));
    };
    const onEdit = (e: Event) => {
      const f = draftField(e.target);
      if (!f) return;
      if (f.type !== "radio" && first.get(f) === fieldValue(f)) changed.delete(f);
      else changed.add(f);
      // Only typing on: "change" also fires as the focus leaves for the question itself.
      if (e.type === "input") setAsking(false);
    };
    el.addEventListener("focusin", onFocus);
    el.addEventListener("input", onEdit);
    el.addEventListener("change", onEdit);
    dirty.current = () => [...changed].some((f) => f.isConnected);
    return () => {
      el.removeEventListener("focusin", onFocus);
      el.removeEventListener("input", onEdit);
      el.removeEventListener("change", onEdit);
      dirty.current = () => false;
    };
  }, [open, mounted]);

  useEffect(() => {
    if (asking) keepEditing.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [asking]);

  // Scroll lock, focus trap, Escape, focus restore.
  useEffect(() => {
    if (!mounted) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const host = opener?.closest<HTMLElement>("[data-sheet-panel]");
    const fallback = host ? openers.get(host) : undefined;
    lockScroll(true);
    const el = panel.current;
    if (el) openers.set(el, opener);
    (el?.querySelector<HTMLElement>("[data-autofocus]") ?? el)?.focus({ preventScroll: true });

    const onKey = (e: KeyboardEvent) => {
      if (!el) return;
      // Only the top-most sheet reacts.
      const sheets = document.querySelectorAll("[data-sheet-panel]");
      if (sheets[sheets.length - 1] !== el) return;
      if (e.key === "Escape") {
        if (e.target instanceof HTMLElement && e.target.dataset.keepsEscape) return;
        e.stopPropagation();
        // Also keeps CloseWatcher from closing a second time.
        e.preventDefault();
        requestClose();
        return;
      }
      const arrow = menuRef.current && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key);
      if (e.key !== "Tab" && !arrow) return;
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.offsetParent !== null);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        e.preventDefault();
        el.focus();
        return;
      }
      const active = document.activeElement;
      if (arrow) {
        e.preventDefault();
        const at = items.indexOf(active as HTMLElement);
        const to = e.key === "Home" ? 0 : e.key === "End" ? -1 : e.key === "ArrowDown" ? (at + 1) % items.length : at <= 0 ? -1 : at - 1;
        items.at(to)?.focus();
        return;
      }
      if (e.shiftKey && (active === first || active === el || !el.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !el.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      lockScroll(false);
      // Restore focus only when it is not already somewhere else on purpose: a menu that
      // finishes closing after it opened a confirm sheet must not pull focus out of it.
      const cur = document.activeElement;
      if (cur && cur !== document.body && !el?.contains(cur)) return;
      const target = opener?.isConnected ? opener : fallback;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [mounted, requestClose]);

  // The keyboard just took space: bring the field being typed in back into view.
  useEffect(() => {
    if (!visible) return;
    const el = document.activeElement;
    if (el instanceof HTMLElement && panel.current?.contains(el) && el.matches("input,textarea,select")) el.scrollIntoView({ block: "nearest" });
  }, [visible]);

  if (!mounted) return null;

  const onPointerDown = (e: React.PointerEvent) => {
    if (locked || desk) return;
    if ((e.target as HTMLElement).closest("button,a,input")) return;
    drag.current = { y: e.clientY, t: performance.now(), dy: 0 };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    d.dy = Math.max(0, e.clientY - d.y);
    setDragY(d.dy);
  };
  const onPointerEnd = () => {
    const d = drag.current;
    if (!d) return;
    drag.current = undefined;
    const velocity = d.dy / Math.max(1, performance.now() - d.t);
    if (!((d.dy > 110 || (d.dy > 30 && velocity > 0.6)) && requestClose())) setDragY(0);
  };

  const isDrawer = desk && desktopMode === "drawer";
  const padded = pad === "gutter" && !isMenu;

  return createPortal(
    <div
      className={cx(
        "fixed top-0 z-50 flex h-full overscroll-contain",
        // A drawer and a menu stay clear of the page's scrollbar; a dialog stays centred.
        isDrawer || isMenu ? "inset-x-0" : "inset-x-page",
        isDrawer ? "items-stretch justify-end" : "items-end justify-center desk:items-center",
      )}
      style={visible ? { top: visible.top, height: visible.height } : undefined}
    >
      <div
        className={cx(
          "absolute inset-0 transition-opacity duration-200",
          !isMenu && "bg-scrim",
          closing ? "opacity-0" : "animate-fade-in",
        )}
        onClick={requestClose}
        onContextMenu={
          isMenu
            ? (e) => {
                e.preventDefault();
                requestClose();
              }
            : undefined
        }
        aria-hidden
      />
      <div
        ref={panel}
        data-sheet-panel
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        // From the moment it is closed: while it slides away a double tap would confirm twice.
        inert={closing || !open}
        tabIndex={-1}
        className={cx(
          "flex flex-col border border-line bg-surface shadow-sheet outline-none",
          isMenu ? "absolute max-h-[calc(100%-16px)] w-64 rounded-card border-line-strong" : "relative w-full",
          isMenu
            ? ""
            : isDrawer
            ? "h-full max-h-none max-w-[480px] rounded-none rounded-l-sheet border-y-0 border-r-0"
            : "max-h-[88%] max-w-[560px] rounded-t-sheet border-b-0 wide:mb-6 wide:rounded-sheet wide:border-b desk:mb-0 desk:max-h-[80%]",
          isDrawer
            ? !closing && "animate-drawer-in"
            : !closing && dragY === 0 && (isMenu ? "animate-fade-in" : "animate-sheet-in desk:animate-pop-in"),
          isDrawer
            ? "transition-transform duration-200 ease-out"
            : (closing || dragY === 0) && "transition-transform duration-200 ease-out desk:transition-opacity desk:duration-150",
          !isDrawer && closing && "desk:opacity-0",
        )}
        style={{
          transform: closing
            ? isDrawer
              ? "translateX(100%)"
              : desk
                ? undefined
                : "translateY(110%)"
            : dragY
              ? `translateY(${dragY}px)`
              : undefined,
        }}
      >
        {isMenu ? (
          (title || subtitle) && (
            <div className="shrink-0 border-b border-line px-3 py-2">
              {title && (
                <h2 id={titleId} className="truncate text-13 font-semibold leading-tight">
                  {title}
                </h2>
              )}
              {subtitle && <div className="mt-0.5 truncate text-xs text-fg-2">{subtitle}</div>}
            </div>
          )
        ) : (
          <div
            className="shrink-0 cursor-grab touch-none select-none desk:cursor-auto desk:pt-1"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerEnd}
            onPointerCancel={onPointerEnd}
          >
            <div className="mx-auto mt-2 h-1 w-9 rounded-full bg-surface-3 desk:hidden" aria-hidden />
            <div className="flex min-h-12 items-start gap-2 pl-gutter pr-1 pt-2">
              <div className="min-w-0 flex-1 py-1.5">
                {title && (
                  <h2 id={titleId} className="truncate text-17 font-semibold leading-tight">
                    {title}
                  </h2>
                )}
                {subtitle && <div className="mt-0.5 truncate text-13 text-fg-2">{subtitle}</div>}
              </div>
              <IconButton label="Close" icon={<X size={20} />} onClick={onClose} disabled={locked} />
            </div>
          </div>
        )}
        {/* A scrollbar that takes room must not push the content sideways as it appears. Around a
            padded body it lives in the right padding; a drawer, long and filled late, keeps
            a strip free for it. */}
        <div className="@container flex min-h-0 flex-1 flex-col">
          <div
            className={cx(
              "min-h-0 flex-1 overflow-y-auto overscroll-contain",
              isMenu ? "py-1" : "pb-2",
              padded && "overflow-x-hidden pl-gutter pt-1 [scrollbar-gutter:stable]",
              isDrawer && "[scrollbar-gutter:stable]",
            )}
          >
            <div className={cx(padded && "pr-scroll-4")}>
              <InMenu.Provider value={isMenu}>
                <PaddedSheet.Provider value={pad === "gutter"}>{children}</PaddedSheet.Provider>
              </InMenu.Provider>
            </div>
          </div>
        </div>
        {footer && !asking && <div className="shrink-0 border-t border-line px-gutter pt-3">{footer}</div>}
        {footer && asking && (
          <div ref={keepEditing} className="shrink-0 border-t border-line px-gutter pt-3">
            <p role="alert" className="mb-2 text-15 font-semibold">
              Discard changes?
            </p>
            <div className={SHEET_BUTTONS}>
              <Button
                full
                onClick={() => {
                  setAsking(false);
                  panel.current?.focus({ preventScroll: true });
                }}
              >
                Keep editing
              </Button>
              <Button variant="danger" full onClick={onClose}>
                Discard
              </Button>
            </div>
          </div>
        )}
        {!isMenu && <div className="h-[max(var(--sab),12px)] shrink-0 wide:h-3" />}
      </div>
    </div>,
    document.body,
  );
}

export interface SheetActionProps {
  icon?: ReactNode;
  label: ReactNode;
  /** Second line: what it does, or why it is disabled. */
  description?: ReactNode;
  tone?: "default" | "danger";
  disabled?: boolean;
  onClick?: () => void;
  /** Right side content (badge, chevron). */
  trailing?: ReactNode;
}

/** One row of an action menu inside a BottomSheet (52 px+ touch target). Rows span the
 *  full sheet width, also inside a padded body. */
export function SheetAction({ icon, label, description, tone = "default", disabled, onClick, trailing }: SheetActionProps) {
  const bleed = useContext(PaddedSheet);
  const menu = useContext(InMenu);
  return (
    <button
      type="button"
      disabled={disabled}
      aria-disabled={disabled}
      onClick={onClick}
      title={menu && !disabled && typeof description === "string" ? description : undefined}
      className={cx(
        "pressable flex items-center text-left",
        menu ? "min-h-8 px-3 gap-2.5 py-1 focus-visible:bg-surface-2 focus-visible:outline-none" : "min-h-13 gap-3.5 px-gutter py-2",
        bleed && !menu ? "-mx-gutter w-[calc(100%+2*var(--spacing-gutter))]" : "w-full",
        disabled && "opacity-45",
      )}
    >
      {icon !== undefined && (
        <span
          className={cx(
            "flex shrink-0 items-center justify-center",
            menu ? "size-5 [&_svg]:size-4" : "size-9 rounded-control",
            tone === "danger" ? (menu ? "text-err" : "bg-err-soft text-err") : menu ? "text-fg-2" : "bg-surface-2 text-fg",
          )}
        >
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className={cx("block font-medium", menu ? "text-13" : "text-15", tone === "danger" && "text-err")}>{label}</span>
        {/* A menu says what an entry does on hover; why it is off, always. */}
        {description && (!menu || disabled) && <span className={cx("block leading-snug text-fg-2", menu ? "text-xs" : "text-13")}>{description}</span>}
      </span>
      {trailing}
    </button>
  );
}
