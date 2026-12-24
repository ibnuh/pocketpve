/** The physics of a scroll by finger: how fast it was going, and how it runs out. Pure. */

/** The speed fades by 1/e in this time, as in a phone's own lists. */
const FADE_MS = 500;
/** Below this it has stopped (px per ms). */
const STOPPED = 0.03;
/** Slower than this, a lifted finger just stops. */
const MIN_FLING = 0.2;
const MAX_FLING = 6;
/** Only the last moment counts: a finger that rests before lifting does not fling. */
const SAMPLE_MS = 90;

export class FingerSpeed {
  /** The last SAMPLE_MS, and never less than two: a busy phone reports a finger 20 times a second. */
  private samples: { t: number; y: number }[] = [];

  add(t: number, y: number): void {
    this.samples.push({ t, y });
    while (this.samples.length > 2 && t - this.samples[0]!.t > SAMPLE_MS) this.samples.shift();
  }

  /** Speed at the moment `t` the finger lifts, px per ms, 0 when that is no fling. */
  at(t: number): number {
    const a = this.samples[0];
    const b = this.samples[this.samples.length - 1];
    if (!a || !b || t - b.t > SAMPLE_MS || b.t - a.t < 8) return 0;
    const v = (b.y - a.y) / (b.t - a.t);
    return Math.abs(v) < MIN_FLING ? 0 : Math.max(-MAX_FLING, Math.min(MAX_FLING, v));
  }
}

/** One frame of `dt` ms at speed `v`: how far it goes, and the speed after it (0: stopped). */
export function glide(v: number, dt: number): { distance: number; v: number } {
  const next = v * Math.exp(-dt / FADE_MS);
  return { distance: (v - next) * FADE_MS, v: Math.abs(next) < STOPPED ? 0 : next };
}
