// Render-count instrumentation shared by the React shims (see vite-perf.config.ts).
//
// Only loaded in the perf build (`node web/scripts/perf.mjs`): every function component
// that goes through React.createElement / jsx() / memo / forwardRef is wrapped once, and
// the wrapper counts renders and self-time under the component's function name. Names
// survive because the perf build does not minify.
//
// The page exposes them as `window.__PP_PERF__`:
//   events          [{ name, dur, t }]                ring, one entry per render (capped)
//   dropped         renders past the cap
//
// `events` is what the harness uses to attribute renders to a poll or a keystroke window.

const CAP = 200_000;

const perf = (globalThis.__PP_PERF__ ??= { events: [], dropped: 0 });

let anonSeq = 0;

/** One wrapped component: counted by name, cached on the original function.
 *  Class components (React.Component subclasses, e.g. react-router internals) render
 *  through `new` and cannot be `.apply`ed: they are passed through uncounted.
 *  Unnamed functions get a stable "Anonymous#n" label. */
export function wrapType(type) {
  if (typeof type !== "function" || type.__ppIsWrapper) return type;
  if (type.prototype && type.prototype.isReactComponent) return type;
  let w = type.__ppWrap;
  if (w) return w;
  const name = type.displayName || type.name || `Anonymous#${++anonSeq}`;
  w = function ppCounted(props) {
    const t0 = performance.now();
    try {
      return type.apply(this, arguments);
    } finally {
      const dur = performance.now() - t0;
      if (perf.events.length < CAP) perf.events.push({ name, dur, t: t0 });
      else if (perf.dropped < Number.MAX_SAFE_INTEGER) perf.dropped++;
    }
  };
  try {
    Object.defineProperty(type, "__ppWrap", { value: w, configurable: true });
  } catch {
    // frozen/sealed: wrap without caching (slower, still correct counts)
  }
  Object.defineProperty(w, "__ppIsWrapper", { value: true });
  return w;
}
