# Rendered-performance audit (main thread)

Audit of what PocketPVE costs the phone's main thread: long tasks, re-render counts,
layout/paint and interaction jank. Network and bytes were audited separately and are not
covered here. Everything below was measured with the harness in
[`web/scripts/perf.mjs`](../web/scripts/perf.mjs) on the current code (branch
`perf/render-audit`), against invented mock data only — no real host was involved.

## How to re-run

```sh
pnpm dev:web                      # not needed; the harness builds and serves itself
node web/scripts/perf.mjs         # builds dist-perf/ and runs all scenarios
node web/scripts/perf.mjs --only=home      # scenarios whose name contains "home"
node web/scripts/perf.mjs --no-build --only=typing   # reuse an existing dist-perf/
node web/scripts/perf.mjs --list           # scenario names
```

What each run does: build the frontend with the React instrumentation shims
(`web/scripts/perf/vite-perf.config.ts`, `perf/react-shim.mjs`, `perf/jsx-*-shim.mjs`), serve
`dist-perf/` from a throwaway local HTTP server (which also speaks the terminal websocket
for the console scenario), launch Playwright's Chromium with a Pixel 7 viewport
(412×915, DSF 2.625, touch), apply 4× CPU throttling via
`Emulation.setCPUThrottlingRate`, and intercept every `/api` request in the browser with
jittering mock data (`perf/fixtures-perf.mjs` on top of the screenshot fixtures — the mock
websocket failure of `shots.mjs --mock` never happens: the harness itself is the ws
server).

Per scenario it collects, over a measurement window:

- **Render counts**: the shims wrap every function component that reaches React
  (`createElement`, `jsx`, `memo`, `forwardRef`), so `window.__PP_PERF__` knows each
  component's render count, self-time and timestamps. This is the Preact
  `options.vnode`-style instrumentation, implemented for React; the app itself is
  unchanged (only the perf build routes `react` through the shims).
- long tasks (>50 ms, PerformanceObserver, with attribution) and long-animation-frame
  entries (LoAF) naming the scripts responsible;
- event-loop busy estimate (a zero-delay timer chain; gaps above the median floor count
  as other work — read it as an estimate, not a profiler);
- CLS/LCP/FCP;
- a CDP trace (`Tracing.start/end`, read back over `IO.read`) parsed into
  scripting / gc / style+layout / paint+composite totals with top offenders.

Set `window.__PP_SAMPLE_STACK__ = "ComponentName"` in the page to capture one render's
stack and props (useful to name the anonymous counters).

Numbers land in `perf-results/<scenario>.json` (plus a `results.json` summary) and are
printed per scenario. Scenarios: `startup`, `home-poll-30s`, `home-poll-100-guests`,
`home-all-hosts-30s`, `node-metrics-75s`, `fw-log-burst`, `console-flood`,
`scroll-guests-300`, `scroll-tasks-220`, `scroll-fw-600`, `guests-typing`,
`guest-sheet-toggle`, `route-transitions`.

### Measurement caveats

- The perf build is **unminified** (function names are the counter keys): `vendor` is
  1013 kB vs 356 kB in the release build, so absolute scripting times are roughly
  1.5–2× a release build. Render counts, layout/paint and CLS are unaffected.
- Idle-screen paint totals include a **headless-Chromium artifact**: whole-document
  ~1 ms repaints at ~10/s with nothing changing, reproduced with throttling on and off
  and with the probe off. Idle paint absolute values are not app cost; deltas between
  scenarios are.
- Single runs, quiet machine: expect ±20 % on the millisecond numbers, and stable
  render counts.
- CPU ×4 throttling is Playwright's default phone stand-in; a mid-range phone under
  load can be slower still.
- 4× CPU: "no long tasks" below means none survived a 4×-slowed main thread.

## Verdict

No scenario produced a long task >50 ms at 4× CPU except cold startup (one ~65 ms task
from vendor evaluation + first render). The earlier perf work does what it claims:
Home's sections, the guest rows, the firewall rows and the Node page's tab body all skip
re-renders they should skip (verified by counter data, not by reading the code). What
the audit found are re-render storms that memoization cannot see, one large layout-shift
problem in the firewall live tail, and steady background wakeups. Ranked:

| # | Scenario | Measured | Suspected cause | Where |
|---|----------|----------|-----------------|-------|
| 1 | `guests-typing` (6 chars, 300 guests) | **~269 renders/keystroke**, 199 ms scripting total; `GuestRow` renders **0**, row-comparator called 1300×, all skipped | Every keystroke updates `?q=` in the URL; the router's `LocationContext` change re-renders **every visible row's `Link`** (~223/keystroke) plus the whole shell (`AppShell`, `Outlet`, `RenderedRoute`, `Dock`, both mounted sheets) — the row memo can't help, the bailouts happen above and below it | `web/src/pages/GuestList.tsx:163` (`setParam` on every keystroke), `web/src/components/AppShell.tsx:49` (`useLocation`), react-router `Link` internals |
| 2 | `fw-log-burst` (50 new lines ×4 on a 600-line live tail) | **CLS 2.57 in the 20 s window** (0 on other scenarios); no long tasks, ~300 renders/burst, 31.8 ms self in `LogRow` total | Newest-first list **prepends** rows, shifting everything below; each burst moves the whole viewport ~2800 px | `web/src/components/firewall/FirewallLog.tsx:102` (`.reverse()`), `:167` (`slice(0, show)`) |
| 3 | `scroll-guests-300` (full wheel-scroll, 300 rows) | **busy 20.7 %** during 3.1 s of scrolling; style+layout 260 ms, paint 422 ms; **0 React renders**, no long tasks | Not React: `content-visibility: auto` reveals rows on demand and each reveal lays out and paints the incoming block (meters, tags, truncation). Already cheap per design (`contain-intrinsic-size: auto 65px`); this is close to the floor | `web/src/styles.css:211`, `web/src/pages/GuestList.tsx:88` |
| 4 | `node-metrics-75s` (Metrics tab idle) | `NodePage`+page chrome re-render **61× in 75 s** (2 render passes per 5 s poll: `nodeStatus` and `resources` notify in separate passes); `Freshness` renders **76×** (a 1 s `useNow` timer); the 60 s chart update re-plots all 9 `TimeChart`s with no long task and ~0 layout | Two same-cadence queries landing in different microtasks double the commit work of the header; the "updated Xs ago" label keeps a permanent 1 s wakeup | `web/src/lib/queries.ts:183` (`useNodeStatus`), `web/src/lib/node-queries.ts:306`, `web/src/components/ui/Freshness.tsx:17` (`useNow(1000)`), `web/src/pages/NodePage.tsx:44` |
| 5 | `home-all-hosts-30s` (3 hosts idle) | 98 renders/5 s poll — every host card, 3 gauges each, re-renders on each poll; busy 0.4 % | Each poll returns a fresh `Overview` object; `HostCard` is `memo`'d but its prop identity changes every time (data is legitimately jittering) | `web/src/components/home/AllHosts.tsx:49` (`HostCard` memo), `web/src/lib/overview.ts:79` (`useOverview`) |
| 6 | `console-flood` (10×300-line batches + 1000 tail lines) | **LCP 2864 ms** cold (xterm chunk fetch+eval at 4×; unminified 412 kB vs 331 kB release); the flood itself: no long task, worst LoAF 61 ms, 293 ms scripting/16 s | The lazy xterm chunk is the heaviest screen to open; `term.write` batches amortize well | `web/src/pages/ConsolePage.tsx:13`, `web/src/components/console/TerminalView.tsx:127` |
| 7 | `home-poll-30s` (single host idle) | 161 renders per 5 s poll (one pass), ~8–15 ms scripting per poll at 4×; no long tasks | The shared-resources answer changes identity every poll (live numbers), so the memoized sections re-render; every consumer's `Link`/icon re-renders with them | `web/src/pages/Home.tsx` sections, `web/src/lib/queries.ts:150` |
| 8 | `home` idle with a running task (spinner) | A/B: `UpdateLayoutTree` 115 per 10 s with the spinner vs 63 without — ~5 extra style/paint ticks/s | `animate-spin` on the SVG keeps the frame pipeline sampling; mostly compositor work, but it defeats main-thread idle | `web/src/pages/Home.tsx:370` (`TaskLine` spinner) |

Also measured, no problem found: cold startup (LCP ~200 ms at 4×, one 65 ms long task,
214 renders to first paint, CLS 0); 100 vs 18 guests on Home are **identical** (Home's
cost does not grow with guest count); task-list and firewall-log scrolling is very
cheap (18 ms and 6 ms style+layout per full scroll) thanks to `row-cv`; the guest sheet
opens/closes with no long task (~20 ms style+layout per toggle at 4×); route transitions
render ≤450 components per hop with no long task and cached chunks after the first hop.

## Prioritized fix list

Estimated impact is for a 4×-throttled phone main thread; item 1 is also the most
likely user-visible typing lag on slower devices.

1. **Debounce the URL sync in the guest search** (`GuestList.tsx`). Keep the query in
   component state while typing, update `?q=` on debounce (≈300 ms) or blur, and fall
   back to the URL on mount. Measured impact: removes ~250 of ~269 renders per
   keystroke and one router-context invalidation per keystroke — the single largest
   render storm found. Also applies to any other control that writes a search param per
   event.
2. **Fix the live-tail shift in the firewall log** (`FirewallLog.tsx`). Options: while
   `follow` is on, keep the viewport anchored to the newest line (scroll the insertion
   away), or FLIP-animate the prepend, or cap `show` so only the newest screenful
   shifts. Measured impact: CLS 2.57 → ≈0 during bursts, which currently jumps the
   whole screen ~2800 px per burst.
3. **Halve the Node page's header commits** (`queries.ts`/`NodePage.tsx`): the `nodeStatus`
   and `resources` polls each cause their own render pass; aligning the intervals (or
   batching via `useDeferredValue` on the header values) turns 2 passes per poll into
   1. Measured impact: ~2× fewer header renders (61 → ~31 per 75 s) — small, but it also
   halves the icons/links beneath it. Cheap to try, low risk.
4. **Lengthen the `Freshness` tick** (`Freshness.tsx`): `useNow(1000)` re-renders every
   second on every screen that shows "updated Xs ago" (76 renders/75 s on the Node
   Metrics tab alone). One update per 5–15 s is plenty for a minute-granularity label;
   the timer also keeps waking the CPU on an otherwise idle screen. Measured impact:
   76 → ~8 timer wakeups per 75 s, plus whatever other screens mount it.
5. **Consider select-based subscriptions for the all-hosts cards**
   (`AllHosts.tsx`/`overview.ts`): subscribe each `HostCard` to its own host summary
   via a `select` on the shared overview query, so a poll whose numbers didn't move
   (the common case on a quiet host — my fixtures jitter maximally) re-renders nothing.
   Measured impact: on a quiet host, 98 → ~0 renders per poll; on a jittering one, no
   change.
6. (Worth knowing, no action taken) The **xterm chunk is the heaviest cold open**
   (LCP ~2.9 s at 4×, unminified). Preloading it on the guests page when the guest is
   running would trade ~330 kB of prefetch for a snappier console open — a product call,
   not a clear win.

Measured facts are the table rows; the cause column is a hypothesis confirmed by
counter/stack data in all cases except 6 and 7's "release build would be faster" (size
arithmetic only). The harness is reusable: `node web/scripts/perf.mjs` after any fix and
compare `perf-results/*.json`.
