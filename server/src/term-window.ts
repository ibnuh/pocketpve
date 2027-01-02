/**
 * How much terminal output may be on its way to one page, measured instead of guessed: what its
 * link and its drawing together carry in one round trip. Less leaves the link idle while the
 * program waits, more only queues up, in front of the answer to a Ctrl+C.
 *
 * As in TCP's BBR, both halves come from the page's own reports. The round trip is the shortest
 * time from sending a piece to hearing that it is drawn. The rate is what was drawn per time, in
 * the best of the last round trips. Only output that was held back says that a lower rate is the
 * link's: otherwise the program had no more to print.
 */

/** Until the first flood has been measured. */
export const FIRST_WINDOW = 128 * 1024;
/** A page may leave up to 16 KiB drawn but unreported (ACK_EVERY in web/src/lib/term-socket.ts):
 *  with much less than twice that, both sides could wait for each other. */
export const MIN_WINDOW = 32 * 1024;
/** Round trips the best rate is taken from: a phone's link has short dips. */
const RATE_ROUNDS = 8;
/** While round trips draw this much more than those before, the end is not in sight: the window
 *  doubles. A larger one shows in the rate a round trip later, so it takes two without to end that.
 *  Afterwards ROOM_MS is enough to notice a link that got faster. */
const CLIMBS = 1.25;
const FLAT_ROUNDS = 2;
const CLIMB_GAIN = 2;
/** A phone that draws slower than its link delivers spends most of a frame on the frame itself: the
 *  more it gets at a time, the less of that. It always has this long to draw, which nobody feels
 *  after a Ctrl+C, unless that is more than FIRST_WINDOW. */
const DRAW_MS = 100;
/** Output goes out in pieces of what is drawn in two frames, and at least two to a window: larger
 *  ones measure the link badly, and smaller ones cost the page, which takes a break after each.
 *  The window holds one more than the round trip, since a piece is only reported as a whole, and
 *  a half for the reports that come late. */
const PIECE_MS = 2 * (1000 / 60);
const ROOM_MS = 1.5 * PIECE_MS;
const PIECES = 2;
const MIN_PIECE = 4 * 1024;
const FIRST_PIECE = 16 * 1024;
/** A round trip measured this long ago may be another one by now. In a flood the queue hides the
 *  real one, so the window shrinks for a round trip to see it. */
const ROUND_TRIP_MS = 10_000;
/** The same as soon as this many round trips in a row took twice as long: the phone changed its
 *  network, or draws slower under load. Without it a window for the old one starves the new one. */
const SLOWER_ROUNDS = 3;

interface Piece {
  /** Bytes sent up to and including this piece, and when. */
  end: number;
  at: number;
  /** Was output being held back then? */
  held: boolean;
  /** Was there nothing underway in front of it? */
  alone: boolean;
}

export interface Window {
  /** Undrawn bytes that may be underway. */
  size(): number;
  /** The most to send at once. */
  piece(): number;
  /** May more be sent now? */
  open(): boolean;
  /** `bytes` went out. */
  sent(bytes: number): void;
  /** There is more, and it has to wait. */
  hold(): void;
  /** The page has drawn `total` bytes since it connected. */
  drawn(total: number): void;
  /** Does the page report at all? */
  readonly reports: boolean;
  /** It stops reporting, until the next `drawn`. */
  silence(): void;
}

export function createWindow(): Window {
  let reports = false;
  let sent = 0;
  let drawn = 0;
  let underway: Piece[] = [];
  let held = false;

  let roundTrip = Infinity;
  let roundTripAt = -Infinity;
  /** The window shrinks to see the round trip again. `after`: the bytes sent once it had. */
  let probe: { after: number | null } | null = null;

  /** Bytes per ms, one for each of the last round trips that were full, and the best of them. */
  let rates: number[] = [];
  let rate = 0;
  let flat = 0;
  /** The round trip being measured: it ends when what was sent after its start has been drawn. */
  let round = { end: 0, at: 0, drawn: 0, full: false, shortest: Infinity };
  let slower = 0;

  const startRound = (at: number) => (round = { end: sent, at, drawn, full: false, shortest: Infinity });

  const endRound = (at: number) => {
    const seen = (drawn - round.drawn) / Math.max(1, at - round.at);
    if (round.full) flat = seen > rate * CLIMBS ? 0 : flat + 1;
    if (round.full || (rate && seen > rate)) {
      rates = [...rates, seen].slice(-RATE_ROUNDS);
      rate = Math.max(...rates);
    }
    slower = round.shortest > (roundTrip + DRAW_MS / 2) * 2 ? slower + 1 : 0;
    held = false;
    startRound(at);
  };

  const size = () => {
    if (!rate) return FIRST_WINDOW;
    if (probe) return Math.max(MIN_WINDOW, (rate * roundTrip) / 2);
    const gain = flat < FLAT_ROUNDS ? CLIMB_GAIN : 1;
    return Math.max(MIN_WINDOW, Math.min(FIRST_WINDOW, rate * DRAW_MS), rate * (roundTrip * gain + ROOM_MS));
  };

  const piece = () => (rate ? Math.max(MIN_PIECE, Math.floor(Math.min(rate * PIECE_MS, size() / PIECES))) : FIRST_PIECE);

  const measure = (last: Piece, at: number) => {
    const took = at - last.at;
    const stale = at - roundTripAt > ROUND_TRIP_MS || slower >= SLOWER_ROUNDS;
    const probed = probe !== null && probe.after !== null && last.end > probe.after;
    if (took <= roundTrip || probed || (stale && last.alone)) {
      roundTrip = took;
      roundTripAt = at;
      slower = 0;
      probe = null;
    } else if (stale) probe ??= { after: null };
    round.shortest = Math.min(round.shortest, took);
    round.full ||= last.held;
  };

  return {
    size,
    piece,
    // Once measured, the whole next piece has to fit.
    open: () => sent - drawn + (rate ? piece() : 0) <= size(),
    sent(bytes) {
      const at = performance.now();
      const alone = drawn === sent;
      if (alone) startRound(at); // the time before says nothing
      sent += bytes;
      if (reports) underway.push({ end: sent, at, held, alone });
    },
    hold() {
      held = true;
    },
    drawn(total) {
      reports = true;
      // Never more than was sent, and never backwards: a wrong report only slows its own page.
      drawn = Math.max(drawn, Math.min(total, sent));
      const waiting = underway.findIndex((p) => p.end > drawn);
      const last = underway.splice(0, waiting < 0 ? underway.length : waiting).at(-1);
      if (!last) return;
      const at = performance.now();
      measure(last, at);
      if (last.end > round.end) endRound(at);
      if (probe && probe.after === null && sent - drawn <= size()) probe.after = sent;
    },
    get reports() {
      return reports;
    },
    silence() {
      reports = held = false;
      underway = [];
      slower = 0;
      probe = null;
      startRound(performance.now());
    },
  };
}
