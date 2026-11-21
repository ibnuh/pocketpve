/** Terminal colour schemes. Pure data plus a few colour helpers (unit tested).
 *
 *  The names are our own. Several palettes are based on open colour palettes (Solarized,
 *  Dracula, Nord, Gruvbox, One Dark, Tomorrow, Monokai); "harbor" is
 *  PocketPVE's original dark terminal palette. "app" follows the app theme at runtime. */

export interface TermColors {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export type SchemeId =
  | "app"
  | "harbor"
  | "lagoon"
  | "parchment"
  | "nightshade"
  | "glacier"
  | "ember"
  | "slate"
  | "dusk"
  | "daylight"
  | "neon"
  | "phosphor";

type Ansi = Omit<TermColors, "background" | "foreground" | "cursor" | "cursorAccent" | "selectionBackground">;

function scheme(bg: string, fg: string, selection: string, ansi: Ansi, cursor = fg): TermColors {
  return { background: bg, foreground: fg, cursor, cursorAccent: bg, selectionBackground: selection, ...ansi };
}

/** ANSI colours tuned for a dark background (PocketPVE's original terminal palette). */
export const DARK_ANSI: Ansi = {
  black: "#1c2027",
  red: "#f46a69",
  green: "#3ecf6e",
  yellow: "#f5b83d",
  blue: "#6aa5ff",
  magenta: "#b79cff",
  cyan: "#4fd1c5",
  white: "#c9ced6",
  brightBlack: "#808793",
  brightRed: "#ff8f8e",
  brightGreen: "#6ee79a",
  brightYellow: "#ffd16b",
  brightBlue: "#93bfff",
  brightMagenta: "#cdb9ff",
  brightCyan: "#7fe3d9",
  brightWhite: "#ffffff",
};

/** ANSI colours that stay readable on a light background ("white" is a mid grey). */
export const LIGHT_ANSI: Ansi = {
  black: "#12161c",
  red: "#c42b2b",
  green: "#11803a",
  yellow: "#8a5a00",
  blue: "#1d5bd0",
  magenta: "#8a3fb8",
  cyan: "#0d7377",
  white: "#6b7480",
  brightBlack: "#4a5361",
  brightRed: "#d9423f",
  brightGreen: "#1d9a4b",
  brightYellow: "#a86f00",
  brightBlue: "#2f6fe4",
  brightMagenta: "#a050d0",
  brightCyan: "#11878c",
  brightWhite: "#2a313b",
};

export const HARBOR: TermColors = scheme("#0b0d10", "#e9ebee", "rgba(106, 165, 255, 0.35)", DARK_ANSI);

export interface SchemeInfo {
  id: SchemeId;
  name: string;
  /** undefined for "app": resolved at runtime from the app's CSS variables. */
  colors?: TermColors;
}

export const SCHEMES: readonly SchemeInfo[] = [
  { id: "app", name: "Match app theme" },
  { id: "harbor", name: "Harbor", colors: HARBOR },
  {
    id: "lagoon",
    name: "Lagoon",
    colors: scheme("#002b36", "#93a1a1", "rgba(147, 161, 161, 0.25)", {
      black: "#073642",
      red: "#dc322f",
      green: "#859900",
      yellow: "#b58900",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#2aa198",
      white: "#eee8d5",
      brightBlack: "#586e75",
      brightRed: "#cb4b16",
      brightGreen: "#9cb200",
      brightYellow: "#d3a000",
      brightBlue: "#4aa3e6",
      brightMagenta: "#6c71c4",
      brightCyan: "#3fc1b6",
      brightWhite: "#fdf6e3",
    }),
  },
  {
    id: "parchment",
    name: "Parchment",
    colors: scheme("#fdf6e3", "#586e75", "rgba(88, 110, 117, 0.2)", {
      black: "#073642",
      red: "#dc322f",
      green: "#718200",
      yellow: "#9a7400",
      blue: "#268bd2",
      magenta: "#d33682",
      cyan: "#1f8a82",
      white: "#93a1a1",
      brightBlack: "#657b83",
      brightRed: "#cb4b16",
      brightGreen: "#5f6d00",
      brightYellow: "#856400",
      brightBlue: "#1d6fa8",
      brightMagenta: "#6c71c4",
      brightCyan: "#18736c",
      brightWhite: "#002b36",
    }),
  },
  {
    id: "nightshade",
    name: "Nightshade",
    colors: scheme("#282a36", "#f8f8f2", "rgba(68, 71, 90, 0.9)", {
      black: "#21222c",
      red: "#ff5555",
      green: "#50fa7b",
      yellow: "#f1fa8c",
      blue: "#bd93f9",
      magenta: "#ff79c6",
      cyan: "#8be9fd",
      white: "#f8f8f2",
      brightBlack: "#6272a4",
      brightRed: "#ff6e6e",
      brightGreen: "#69ff94",
      brightYellow: "#ffffa5",
      brightBlue: "#d6acff",
      brightMagenta: "#ff92df",
      brightCyan: "#a4ffff",
      brightWhite: "#ffffff",
    }),
  },
  {
    id: "glacier",
    name: "Glacier",
    colors: scheme("#2e3440", "#d8dee9", "rgba(67, 76, 94, 0.9)", {
      black: "#3b4252",
      red: "#bf616a",
      green: "#a3be8c",
      yellow: "#ebcb8b",
      blue: "#81a1c1",
      magenta: "#b48ead",
      cyan: "#88c0d0",
      white: "#e5e9f0",
      brightBlack: "#616e88",
      brightRed: "#d08770",
      brightGreen: "#b5d19c",
      brightYellow: "#f0d9a6",
      brightBlue: "#8fbcbb",
      brightMagenta: "#c6a3c0",
      brightCyan: "#9fd4e0",
      brightWhite: "#eceff4",
    }),
  },
  {
    id: "ember",
    name: "Ember",
    colors: scheme("#282828", "#ebdbb2", "rgba(124, 111, 100, 0.45)", {
      black: "#3c3836",
      red: "#cc241d",
      green: "#98971a",
      yellow: "#d79921",
      blue: "#458588",
      magenta: "#b16286",
      cyan: "#689d6a",
      white: "#a89984",
      brightBlack: "#928374",
      brightRed: "#fb4934",
      brightGreen: "#b8bb26",
      brightYellow: "#fabd2f",
      brightBlue: "#83a598",
      brightMagenta: "#d3869b",
      brightCyan: "#8ec07c",
      brightWhite: "#ebdbb2",
    }),
  },
  {
    id: "slate",
    name: "Slate",
    colors: scheme(
      "#282c34",
      "#abb2bf",
      "rgba(62, 68, 81, 0.9)",
      {
        black: "#3f4451",
        red: "#e06c75",
        green: "#98c379",
        yellow: "#e5c07b",
        blue: "#61afef",
        magenta: "#c678dd",
        cyan: "#56b6c2",
        white: "#abb2bf",
        brightBlack: "#5c6370",
        brightRed: "#f07f88",
        brightGreen: "#a9d48a",
        brightYellow: "#f0cf8f",
        brightBlue: "#79bff7",
        brightMagenta: "#d48ce9",
        brightCyan: "#6cc8d3",
        brightWhite: "#e6e6e6",
      },
      "#528bff",
    ),
  },
  {
    id: "dusk",
    name: "Dusk",
    colors: scheme("#1d1f21", "#c5c8c6", "rgba(55, 59, 65, 0.95)", {
      black: "#282a2e",
      red: "#cc6666",
      green: "#b5bd68",
      yellow: "#f0c674",
      blue: "#81a2be",
      magenta: "#b294bb",
      cyan: "#8abeb7",
      white: "#c5c8c6",
      brightBlack: "#969896",
      brightRed: "#de935f",
      brightGreen: "#c8d07c",
      brightYellow: "#f5d491",
      brightBlue: "#9ab7d1",
      brightMagenta: "#c6acce",
      brightCyan: "#a3d0ca",
      brightWhite: "#ffffff",
    }),
  },
  {
    id: "daylight",
    name: "Daylight",
    colors: scheme("#ffffff", "#4d4d4c", "rgba(214, 214, 214, 0.9)", {
      black: "#1d1f21",
      red: "#c82829",
      green: "#718c00",
      yellow: "#a07b00",
      blue: "#4271ae",
      magenta: "#8959a8",
      cyan: "#3e999f",
      white: "#8e908c",
      brightBlack: "#666666",
      brightRed: "#f5871f",
      brightGreen: "#5b7100",
      brightYellow: "#876800",
      brightBlue: "#355b8c",
      brightMagenta: "#704888",
      brightCyan: "#327b80",
      brightWhite: "#1d1f21",
    }),
  },
  {
    id: "neon",
    name: "Neon Grove",
    colors: scheme("#272822", "#f8f8f2", "rgba(73, 72, 62, 0.95)", {
      black: "#3e3d32",
      red: "#f92672",
      green: "#a6e22e",
      yellow: "#e6db74",
      blue: "#66d9ef",
      magenta: "#ae81ff",
      cyan: "#a1efe4",
      white: "#f8f8f2",
      brightBlack: "#75715e",
      brightRed: "#ff5c94",
      brightGreen: "#bef05a",
      brightYellow: "#f4bf75",
      brightBlue: "#8ce4f5",
      brightMagenta: "#c4a3ff",
      brightCyan: "#c1f7f0",
      brightWhite: "#ffffff",
    }),
  },
  {
    id: "phosphor",
    name: "Phosphor",
    colors: scheme(
      "#040a05",
      "#4ef07a",
      "rgba(78, 240, 122, 0.3)",
      {
        black: "#0f1f12",
        red: "#ff6b5e",
        green: "#4ef07a",
        yellow: "#d8f06a",
        blue: "#5ec8ff",
        magenta: "#d98cff",
        cyan: "#5ff0d8",
        white: "#b9f5c8",
        brightBlack: "#3a7a4a",
        brightRed: "#ff8f85",
        brightGreen: "#8bffab",
        brightYellow: "#ecff9a",
        brightBlue: "#8fd9ff",
        brightMagenta: "#e8b0ff",
        brightCyan: "#9bfff0",
        brightWhite: "#e9fff0",
      },
      "#8bffab",
    ),
  },
];

export const SCHEME_IDS: readonly SchemeId[] = SCHEMES.map((s) => s.id);

/** "#rgb", "#rrggbb", "rgb()/rgba()" -> [r, g, b] in 0..255, or undefined. */
export function parseColor(input: string): [number, number, number] | undefined {
  const s = input.trim().toLowerCase();
  let m = /^#([0-9a-f]{3})$/.exec(s);
  if (m) return [...m[1]!].map((c) => parseInt(c + c, 16)) as [number, number, number];
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(s);
  if (m) return [0, 2, 4].map((i) => parseInt(m![1]!.slice(i, i + 2), 16)) as [number, number, number];
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(s);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])].map((n) => Math.max(0, Math.min(255, Math.round(n)))) as [number, number, number];
  return undefined;
}

/** WCAG relative luminance (0 black .. 1 white). */
export function luminance(color: string): number | undefined {
  const rgb = parseColor(color);
  if (!rgb) return undefined;
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two colours (1..21). */
export function contrast(a: string, b: string): number {
  const la = luminance(a) ?? 0;
  const lb = luminance(b) ?? 0;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export const isLight = (color: string): boolean => (luminance(color) ?? 0) > 0.4;

/** Scheme from the app's own colours: background/foreground/accent come from the theme,
 *  the ANSI set is the dark or light one depending on how bright the background is. */
export function appScheme(app: { bg?: string | undefined; fg?: string | undefined; accent?: string | undefined }): TermColors {
  const bg = app.bg && parseColor(app.bg) ? app.bg : HARBOR.background;
  const light = isLight(bg);
  const fg = app.fg && parseColor(app.fg) ? app.fg : light ? "#12161c" : HARBOR.foreground;
  const accent = app.accent && parseColor(app.accent);
  const selection = accent ? `rgba(${accent[0]}, ${accent[1]}, ${accent[2]}, ${light ? 0.25 : 0.35})` : HARBOR.selectionBackground;
  return scheme(bg, fg, selection, light ? LIGHT_ANSI : DARK_ANSI);
}

/** Colours of a stored scheme id; `app` needs the app's colours (see readAppColors). */
export function schemeColors(id: SchemeId, app: Parameters<typeof appScheme>[0] = {}): TermColors {
  if (id === "app") return appScheme(app);
  return SCHEMES.find((s) => s.id === id)?.colors ?? HARBOR;
}

/** The app theme's colours as rgb(), whatever CSS colour syntax the theme uses (hex, hsl,
 *  oklch...): the computed value is painted on a 1x1 canvas and read back. Browser only. */
export function readAppColors(): { bg?: string; fg?: string; accent?: string } {
  const out: { bg?: string; fg?: string; accent?: string } = {};
  try {
    const css = getComputedStyle(document.documentElement);
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    for (const [key, v] of [
      ["bg", "--bg"],
      ["fg", "--fg"],
      ["accent", "--accent"],
    ] as const) {
      const raw = css.getPropertyValue(v).trim();
      if (!raw) continue;
      if (parseColor(raw)) {
        out[key] = raw;
        continue;
      }
      if (!ctx) continue;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "#000";
      ctx.fillStyle = raw;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
      out[key] = `rgb(${r}, ${g}, ${b})`;
    }
  } catch {
    // no DOM / canvas
  }
  return out;
}
