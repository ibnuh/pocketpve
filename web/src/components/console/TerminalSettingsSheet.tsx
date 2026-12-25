import { ArrowDown, ArrowUp, Minus, Pencil, Plus, RotateCcw, SquareTerminal, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import { useColorKey } from "../../lib/theme.ts";
import { BottomSheet, Button, Card, Chip, EmptyState, Gap, IconButton, Segmented, Select, Switch, Tabs, Textarea, TextField } from "../ui/index.ts";
import {
  KEY_GROUPS,
  MAX_CUSTOM_KEYS,
  MAX_KEY_LABEL,
  addKey,
  customKeyId,
  decodeKeyBytes,
  encodeKeyBytes,
  moveKey,
  removeKey,
  resolveKey,
} from "./keybar-config.ts";
import { CLASSIC_FIRST_ROW, KEY_LAYOUTS, LAYOUT_INFO, fixedKeyIds } from "./keybar-layout.ts";
import type { KeyLayout } from "./keybar-layout.ts";
import { FONTS, fontStack, loadFont } from "./term-fonts.ts";
import type { FontId } from "./term-fonts.ts";
import { LIMITS, SCROLLBACK_CHOICES, newId, resetTermPrefs, setTermPrefs, useTermPrefs } from "./term-prefs.ts";
import type { BellMode, CursorStyle, Snippet, TermPrefs } from "./term-prefs.ts";
import { SCHEMES, readAppColors, schemeColors } from "./term-schemes.ts";
import type { SchemeId, TermColors } from "./term-schemes.ts";

export type TermSettingsTab = "look" | "keys" | "snippets" | "behaviour";

const TABS: { value: TermSettingsTab; label: string }[] = [
  { value: "look", label: "Look" },
  { value: "keys", label: "Key bar" },
  { value: "snippets", label: "Snippets" },
  { value: "behaviour", label: "Behaviour" },
];

/** Colours of a scheme. "Match app theme" reads the active palette's tokens (--bg, --fg,
 *  --accent) from the computed style, so it follows every app palette, accent and mode. */
export function useSchemeColors(id: SchemeId): TermColors {
  const colorKey = useColorKey();
  // `colorKey` is a deliberate dep: it means "the app colours changed, re-read them".
  return useMemo(() => schemeColors(id, id === "app" ? readAppColors() : undefined), [id, colorKey]);
}

// --- small building blocks ----------------------------------------------------------------

function Group({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <section className="px-gutter pt-4">
      <div className="mb-2 flex min-h-6 items-center justify-between gap-3 px-1">
        <h3 className="text-14 font-semibold text-fg">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function Stepper({ label, value, display, min, max, step, onChange }: { label: string; value: number; display: string; min: number; max: number; step: number; onChange: (v: number) => void }) {
  return (
    <div className="flex min-h-13 items-center gap-2 py-1">
      <span className="min-w-0 flex-1 text-15 font-medium">
        {label} <span className="num font-normal text-fg-2">{display}</span>
      </span>
      <Button aria-label={`Decrease ${label.toLowerCase()}`} icon={<Minus size={18} aria-hidden />} disabled={value <= min} onClick={() => onChange(value - step)} />
      <Button aria-label={`Increase ${label.toLowerCase()}`} icon={<Plus size={18} aria-hidden />} disabled={value >= max} onClick={() => onChange(value + step)} />
    </div>
  );
}

/** Static sample of terminal output in the chosen colours, font and cursor. */
function Preview({ prefs, colors }: { prefs: TermPrefs; colors: TermColors }) {
  const c = colors;
  const span = (color: string, text: string, bold = false) => (
    <span style={{ color, fontWeight: bold ? 700 : undefined }}>{text}</span>
  );
  const cursor: CSSProperties =
    prefs.cursorStyle === "block"
      ? { background: c.cursor, color: c.cursorAccent }
      : prefs.cursorStyle === "bar"
        ? { boxShadow: `inset 2px 0 0 ${c.cursor}` }
        : { boxShadow: `inset 0 -2px 0 ${c.cursor}` };
  const palette = [c.black, c.red, c.green, c.yellow, c.blue, c.magenta, c.cyan, c.white, c.brightBlack, c.brightRed, c.brightGreen, c.brightYellow, c.brightBlue, c.brightMagenta, c.brightCyan, c.brightWhite];
  return (
    <div
      aria-label="Preview of the terminal"
      role="img"
      data-testid="term-preview"
      className="overflow-hidden rounded-card border border-line px-3 py-2.5"
      style={{
        background: c.background,
        color: c.foreground,
        fontFamily: fontStack(prefs.font),
        fontSize: prefs.fontSize,
        lineHeight: prefs.lineHeight,
        letterSpacing: prefs.letterSpacing,
        whiteSpace: "pre",
        // xterm draws one glyph per cell, so it never shows ligatures; neither does the preview.
        fontVariantLigatures: "none",
      }}
    >
      <div>
        {span(c.green, "root@pve", true)}:{span(c.blue, "~", true)}# ls -l
      </div>
      <div>
        {span(c.blue, "backups", true)} {span(c.cyan, "iso")} {span(c.green, "run.sh", true)} notes.txt
      </div>
      <div>
        {span(c.red, "error:")} disk {span(c.yellow, "92%")} full
      </div>
      <div>{span(c.brightBlack, "# 0O 1lI {} [] => != ->")}</div>
      <div aria-hidden className="mt-1 flex gap-0.5">
        {palette.map((p, i) => (
          <span key={i} className="h-3 flex-1 rounded-[2px]" style={{ background: p }} />
        ))}
      </div>
      <div className="mt-1">
        {span(c.green, "root@pve", true)}:{span(c.blue, "~", true)}#{" "}
        <span className={cx(prefs.cursorBlink && "motion-safe:animate-pulse")} style={cursor}>
          {" "}
        </span>
      </div>
    </div>
  );
}

function SchemeSwatch({ id, name, selected, onSelect }: { id: SchemeId; name: string; selected: boolean; onSelect: () => void }) {
  const c = useSchemeColors(id);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cx(
        "pressable flex min-h-14 min-w-0 items-center gap-2.5 rounded-control border p-2 text-left",
        selected ? "border-accent ring-2 ring-accent/30" : "border-line",
      )}
    >
      <span aria-hidden className="flex h-10 w-12 shrink-0 flex-col justify-center gap-1 rounded-chip border border-line px-1.5" style={{ background: c.background }}>
        <span className="h-1 w-7 rounded-full" style={{ background: c.foreground }} />
        <span className="flex gap-0.5">
          {[c.red, c.green, c.yellow, c.blue, c.magenta].map((p, i) => (
            <span key={i} className="size-1.5 rounded-full" style={{ background: p }} />
          ))}
        </span>
      </span>
      <span className="min-w-0 flex-1 truncate text-14 font-medium">{name}</span>
    </button>
  );
}

/** Mini diagram of a key bar layout: grey modifiers, accent arrows, faint scrolling keys,
 *  an outlined keyboard key. Decorative; the option's name and description say it in words. */
function LayoutDiagram({ layout }: { layout: KeyLayout }) {
  const cell = "h-2.5 w-2 shrink-0 rounded-[2px]";
  const mod = (n: number) => Array.from({ length: n }, (_, i) => <i key={`m${i}`} className={cx(cell, "bg-fg-2")} />);
  const arrow = (key: string) => <i key={key} className={cx(cell, "bg-accent")} />;
  const kb = <i key="kb" className={cx(cell, "border border-fg-3")} />;
  const strip = (key: string) => (
    <span key={key} className="flex min-w-0 flex-1 gap-0.5 overflow-hidden">
      {Array.from({ length: 6 }, (_, i) => (
        <i key={i} className={cx(cell, "border border-line-strong")} />
      ))}
    </span>
  );
  const row = (children: ReactNode, key?: string) => (
    <span key={key} className="flex items-center gap-0.5">
      {children}
    </span>
  );
  const gap = (key: string) => <i key={key} className="w-1 shrink-0" />;
  let body: ReactNode;
  if (layout === "classic")
    body = (
      <>
        {row([...mod(4), arrow("l"), arrow("d"), arrow("u"), arrow("r"), gap("g"), kb])}
        {row(strip("s"))}
      </>
    );
  else if (layout === "laptop")
    body = (
      <>
        {row([...mod(2), gap("g1"), strip("s"), gap("g2"), <i key="e" className="w-2 shrink-0" />, arrow("u"), kb])}
        {row([...mod(3), gap("g1"), strip("s"), gap("g2"), arrow("l"), arrow("d"), arrow("r")])}
      </>
    );
  else if (layout === "compact")
    body = row([
      ...mod(5),
      gap("g1"),
      strip("s"),
      gap("g2"),
      arrow("l"),
      <span key="ud" className="flex shrink-0 flex-col gap-px">
        <i className="h-[4.5px] w-2 rounded-[2px] bg-accent" />
        <i className="h-[4.5px] w-2 rounded-[2px] bg-accent" />
      </span>,
      arrow("r"),
      kb,
    ]);
  else if (layout === "split")
    body = (
      <>
        {row([...mod(5), <i key="sp" className="min-w-1 flex-1" />, arrow("l"), arrow("u"), arrow("d"), arrow("r"), kb])}
        {row(strip("s"))}
      </>
    );
  else
    body = (
      <span className="flex items-center gap-1">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {row([...mod(2), gap("g1"), strip("s"), kb], "r1")}
          {row([...mod(3), gap("g1"), strip("s")], "r2")}
        </span>
        <span className="flex size-5.5 shrink-0 items-center justify-center rounded-full border-2 border-accent">
          <i className="size-1 rounded-full bg-accent" />
        </span>
      </span>
    );
  return (
    <span aria-hidden className="flex h-9 w-full flex-col justify-center gap-0.5 rounded-chip border border-line bg-surface-2 px-1.5 [&_i]:block">
      {body}
    </span>
  );
}

function LayoutPicker({ value }: { value: KeyLayout }) {
  return (
    <div role="radiogroup" aria-label="Key layout" className="grid grid-cols-2 gap-2">
      {KEY_LAYOUTS.map((id) => {
        const selected = value === id;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => setTermPrefs({ keyLayout: id })}
            className={cx(
              "pressable flex min-h-touch min-w-0 flex-col gap-1.5 rounded-control border p-2 text-left",
              selected ? "border-accent ring-2 ring-accent/30" : "border-line",
            )}
          >
            <LayoutDiagram layout={id} />
            <span className="min-w-0">
              <span className="block text-14 font-medium">{LAYOUT_INFO[id].name}</span>
              <span className="block text-xs leading-snug text-fg-2">{LAYOUT_INFO[id].description}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

const LAYOUT_HINT: Record<KeyLayout, string> = {
  classic: `The first ${CLASSIC_FIRST_ROW} keys share the top row; the others scroll in the row below.`,
  laptop: "Esc, Tab, Shift, Ctrl, Alt and the arrows have fixed places in this layout. The other keys scroll in two rows: the first half on top, the rest below.",
  pad: "Esc, Tab, Shift, Ctrl, Alt and the arrow pad have fixed places in this layout. The other keys scroll in two rows: the first half on top, the rest below.",
  compact: "Esc, Shift, Ctrl, Alt, Tab and the arrows have fixed places in this layout. The other keys scroll between them.",
  split: "Esc, Shift, Ctrl, Alt, Tab and the arrows fill the top row in this layout. The other keys scroll in the row below.",
};

// --- tabs ---------------------------------------------------------------------------------

function LookTab({ prefs }: { prefs: TermPrefs }) {
  const colors = useSchemeColors(prefs.scheme);
  const [fontState, setFontState] = useState<"idle" | "loading" | "failed">("idle");
  useEffect(() => {
    let live = true;
    if (prefs.font === "system") return setFontState("idle");
    setFontState("loading");
    void loadFont(prefs.font).then((ok) => live && setFontState(ok ? "idle" : "failed"));
    return () => {
      live = false;
    };
  }, [prefs.font]);
  const L = LIMITS;
  return (
    <>
      <div className="px-gutter pt-3">
        <Preview prefs={prefs} colors={colors} />
      </div>
      <Group title="Colour scheme">
        <div role="radiogroup" aria-label="Colour scheme" className="grid grid-cols-2 gap-2">
          {SCHEMES.map((s) => (
            <SchemeSwatch key={s.id} id={s.id} name={s.name} selected={prefs.scheme === s.id} onSelect={() => setTermPrefs({ scheme: s.id })} />
          ))}
        </div>
      </Group>
      <Group title="Text">
        <Select<FontId>
          label="Font"
          value={prefs.font}
          onChange={(font) => setTermPrefs({ font })}
          options={FONTS.map((f) => ({ value: f.id, label: f.name }))}
          hint={fontState === "loading" ? "Loading font…" : fontState === "failed" ? "Could not load the font; using the system font." : undefined}
        />
        <div className="mt-2 divide-y divide-line">
          <Stepper label="Size" value={prefs.fontSize} display={`${prefs.fontSize} px`} min={L.fontSize.min} max={L.fontSize.max} step={1} onChange={(fontSize) => setTermPrefs({ fontSize })} />
          <Stepper
            label="Line height"
            value={prefs.lineHeight}
            display={prefs.lineHeight.toFixed(2)}
            min={L.lineHeight.min}
            max={L.lineHeight.max}
            step={L.lineHeight.step}
            onChange={(lineHeight) => setTermPrefs({ lineHeight })}
          />
          <Stepper
            label="Letter spacing"
            value={prefs.letterSpacing}
            display={`${prefs.letterSpacing} px`}
            min={L.letterSpacing.min}
            max={L.letterSpacing.max}
            step={L.letterSpacing.step}
            onChange={(letterSpacing) => setTermPrefs({ letterSpacing })}
          />
        </div>
        <p className="mt-1 px-1 text-13 leading-snug text-fg-3">Pinch the terminal with two fingers to change the size.</p>
      </Group>
      <Group title="Cursor">
        <Segmented<CursorStyle>
          label="Cursor shape"
          className="flex w-full"
          items={[
            { value: "block", label: "Block" },
            { value: "bar", label: "Bar" },
            { value: "underline", label: "Underline" },
          ]}
          value={prefs.cursorStyle}
          onChange={(cursorStyle) => setTermPrefs({ cursorStyle })}
        />
        <Switch label="Blinking cursor" checked={prefs.cursorBlink} onChange={(cursorBlink) => setTermPrefs({ cursorBlink })} className="mt-1" />
      </Group>
      <div className="px-gutter pt-3">
        <Button variant="ghost" full icon={<RotateCcw size={16} aria-hidden />} onClick={() => resetTermPrefs("look")}>
          Reset look to defaults
        </Button>
      </div>
    </>
  );
}

function BehaviourTab({ prefs }: { prefs: TermPrefs }) {
  const choices: number[] = [...SCROLLBACK_CHOICES];
  if (!choices.includes(prefs.scrollback)) choices.push(prefs.scrollback);
  choices.sort((a, b) => a - b);
  return (
    <>
      <Group title="Scrollback">
        <Select
          label="Lines kept"
          value={String(prefs.scrollback)}
          onChange={(v) => setTermPrefs({ scrollback: Number(v) })}
          options={choices.map((n) => ({ value: String(n), label: `${n.toLocaleString("en-US")} lines` }))}
          hint="More lines use more memory on this device."
        />
      </Group>
      <Group title="Bell">
        <Segmented<BellMode>
          label="Bell"
          className="flex w-full"
          items={[
            { value: "off", label: "Off" },
            { value: "vibrate", label: "Vibrate" },
            { value: "visual", label: "Flash" },
          ]}
          value={prefs.bell}
          onChange={(bell) => setTermPrefs({ bell })}
        />
        <p className="mt-2 px-1 text-13 leading-snug text-fg-3">Vibrate works on Android; other phones flash instead.</p>
      </Group>
      <Group title="Input and screen">
        <div className="divide-y divide-line">
          <Switch
            label="Show typing at once"
            description="On a slow connection, before the host has answered. Never at password prompts"
            checked={prefs.instantEcho}
            onChange={(instantEcho) => setTermPrefs({ instantEcho })}
          />
          <Switch
            label="Copy on select"
            description="Selected text goes to the clipboard right away"
            checked={prefs.copyOnSelect}
            onChange={(copyOnSelect) => setTermPrefs({ copyOnSelect })}
          />
          <Switch
            label="Option/Alt as Meta"
            description="On a hardware keyboard, Alt+key sends Esc then the key"
            checked={prefs.altIsMeta}
            onChange={(altIsMeta) => setTermPrefs({ altIsMeta })}
          />
          <Switch
            label="Keep the screen awake"
            description="While a terminal is connected"
            checked={prefs.wakeLock}
            onChange={(wakeLock) => setTermPrefs({ wakeLock })}
          />
          <Switch
            label="Draw with the GPU"
            description="Faster. Turn it off if characters look wrong on this device"
            checked={prefs.gpu}
            onChange={(gpu) => setTermPrefs({ gpu })}
          />
        </div>
      </Group>
      <div className="px-gutter pt-3">
        <Button variant="ghost" full icon={<RotateCcw size={16} aria-hidden />} onClick={() => resetTermPrefs("behaviour")}>
          Reset behaviour to defaults
        </Button>
      </div>
    </>
  );
}

function KeysTab({ prefs }: { prefs: TermPrefs }) {
  const [label, setLabel] = useState("");
  const [bytes, setBytes] = useState("");
  const [editing, setEditing] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const keys = prefs.keys.map((id) => ({ id, def: resolveKey(id, prefs.customKeys) }));
  const fixed = new Set(fixedKeyIds(prefs.keyLayout));
  const classic = prefs.keyLayout === "classic";

  const saveCustom = () => {
    const name = label.trim();
    if (!name) return setError("Give the key a label");
    const r = decodeKeyBytes(bytes);
    if (!r.ok) return setError(r.error);
    setError(undefined);
    if (editing) {
      setTermPrefs((p) => ({ customKeys: p.customKeys.map((k) => (k.id === editing ? { ...k, label: name, data: r.data } : k)) }));
    } else {
      const id = newId();
      setTermPrefs((p) => ({ customKeys: [...p.customKeys, { id, label: name, data: r.data }], keys: addKey(p.keys, customKeyId(id)) }));
    }
    setLabel("");
    setBytes("");
    setEditing(undefined);
  };

  return (
    <>
      <Group title="Key layout">
        <LayoutPicker value={prefs.keyLayout} />
        <p className="mt-2 px-1 text-13 leading-snug text-fg-3">With little height (landscape), Laptop, Split and Pad use the Compact row.</p>
      </Group>

      <Group title={`On the bar (${prefs.keys.length})`}>
        <p className="mb-2 px-1 text-13 leading-snug text-fg-3">{LAYOUT_HINT[prefs.keyLayout]}</p>
        {keys.length === 0 ? (
          <Card>
            <p className="text-sm text-fg-2">The key bar is empty. Add keys below.</p>
          </Card>
        ) : (
          <Card pad="none">
            {keys.map(({ id, def }, i) => (
              <div
                key={id}
                className={cx("flex min-h-13 items-center gap-1 pl-3 pr-1", classic && i === CLASSIC_FIRST_ROW - 1 && keys.length > CLASSIC_FIRST_ROW && "border-b-2 !border-b-line-strong")}
                data-testid="bar-key"
              >
                <span className="num w-6 shrink-0 text-xs text-fg-3">{i + 1}</span>
                <span className="flex h-8 min-w-10 shrink-0 items-center justify-center rounded-chip border border-line bg-surface-2 px-2 font-mono text-13">
                  {def?.label ?? id}
                </span>
                <span className="min-w-0 flex-1 truncate pl-2 text-13 text-fg-2">
                  {def?.name}
                  {fixed.has(id) && <span className="text-fg-3"><Gap />fixed</span>}
                </span>
                <IconButton label={`Move ${def?.name ?? id} up`} icon={<ArrowUp size={18} />} disabled={i === 0} onClick={() => setTermPrefs((p) => ({ keys: moveKey(p.keys, i, -1) }))} />
                <IconButton
                  label={`Move ${def?.name ?? id} down`}
                  icon={<ArrowDown size={18} />}
                  disabled={i === keys.length - 1}
                  onClick={() => setTermPrefs((p) => ({ keys: moveKey(p.keys, i, 1) }))}
                />
                <IconButton label={`Remove ${def?.name ?? id}`} icon={<X size={18} />} onClick={() => setTermPrefs((p) => ({ keys: removeKey(p.keys, i) }))} />
              </div>
            ))}
          </Card>
        )}
      </Group>

      <Group title="Add keys">
        {KEY_GROUPS.map(({ group, keys: defs }) => {
          const missing = defs.filter((d) => !prefs.keys.includes(d.id));
          if (!missing.length) return null;
          return (
            <div key={group} className="mb-3">
              <div className="mb-1.5 px-1 text-13 font-medium text-fg-2">{group}</div>
              <div className="flex flex-wrap gap-2">
                {missing.map((d) => (
                  <Chip key={d.id} icon={<Plus size={14} aria-hidden />} onClick={() => setTermPrefs((p) => ({ keys: addKey(p.keys, d.id) }))} className="font-mono">
                    {d.label}
                  </Chip>
                ))}
              </div>
            </div>
          );
        })}
      </Group>

      <Group title="Custom keys">
        {prefs.customKeys.length > 0 && (
          <Card pad="none" className="mb-3">
            {prefs.customKeys.map((k) => {
              const onBar = prefs.keys.includes(customKeyId(k.id));
              return (
                <div key={k.id} className="flex min-h-13 items-center gap-1 pl-3 pr-1">
                  <span className="flex h-8 min-w-10 shrink-0 items-center justify-center rounded-chip border border-line bg-surface-2 px-2 text-13">{k.label}</span>
                  <span className="min-w-0 flex-1 truncate pl-2 font-mono text-13 text-fg-2">{encodeKeyBytes(k.data)}</span>
                  {!onBar && (
                    <IconButton label={`Add ${k.label} to the bar`} icon={<Plus size={18} />} onClick={() => setTermPrefs((p) => ({ keys: addKey(p.keys, customKeyId(k.id)) }))} />
                  )}
                  <IconButton
                    label={`Edit ${k.label}`}
                    icon={<Pencil size={17} />}
                    onClick={() => {
                      setEditing(k.id);
                      setLabel(k.label);
                      setBytes(encodeKeyBytes(k.data));
                      setError(undefined);
                    }}
                  />
                  <IconButton label={`Delete ${k.label}`} icon={<Trash2 size={17} />} onClick={() => {
                      // Keeps the typed text, which Save then adds as a new key.
                      if (editing === k.id) setEditing(undefined);
                      setTermPrefs((p) => ({ customKeys: p.customKeys.filter((x) => x.id !== k.id) }));
                    }}
                  />
                </div>
              );
            })}
          </Card>
        )}
        {(editing || prefs.customKeys.length < MAX_CUSTOM_KEYS) && (
          <Card pad="sm" className="space-y-3">
            <div className="text-15 font-medium">{editing ? "Edit custom key" : "New custom key"}</div>
            <TextField label="Label" value={label} onChange={setLabel} maxLength={MAX_KEY_LABEL} autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="sudo" />
            <TextField
              label="Sends"
              value={bytes}
              onChange={setBytes}
              mono
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="sudo "
              error={error}
              hint={<>Text as typed. Escapes: \e Esc, \r Enter, \t Tab, \x1b hex, ^C Ctrl+C.</>}
            />
            <div className="flex gap-2">
              {editing && (
                <Button
                  full
                  onClick={() => {
                    setEditing(undefined);
                    setLabel("");
                    setBytes("");
                    setError(undefined);
                  }}
                >
                  Cancel
                </Button>
              )}
              <Button variant="primary" full onClick={saveCustom} disabled={!label.trim() || !bytes}>
                {editing ? "Save key" : "Add key"}
              </Button>
            </div>
          </Card>
        )}
      </Group>
      <div className="px-gutter pt-3">
        <Button variant="ghost" full icon={<RotateCcw size={16} aria-hidden />} onClick={() => resetTermPrefs("keys")}>
          Restore the default key bar
        </Button>
      </div>
    </>
  );
}

function SnippetsTab({ prefs }: { prefs: TermPrefs }) {
  const [form, setForm] = useState<Snippet | undefined>(undefined);
  const isNew = form ? !prefs.snippets.some((s) => s.id === form.id) : false;
  const save = () => {
    if (!form || !form.text.trim()) return;
    setTermPrefs((p) => ({
      snippets: isNew ? [...p.snippets, form] : p.snippets.map((s) => (s.id === form.id ? form : s)),
    }));
    setForm(undefined);
  };
  const full = prefs.snippets.length >= LIMITS.snippets;

  return (
    <>
      <div className="px-gutter pt-3">
        <p className="px-1 text-13 leading-snug text-fg-3">
          Saved commands, stored on this device only. Tapping one on the key bar types it into the terminal.
        </p>
      </div>
      {form ? (
        <Group title={isNew ? "New snippet" : "Edit snippet"}>
          <Card pad="sm" className="space-y-3">
            <TextField label="Name" value={form.name} onChange={(name) => setForm({ ...form, name })} maxLength={LIMITS.snippetName} placeholder="Disk usage" data-autofocus />
            <Textarea
              label="Command"
              value={form.text}
              onChange={(text) => setForm({ ...form, text })}
              rows={3}
              mono
              maxLength={LIMITS.snippetText}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="df -h"
            />
            <Switch label="Press Enter after" description="Off: the text is typed and waits for you" checked={form.enter} onChange={(enter) => setForm({ ...form, enter })} />
            <div className="flex gap-2">
              <Button full onClick={() => setForm(undefined)}>
                Cancel
              </Button>
              <Button variant="primary" full disabled={!form.text.trim()} onClick={save}>
                Save snippet
              </Button>
            </div>
          </Card>
        </Group>
      ) : (
        <div className="px-gutter pt-3">
          <Button variant="primary" full icon={<Plus size={18} aria-hidden />} disabled={full} onClick={() => setForm({ id: newId(), name: "", text: "", enter: true })}>
            New snippet
          </Button>
        </div>
      )}
      <Group title={`Saved (${prefs.snippets.length})`}>
        {prefs.snippets.length === 0 ? (
          <Card>
            <EmptyState icon={<SquareTerminal size={22} />} title="No snippets yet" description="Save commands you type often, like df -h or journalctl -f." />
          </Card>
        ) : (
          <Card pad="none">
            {prefs.snippets.map((s, i) => (
              <div key={s.id} className="flex min-h-14 items-center gap-1 py-1.5 pl-3 pr-1">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-15 font-medium">{s.name}</div>
                  <div tabIndex={-1} className="select-text truncate font-mono text-12 text-fg-2">
                    {s.text}
                    {s.enter ? " ⏎" : ""}
                  </div>
                </div>
                <IconButton label={`Move ${s.name} up`} icon={<ArrowUp size={18} />} disabled={i === 0} onClick={() => setTermPrefs((p) => ({ snippets: moveKeyList(p.snippets, i, -1) }))} />
                <IconButton label={`Edit ${s.name}`} icon={<Pencil size={17} />} onClick={() => setForm({ ...s })} />
                <IconButton label={`Delete ${s.name}`} icon={<Trash2 size={17} />} onClick={() => setTermPrefs((p) => ({ snippets: p.snippets.filter((x) => x.id !== s.id) }))} />
              </div>
            ))}
          </Card>
        )}
      </Group>
    </>
  );
}

function moveKeyList<T>(list: readonly T[], index: number, delta: number): T[] {
  const out = [...list];
  const to = index + delta;
  if (to < 0 || to >= out.length) return out;
  [out[index], out[to]] = [out[to]!, out[index]!];
  return out;
}

// --- sheets -------------------------------------------------------------------------------

export interface TerminalSettingsSheetProps {
  open: boolean;
  onClose: () => void;
  tab?: TermSettingsTab;
}

/** All terminal preferences. Every change is saved and applied to open terminals at once. */
export function TerminalSettingsSheet({ open, onClose, tab: initial = "look" }: TerminalSettingsSheetProps) {
  const prefs = useTermPrefs();
  const [tab, setTab] = useState<TermSettingsTab>(initial);
  useEffect(() => {
    if (open) setTab(initial);
  }, [open, initial]);
  return (
    <BottomSheet pad="none" open={open} onClose={onClose} title="Terminal settings" subtitle="Saved on this device and applied right away">
      <div className="sticky top-0 z-10 border-b border-line bg-surface">
        <Tabs label="Terminal settings sections" items={TABS} value={tab} onChange={setTab} />
      </div>
      <div className="pb-4" data-testid={`term-settings-${tab}`}>
        {tab === "look" && <LookTab prefs={prefs} />}
        {tab === "behaviour" && <BehaviourTab prefs={prefs} />}
        {tab === "keys" && <KeysTab prefs={prefs} />}
        {tab === "snippets" && <SnippetsTab prefs={prefs} />}
      </div>
    </BottomSheet>
  );
}

/** Snippet picker opened from the key bar. */
export function SnippetPicker({ open, onClose, onSend, onManage }: { open: boolean; onClose: () => void; onSend: (s: Snippet) => void; onManage: () => void }) {
  const { snippets } = useTermPrefs();
  return (
    <BottomSheet pad="none" open={open} onClose={onClose} title="Snippets" subtitle="Tap one to type it into the terminal">
      {snippets.length === 0 ? (
        <EmptyState
          icon={<SquareTerminal size={22} />}
          title="No snippets yet"
          description="Save commands you type often and send them with one tap."
          action={
            <Button variant="primary" icon={<Plus size={18} aria-hidden />} onClick={onManage}>
              New snippet
            </Button>
          }
        />
      ) : (
        <>
          {snippets.map((s) => (
            <button key={s.id} type="button" onClick={() => onSend(s)} className="pressable flex min-h-14 w-full items-center gap-3 px-gutter py-2 text-left" data-testid="snippet">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-control bg-surface-2">
                <SquareTerminal size={18} aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-15 font-medium">{s.name}</span>
                <span className="block truncate font-mono text-12 text-fg-2">
                  {s.text}
                  {s.enter ? " ⏎" : ""}
                </span>
              </span>
            </button>
          ))}
          <div className="px-gutter pt-2">
            <Button full icon={<Pencil size={16} aria-hidden />} onClick={onManage}>
              Manage snippets
            </Button>
          </div>
        </>
      )}
    </BottomSheet>
  );
}
