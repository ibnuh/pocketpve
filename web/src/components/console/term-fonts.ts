import firaCode400 from "../../assets/fonts/fira-code/fira-code-400.woff2?url";
import firaCode700 from "../../assets/fonts/fira-code/fira-code-700.woff2?url";
import jetbrains400 from "../../assets/fonts/jetbrains-mono/jetbrains-mono-400.woff2?url";
import jetbrains700 from "../../assets/fonts/jetbrains-mono/jetbrains-mono-700.woff2?url";

/** Terminal fonts. The bundled ones are Latin subsets (woff2, regular + bold, SIL OFL 1.1,
 *  see web/src/assets/fonts/NOTICE.md), served by the app as hashed assets and fetched only
 *  when chosen. Anything outside the subset (box drawing, CJK, emoji) falls back to the
 *  system monospace stack, and xterm draws box and block characters itself. */

export const SYSTEM_MONO =
  'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace';

export type FontId = "system" | "jetbrains" | "fira";

export interface FontInfo {
  id: FontId;
  name: string;
  /** Family registered with FontFace; prefixed so a locally installed copy never clashes. */
  family?: string;
  files?: { 400: string; 700: string };
}

export const FONTS: readonly FontInfo[] = [
  { id: "system", name: "System monospace" },
  { id: "jetbrains", name: "JetBrains Mono", family: "PP JetBrains Mono", files: { 400: jetbrains400, 700: jetbrains700 } },
  { id: "fira", name: "Fira Code", family: "PP Fira Code", files: { 400: firaCode400, 700: firaCode700 } },
];

export const FONT_IDS: readonly FontId[] = FONTS.map((f) => f.id);

/** CSS font-family list for a font id (always ends in the system stack). */
export function fontStack(id: FontId): string {
  const f = FONTS.find((x) => x.id === id);
  return f?.family ? `"${f.family}", ${SYSTEM_MONO}` : SYSTEM_MONO;
}

const loading = new Map<FontId, Promise<boolean>>();
const loaded = new Set<FontId>(["system"]);

export const isFontLoaded = (id: FontId): boolean => loaded.has(id);

/** Loads a bundled font (both weights) once. Resolves false when it cannot be loaded; the
 *  caller then keeps (or falls back to) the system font. */
export function loadFont(id: FontId): Promise<boolean> {
  const f = FONTS.find((x) => x.id === id);
  if (!f?.family || !f.files) return Promise.resolve(true);
  const hit = loading.get(id);
  if (hit) return hit;
  const p = (async () => {
    try {
      if (typeof FontFace === "undefined" || !document.fonts) return false;
      const faces = ([400, 700] as const).map(
        (w) => new FontFace(f.family!, `url(${f.files![w]}) format("woff2")`, { weight: String(w), style: "normal", display: "block" }),
      );
      await Promise.all(faces.map((face) => face.load()));
      for (const face of faces) document.fonts.add(face);
      loaded.add(id);
      return true;
    } catch {
      loading.delete(id); // allow a retry later (offline, for example)
      return false;
    }
  })();
  loading.set(id, p);
  return p;
}
