// Render-count instrumentation shared by the React shims (see vite-perf.config.ts).
//
// Only loaded in the perf build (`node web/scripts/perf.mjs`): every function component
// that goes through React.createElement / jsx() / memo / forwardRef is wrapped once, and
// the wrapper counts renders and self-time under the component's function name. Names
// survive because the perf build does not minify.
//
// The page exposes the counters as `window.__PP_PERF__`:
//   counts          { componentName: renders }       cumulative
//   self            { componentName: totalMs }        cumulative, render body only
//   events          [{ n, name, dur, t }]            ring, one entry per render (capped)
//   mark(tag)       snapshot the counters, returns the snapshot id
//   delta(id)       { componentName: renders } since that snapshot
//
// `events` is what the harness uses to attribute renders to a poll or a keystroke window.

const CAP = 200_000;

const perf = (globalThis.__PP_PERF__ ??= {
  counts: Object.create(null),
  self: Object.create(null),
  events: [],
  dropped: 0,
  seq: 0,
  mark(tag = `m${(globalThis.__PP_PERF__?.seq ?? 0) + 1}`) {
    const p = globalThis.__PP_PERF__;
    p.seq++;
    p.marks ??= Object.create(null);
    p.marks[tag] = { counts: { ...p.counts }, at: performance.now(), t: Date.now() };
    return tag;
  },
  delta(tag) {
    const p = globalThis.__PP_PERF__;
    const m = p.marks?.[tag];
    if (!m) return { error: `no mark ${tag}` };
    const out = Object.create(null);
    for (const [name, n] of Object.entries(p.counts)) {
      const d = n - (m.counts[name] ?? 0);
      if (d > 0) out[name] = d;
    }
    return { at: m.t, renders: out, total: Object.values(out).reduce((a, b) => a + b, 0) };
  },
});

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
    if (globalThis.__PP_SAMPLE_STACK__ === name) {
      (globalThis.__PP_STACKS__ ??= []).push({ stack: String(new Error().stack).split("\n").slice(1, 8).join("\n"), props: Object.keys(props ?? {}) });
      globalThis.__PP_SAMPLE_STACK__ = null; // one sample is enough
    }
    const t0 = performance.now();
    try {
      return type.apply(this, arguments);
    } finally {
      const dur = performance.now() - t0;
      perf.counts[name] = (perf.counts[name] ?? 0) + 1;
      perf.self[name] = (perf.self[name] ?? 0) + dur;
      if (perf.events.length < CAP) perf.events.push({ n: perf.counts[name], name, dur, t: t0 });
      else if (perf.dropped < Number.MAX_SAFE_INTEGER) perf.dropped++;
    }
  };
  try {
    Object.defineProperty(type, "__ppWrap", { value: w, configurable: true });
  } catch {
    // frozen/sealed: wrap without caching (slower, still correct counts)
  }
  try {
    Object.defineProperty(w, "__ppIsWrapper", { value: true });
  } catch {}
  return w;
}

/** Wrap a memo comparator so "skipped because props were equal" is visible too. */
export function wrapComparator(cmp) {
  if (typeof cmp !== "function" || cmp.__ppIsWrapper) return cmp;
  const p = perf;
  const name = `memo:${cmp.name || "shallow"}`;
  const w = function ppComparator(a, b) {
    const out = cmp(a, b);
    p.counts[name] = (p.counts[name] ?? 0) + 1;
    if (out) p.skipped = (p.skipped ?? 0) + 1;
    return out;
  };
  try {
    Object.defineProperty(w, "__ppIsWrapper", { value: true });
  } catch {}
  return w;
}
