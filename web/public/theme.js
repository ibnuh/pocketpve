// Runs before first paint (classic blocking script, CSP friendly: no inline code).
// Applies the saved appearance: mode, colour palette, accent and text size.
// Keep in sync with web/src/lib/theme.ts and palettes.ts (theme.test.ts compares them).
(function () {
  // Palette id -> [dark bg, light bg]; 0 = the palette has no such mode.
  var P = {
    default: ["#0b0d10", "#f1f3f5"],
    midnight: ["#000000", 0],
    paper: [0, "#f3eee3"],
    contrast: ["#000000", "#ffffff"],
    arctic: ["#242933", "#e5e9f0"],
    solar: ["#002b36", "#eee8d5"],
    retro: ["#1d2021", "#f2e5bc"],
    pastel: ["#181825", "#e6e9ef"],
    forest: ["#0c1410", "#ecf1ea"],
  };
  var ACCENTS = ["blue", "teal", "green", "amber", "orange", "red", "pink", "violet"];
  function get(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }
  var mode = get("pp-theme");
  var palette = get("pp-palette");
  var accent = get("pp-accent");
  var text = get("pp-text");
  if (mode !== "dark" && mode !== "light") mode = "system";
  if (!palette || !Object.prototype.hasOwnProperty.call(P, palette)) palette = "default";
  if (ACCENTS.indexOf(accent) < 0) accent = "";
  if (text !== "xs" && text !== "small" && text !== "large") text = "default";

  var prefersLight = false;
  try {
    prefersLight = !!(window.matchMedia && matchMedia("(prefers-color-scheme: light)").matches);
  } catch (e) {}
  var light = mode === "light" || (mode === "system" && prefersLight);
  var bgs = P[palette];
  if (!bgs[light ? 1 : 0]) light = !light; // single-mode palette

  var root = document.documentElement;
  root.setAttribute("data-theme", light ? "light" : "dark");
  root.setAttribute("data-palette", palette);
  root.setAttribute("data-text", text);
  if (accent) root.setAttribute("data-accent", accent);
  else root.removeAttribute("data-accent");
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", bgs[light ? 1 : 0]);
})();
