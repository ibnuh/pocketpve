/**
 * Refused requests that anyone can send without being signed in (failed sign-ins and OIDC
 * callbacks, and what a locked device is refused) share one budget: otherwise a flood of them
 * would rotate the real history out of the log. So do the refused requests of one agent token.
 * Past the limit in a window they are only counted, and one event says how many there were once
 * the window is over.
 */
import type { Activity } from "./log.ts";
import type { ActivityInput } from "./types.ts";

export const REFUSALS_MAX = 30;
export const REFUSALS_WINDOW_MS = 3600_000;

export class RefusalBudget {
  private since = 0;
  private written = 0;
  private more = 0;
  private timer: NodeJS.Timeout | undefined;
  private activity: Pick<Activity, "record">;
  private summary: ActivityInput;

  /** `summary`: the event that says how many more there were (it gets `fields.count`). */
  constructor(activity: Pick<Activity, "record">, summary: ActivityInput = { kind: "auth", action: "signin.refused", ok: false }) {
    this.activity = activity;
    this.summary = summary;
  }

  record(input: ActivityInput, now = Date.now()): void {
    if (now - this.since >= REFUSALS_WINDOW_MS) {
      this.summarise();
      this.since = now;
      this.written = 0;
    }
    if (this.written < REFUSALS_MAX) {
      this.written++;
      this.activity.record(input);
      return;
    }
    this.more++;
    // Unref'd: a pending summary never keeps the process alive.
    this.timer ??= setTimeout(() => this.summarise(), this.since + REFUSALS_WINDOW_MS - now).unref();
  }

  private summarise(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.more) return;
    const count = this.more;
    this.more = 0;
    this.activity.record({ ...this.summary, fields: { count } });
  }
}
