import type { Terminal } from "@xterm/xterm";

/** WebGL drawn by the CPU, by the names such drivers go by. */
const EMULATED = /swiftshader|llvmpipe|softpipe|software|basic render/i;

/** Is WebGL 2 here, and is it a real GPU? A browser that emulates it on the CPU is better off
 *  with xterm's DOM renderer. */
let fast: boolean | undefined;
function hasGpu(): boolean {
  if (fast !== undefined) return fast;
  try {
    const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
    // Chromium hands out its emulation even when asked not to, but it does say so.
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    fast = !!gl && !EMULATED.test(String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)));
    gl?.getExtension("WEBGL_lose_context")?.loseContext(); // a page may only have a few
  } catch {
    fast = false;
  }
  return fast;
}

type GpuModule = typeof import("@xterm/addon-webgl");

/** Fetches the code early, next to xterm's own. */
export const loadGpu = (): Promise<GpuModule | undefined> =>
  hasGpu() ? import("@xterm/addon-webgl").catch(() => undefined) : Promise.resolve(undefined);

/** How often a lost context is asked for again before the DOM renderer stays. */
const MAX_LOSSES = 3;

/** Draws an open terminal with the GPU. xterm's DOM renderer builds a <span> per run of colour
 *  and lays all of them out again for every frame, which a phone cannot do more than a few times
 *  a second for a screen like htop's. Without a GPU, or when it fails, the DOM renderer stays.
 *  Phones take the context away from a page in the background: it is asked for again when the
 *  page is back. With `mod` at hand the first attempt is made before this returns. `onSwitch`
 *  runs when the renderer changed later on: the two round the cell size differently.
 *  Returns the function that goes back to the DOM renderer. */
export function drawWithGpu(term: Terminal, mod: GpuModule | undefined, onSwitch: () => void): () => void {
  let off = false;
  let losses = 0;
  let addon: { dispose(): void } | undefined;

  // Device emulation (DevTools, Playwright) changes devicePixelRatio but goes on counting device
  // pixels as before. xterm uses both, and would draw at the wrong scale: not there, then.
  const emulated = new ResizeObserver(([entry]) => {
    emulated.disconnect();
    const pixels = entry?.devicePixelContentBoxSize?.[0]?.inlineSize;
    if (!entry || !pixels || Math.abs(pixels / entry.contentRect.width / window.devicePixelRatio - 1) < 0.1) return;
    losses = MAX_LOSSES;
    addon?.dispose();
    addon = undefined;
    onSwitch();
  });

  const attach = ({ WebglAddon }: GpuModule) => {
    let webgl: InstanceType<typeof WebglAddon> | undefined;
    try {
      const made = (webgl = new WebglAddon());
      made.onContextLoss(() => {
        addon = undefined;
        losses++;
        made.dispose(); // xterm goes back to the DOM renderer by itself
        onSwitch();
        again();
      });
      term.loadAddon(made);
      addon = made;
      emulated.observe(term.element!, { box: "device-pixel-content-box" });
    } catch {
      // No context after all, or a browser that cannot count device pixels (fine without).
      if (addon) return;
      losses = MAX_LOSSES;
      webgl?.dispose();
    }
  };
  const load = async () => {
    const loaded = await loadGpu();
    if (off || addon || !loaded) return;
    attach(loaded);
    onSwitch();
  };
  const again = () => {
    if (document.visibilityState === "visible" && !addon && losses > 0 && losses < MAX_LOSSES) void load();
  };
  document.addEventListener("visibilitychange", again);
  if (mod) attach(mod);
  else void load();

  return () => {
    off = true;
    emulated.disconnect();
    document.removeEventListener("visibilitychange", again);
    addon?.dispose();
    addon = undefined;
  };
}
