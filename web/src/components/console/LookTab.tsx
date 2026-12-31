import { Minus, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { cx } from "../../lib/cx.ts";
import { Button, Segmented, Select, Switch } from "../ui/index.ts";
import { Group, ResetButton } from "./settings-parts.tsx";
import { FONTS, fontStack, loadFont } from "./term-fonts.ts";
import type { FontId } from "./term-fonts.ts";
import { LIMITS, setTermPrefs } from "./term-prefs.ts";
import type { CursorStyle, TermPrefs } from "./term-prefs.ts";
import { SCHEMES } from "./term-schemes.ts";
import type { SchemeId, TermColors } from "./term-schemes.ts";
import { useSchemeColors } from "./useSchemeColors.ts";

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

/** Colours, text and cursor. */
export function LookTab({ prefs }: { prefs: TermPrefs }) {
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
      <ResetButton part="look" label="Reset look to defaults" />
    </>
  );
}
