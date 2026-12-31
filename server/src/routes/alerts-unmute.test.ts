import { describe, expect, it } from "vitest";
import { applySettingsPatch } from "../alerts/settings.ts";
import { DEFAULT_SETTINGS, type Mute } from "../alerts/types.ts";
import type { Alerts } from "../alerts/service.ts";
import { alertRoutes } from "./alerts.ts";

const mute = (subject: string): Mute => ({ host: "default", rule: "storage", subject, label: subject, createdAt: 1 });

function app(muted: Mute[]) {
  let settings = { ...structuredClone(DEFAULT_SETTINGS), muted };
  const routes = alertRoutes({
    settings: () => settings,
    updateSettings: async (patch: unknown) => {
      const result = applySettingsPatch(settings, patch);
      if ("settings" in result) settings = result.settings;
      return result;
    },
  } as unknown as Alerts);
  const put = (body: unknown) => routes.request("/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const add = (subject: string) => void (settings = { ...settings, muted: [...settings.muted, mute(subject)] });
  return { put, add, muted: () => settings.muted.map((m) => m.subject) };
}

describe("unmute", () => {
  it("takes out the one mute and keeps those the caller has not seen", async () => {
    const t = app([mute("a"), mute("added-elsewhere")]);
    const res = await t.put({ unmute: { host: "default", rule: "storage", subject: "a" } });
    expect(res.status).toBe(200);
    expect(t.muted()).toEqual(["added-elsewhere"]);
  });

  it("keeps a mute added while the request is still being read", async () => {
    const t = app([mute("a")]);
    const res = t.put({ unmute: { host: "default", rule: "storage", subject: "a" } });
    t.add("just-now");
    expect((await res).status).toBe(200);
    expect(t.muted()).toEqual(["just-now"]);
  });

  it("leaves the list alone for one that is not there, and refuses a shapeless one", async () => {
    const t = app([mute("a")]);
    expect((await t.put({ unmute: { host: "other", rule: "storage", subject: "a" } })).status).toBe(200);
    expect((await t.put({ unmute: "a" })).status).toBe(400);
    expect(t.muted()).toEqual(["a"]);
  });
});
