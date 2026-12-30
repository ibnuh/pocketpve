/** Settings > Appearance: mode, colour theme (palette), accent override and text size.
 *  Everything is per device (lib/theme.ts); web/public/theme.js re-applies it before paint. */
import { Check, ChevronDown, Monitor, Moon, Sun } from "lucide-react";
import { useState } from "react";
import { cx } from "../../lib/cx.ts";
import { ACCENTS, PALETTES, paletteById, paletteMode, paletteModes } from "../../lib/palettes.ts";
import type { Palette } from "../../lib/palettes.ts";
import { setAccent, setPalette, setTextSize, setTheme, useAppearance, useResolvedTheme } from "../../lib/theme.ts";
import type { TextSize, ThemeChoice } from "../../lib/theme.ts";
import { Button, Card, Section, Segmented, StatusDot } from "../ui/index.ts";

const MODES: { value: ThemeChoice; label: React.ReactNode }[] = [
  { value: "system", label: <span className="inline-flex items-center gap-1.5"><Monitor size={15} aria-hidden /> System</span> },
  { value: "dark", label: <span className="inline-flex items-center gap-1.5"><Moon size={15} aria-hidden /> Dark</span> },
  { value: "light", label: <span className="inline-flex items-center gap-1.5"><Sun size={15} aria-hidden /> Light</span> },
];

const TEXT_SIZES: { value: TextSize; label: string }[] = [
  { value: "xs", label: "XS" },
  { value: "small", label: "Small" },
  { value: "default", label: "Default" },
  { value: "large", label: "Large" },
];

const Label = ({ children, id }: { children: React.ReactNode; id?: string }) => (
  <h3 id={id} className="mb-2 text-13 font-medium text-fg-2">
    {children}
  </h3>
);

/** Themes a narrow screen shows before "All themes": the first four, with the current one
 *  taking the last place when it is further down, so picking one of them moves nothing. */
function shortList(current: string): Set<string> {
  const ids = PALETTES.slice(0, 4).map((p) => p.id);
  if (!ids.includes(current)) ids[3] = current;
  return new Set(ids);
}

const onlyMode = (p: Palette): string | null => {
  const m = paletteModes(p);
  return m.length === 1 ? (m[0] === "dark" ? "Dark only" : "Light only") : null;
};

/** One palette: a miniature of the app (page, card, accent button, status dot) rendered with
 *  that palette's own tokens via data-palette/data-theme, then its name. */
function PaletteCard({ p, mode, selected, extra }: { p: Palette; mode: "dark" | "light"; selected: boolean; extra: boolean }) {
  const only = onlyMode(p);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={() => setPalette(p.id)}
      className={cx(
        "pressable relative flex min-h-touch flex-col gap-2 rounded-card border p-2 text-left",
        selected ? "border-accent ring-1 ring-accent" : "border-line",
        extra && "max-desk:hidden",
      )}
    >
      <span
        data-palette={p.id}
        data-theme={paletteMode(p, mode)}
        aria-hidden
        className="block w-full rounded-control border border-line bg-bg p-1.5"
      >
        <span className="flex items-center gap-1.5 rounded-[7px] border border-line bg-surface px-2 py-1.5">
          <StatusDot tone="ok" size={10} />
          <span className="h-1.5 flex-1 rounded-full bg-fg-3/60" />
          <span className="h-3.5 w-6 rounded-full bg-accent" />
        </span>
        <span className="mt-1.5 flex gap-1">
          <span className="h-1.5 w-1/3 rounded-full bg-[var(--chart-1)]" />
          <span className="h-1.5 w-1/4 rounded-full bg-[var(--chart-2)]" />
          <span className="h-1.5 w-1/6 rounded-full bg-err" />
        </span>
      </span>
      <span className="flex min-w-0 items-start gap-1 px-0.5">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-13 font-medium leading-tight">{p.name}</span>
          <span className="block text-11 leading-snug text-fg-2">{only ?? p.hint}</span>
        </span>
        {selected && <Check size={16} strokeWidth={2.5} className="mt-px shrink-0 text-accent" aria-hidden />}
      </span>
    </button>
  );
}

function AccentSwatch({ id, name, color, fg, selected }: { id: string; name: string; color: string; fg: string; selected: boolean }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={name}
      title={name}
      onClick={() => setAccent(id)}
      className={cx(
        "flex size-touch items-center justify-center rounded-full border-2 transition-transform active:scale-95",
        selected ? "border-fg" : "border-transparent",
      )}
    >
      <span className="flex size-8 items-center justify-center rounded-full" style={{ background: color, color: fg }}>
        {selected && <Check size={16} strokeWidth={3} aria-hidden />}
      </span>
    </button>
  );
}

export function AppearanceSettings() {
  const a = useAppearance();
  const resolved = useResolvedTheme();
  const palette = paletteById(a.palette);
  const only = palette ? onlyMode(palette) : null;
  // Previews follow the chosen mode (a single-mode palette shows its own mode).
  const wanted = a.mode === "system" ? resolved : a.mode;
  const [allThemes, setAllThemes] = useState(false);
  const short = shortList(palette?.id ?? PALETTES[0]!.id);

  return (
    <Section title="Appearance">
      {/* At desk the two small choices share a line, the themes and accents below. */}
      <Card className="space-y-5 desk:grid desk:grid-cols-2 desk:gap-5 desk:space-y-0">
        <div>
          <Label>Mode</Label>
          <Segmented label="Mode" items={MODES} value={a.mode} onChange={setTheme} className="flex w-full" />
          {only && palette && (
            <p className="mt-2 text-13 leading-snug text-fg-2">
              {palette.name} is {only.toLowerCase()}, so it ignores this setting.
            </p>
          )}
        </div>

        <div className="desk:order-1 desk:col-span-2">
          <Label id="pp-theme-label">Theme</Label>
          <div
            role="radiogroup"
            aria-labelledby="pp-theme-label"
            className={cx("grid grid-cols-2 gap-2", allThemes ? "min-[520px]:grid-cols-3" : "min-[520px]:grid-cols-4 desk:grid-cols-[repeat(auto-fill,minmax(10.5rem,1fr))]")}
          >
            {PALETTES.map((p) => (
              <PaletteCard key={p.id} p={p} mode={wanted} selected={p.id === a.palette} extra={!allThemes && !short.has(p.id)} />
            ))}
          </div>
          <Button
            variant="ghost"
            full
            className="mt-1 desk:hidden"
            aria-expanded={allThemes}
            icon={<ChevronDown size={18} className={cx(allThemes && "rotate-180")} aria-hidden />}
            onClick={() => setAllThemes((v) => !v)}
          >
            {allThemes ? "Fewer themes" : "All themes"}
          </Button>
        </div>

        <div className="desk:order-2 desk:col-span-2">
          <Label id="pp-accent-label">Accent</Label>
          <div role="radiogroup" aria-labelledby="pp-accent-label" className="-mx-1 flex flex-wrap items-center gap-x-0.5 gap-y-1">
            <button
              type="button"
              role="radio"
              aria-checked={a.accent === ""}
              onClick={() => setAccent("")}
              className={cx(
                "mx-1 flex h-touch items-center gap-1.5 rounded-full border px-3 text-13 font-medium",
                a.accent === "" ? "border-accent bg-accent-soft text-accent" : "border-line text-fg-2",
              )}
            >
              {a.accent === "" && <Check size={15} strokeWidth={2.5} aria-hidden />}
              Theme default
            </button>
            {ACCENTS.map((x) => (
              <AccentSwatch key={x.id} id={x.id} name={x.name} color={x[resolved].accent} fg={x[resolved]["accent-fg"]} selected={a.accent === x.id} />
            ))}
          </div>
        </div>

        <div>
          <Label>Text size</Label>
          <Segmented label="Text size" items={TEXT_SIZES} value={a.text} onChange={setTextSize} className="flex w-full" />
        </div>
      </Card>
    </Section>
  );
}
