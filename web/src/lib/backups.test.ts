import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
// The server's guard itself, so a form the UI allows is one the server lets through.
import { guardDecision } from "../../../server/src/pvepath.ts";
import type { Params } from "./api.ts";
import {
  addBackupContent,
  describeSchedule,
  effectiveForm,
  excludedReason,
  filterGuests,
  guestTone,
  includesProtected,
  jobBody,
  jobToForm,
  newJobForm,
  retentionString,
  runPlan,
  touchesGuarded,
  validateJob,
  type GuestCoverage,
  type JobConfig,
  rereadCoverage,
  rereadCoverageAfter,
} from "./backups.ts";

const WEEKLY: JobConfig = {
  id: "weekly-usb",
  all: 1,
  schedule: "02:00",
  enabled: 1,
  mode: "snapshot",
  compress: "zstd",
  storage: "usb-backups",
  "prune-backups": { "keep-weekly": "4", "keep-daily": "7" },
  "notes-template": "{{guestname}}",
  comment: "daily, keep 7 daily + 4 weekly",
  "next-run": 1795197600,
};
const PROT = [103];

const guard = (method: string, path: string, body: Params) =>
  guardDecision({ method, segments: path.split("/"), body, readOnly: false, protectedVmids: PROT });

describe("backup job form", () => {
  it("reads a stored job", () => {
    expect(jobToForm(WEEKLY)).toMatchObject({
      selection: "all",
      vmids: [],
      storage: "usb-backups",
      schedule: "02:00",
      retention: "keep",
      keepDaily: "7",
      keepWeekly: "4",
      notesTemplate: "{{guestname}}",
      enabled: true,
      notify: "auto",
    });
    expect(jobToForm({ id: "x", vmid: "100,104", remove: 0 })).toMatchObject({ selection: "include", vmids: [100, 104], retention: "never" });
    expect(jobToForm({ id: "x", all: 1, exclude: "103" })).toMatchObject({ selection: "exclude", vmids: [103], retention: "storage" });
    expect(jobToForm({ id: "x", pool: "prod" })).toMatchObject({ selection: "pool", pool: "prod" });
  });

  it("knows when a protected guest is included", () => {
    expect(includesProtected({ selection: "all", vmids: [] }, PROT)).toBe(true);
    expect(includesProtected({ selection: "exclude", vmids: [103] }, PROT)).toBe(false);
    expect(includesProtected({ selection: "include", vmids: [100] }, PROT)).toBe(false);
    expect(includesProtected({ selection: "include", vmids: [103] }, PROT)).toBe(true);
    expect(includesProtected({ selection: "pool", vmids: [] }, PROT)).toBe(true);
    expect(includesProtected({ selection: "all", vmids: [] }, [])).toBe(false);
    expect(effectiveForm({ ...newJobForm("local"), mode: "stop" }, PROT)).toMatchObject({ mode: "snapshot", retention: "never" });
  });

  it("creates a job the server accepts, with the protected-guest rules applied", () => {
    const all = jobBody({ ...newJobForm("local"), mode: "stop" }, PROT, undefined, "backup-1");
    expect(all).toMatchObject({ id: "backup-1", all: "1", mode: "snapshot", remove: "0", storage: "local", schedule: "02:00", compress: "zstd", enabled: "1" });
    expect(all).not.toHaveProperty("prune-backups");
    expect(guard("POST", "cluster/backup", all)).toBeNull();

    const one = jobBody({ ...newJobForm("local"), selection: "include", vmids: [9000], mode: "stop" }, PROT, undefined, "backup-2");
    expect(one).toMatchObject({ vmid: "9000", mode: "stop", "prune-backups": "keep-daily=7,keep-weekly=4" });
    expect(one.all).toBeUndefined();
    expect(guard("POST", "cluster/backup", one)).toBeNull();

    const excl = jobBody({ ...newJobForm("local"), selection: "exclude", vmids: [103], mode: "suspend" }, PROT, undefined, "backup-3");
    expect(excl).toMatchObject({ all: "1", exclude: "103", mode: "suspend", "prune-backups": "keep-daily=7,keep-weekly=4" });
    expect(guard("POST", "cluster/backup", excl)).toBeNull();
  });

  it("edits only what changed and leaves an older job's retention alone", () => {
    const f = jobToForm(WEEKLY);
    expect(jobBody({ ...f, schedule: "sun 03:00" }, PROT, WEEKLY)).toEqual({ schedule: "sun 03:00" });
    expect(jobBody({ ...f, enabled: false }, PROT, WEEKLY)).toEqual({ enabled: "0" });
    expect(jobBody({ ...f, comment: "" }, PROT, WEEKLY)).toEqual({ delete: "comment" });
    expect(guard("PUT", "cluster/backup/weekly-usb", { schedule: "sun 03:00" })).toBeNull();
    expect(touchesGuarded({ ...f, schedule: "sun 03:00" }, WEEKLY)).toBe(false);
    expect(touchesGuarded({ ...f, keepDaily: "3" }, WEEKLY)).toBe(true);
  });

  it("never touches what the form does not show", () => {
    // No mode or compress stored, mail settings without a notification mode, hourly and
    // yearly retention: a schedule-only save sends the schedule only.
    const odd: JobConfig = {
      id: "odd",
      all: 1,
      schedule: "02:00",
      storage: "local",
      mailto: "ops@example.com",
      mailnotification: "failure",
      "prune-backups": "keep-hourly=24,keep-daily=7,keep-yearly=2",
    };
    const f = jobToForm(odd);
    expect(jobBody({ ...f, schedule: "03:00" }, PROT, odd)).toEqual({ schedule: "03:00" });
    expect(touchesGuarded({ ...f, schedule: "03:00" }, odd)).toBe(false);
    // Changing the retention keeps the hourly and yearly parts.
    expect(jobBody({ ...f, keepDaily: "3" }, [], odd)).toEqual({ "prune-backups": "keep-hourly=24,keep-daily=3,keep-yearly=2", all: "1", mode: "snapshot" });
  });

  it("sends guests, mode and pruning together when one of them changes", () => {
    const f = jobToForm(WEEKLY);
    // Retention change on a job that includes 103: becomes never-prune, with the selection.
    const body = jobBody({ ...f, keepDaily: "3" }, PROT, WEEKLY);
    expect(body).toEqual({ all: "1", mode: "snapshot", remove: "0", delete: "prune-backups" });
    expect(guard("PUT", "cluster/backup/weekly-usb", body)).toBeNull();
    // Excluding 103: the retention may stay.
    const ex = jobBody({ ...f, selection: "exclude", vmids: [103] }, PROT, WEEKLY);
    expect(ex).toEqual({ all: "1", exclude: "103", mode: "snapshot", "prune-backups": "keep-daily=7,keep-weekly=4" });
    expect(guard("PUT", "cluster/backup/weekly-usb", ex)).toBeNull();
    // From all guests to a list.
    const list = jobBody({ ...f, selection: "include", vmids: [100, 104] }, PROT, WEEKLY);
    expect(list).toMatchObject({ all: "0", vmid: "100,104", mode: "snapshot", "prune-backups": "keep-daily=7,keep-weekly=4" });
    expect(guard("PUT", "cluster/backup/weekly-usb", list)).toBeNull();
  });

  it("does not say ZSTD for a job that stores no compression, and can set it", () => {
    const bare: JobConfig = { id: "bare", all: 1, schedule: "02:00", storage: "local" };
    const f = jobToForm(bare);
    expect(f.compress).toBe("");
    expect(jobBody({ ...f, schedule: "03:00" }, [], bare)).toEqual({ schedule: "03:00" });
    expect(jobBody({ ...f, compress: "zstd" }, [], bare)).toEqual({ compress: "zstd" });
    // vzdump's older spelling of LZO.
    expect(jobToForm({ ...bare, compress: "1" }).compress).toBe("lzo");
  });

  it("sees no change in guests that are picked again, whatever order they were stored in", () => {
    const job: JobConfig = { id: "j", vmid: "104,103,100", storage: "local", schedule: "02:00", mode: "stop", "prune-backups": "keep-last=3" };
    const f = jobToForm(job);
    // Unticking and ticking a guest sorts the list.
    const again = { ...f, vmids: [100, 103, 104] };
    expect(touchesGuarded(again, job)).toBe(false);
    expect(jobBody(again, PROT, job)).toEqual({});
  });

  it("validates", () => {
    expect(validateJob(newJobForm(""))).toHaveProperty("storage");
    expect(validateJob({ ...newJobForm("local"), selection: "include" })).toHaveProperty("vmids");
    expect(validateJob({ ...newJobForm("local"), keepDaily: "", keepWeekly: "" })).toHaveProperty("keepDaily");
    expect(validateJob({ ...newJobForm("local"), keepLast: "x" })).toHaveProperty("keepLast");
    expect(validateJob({ ...newJobForm("local"), notify: "legacy-sendmail" })).toHaveProperty("mailto");
    expect(validateJob(newJobForm("local"))).toEqual({});
    expect(retentionString({ keepLast: "2", keepDaily: "0", keepWeekly: " 4 ", keepMonthly: "" })).toBe("keep-last=2,keep-weekly=4");
  });
});

describe("run now", () => {
  const guests = [
    { vmid: 100, node: "proxmox" },
    { vmid: 103, node: "proxmox" },
    { vmid: 200, node: "pve2" },
    { vmid: 8000, node: "proxmox", template: true },
  ];

  it("runs the job's guests per node, never pruning a protected guest's backups", () => {
    const r = runPlan(WEEKLY, guests, PROT);
    expect(r.protectedIncluded).toBe(true);
    expect(r.plans).toEqual([
      { node: "proxmox", body: { storage: "usb-backups", mode: "snapshot", compress: "zstd", "notes-template": "{{guestname}}", remove: 0, vmid: "100,103" } },
      { node: "pve2", body: { storage: "usb-backups", mode: "snapshot", compress: "zstd", "notes-template": "{{guestname}}", remove: 0, vmid: "200" } },
    ]);
    for (const p of r.plans) expect(guard("POST", `nodes/${p.node}/vzdump`, p.body)).toBeNull();
  });

  it("passes the job's other settings along", () => {
    const r = runPlan({ ...WEEKLY, bwlimit: 50000, fleecing: { enabled: 1, storage: "local-lvm" }, "repeat-missed": 1, type: "vzdump" } as JobConfig, guests.slice(0, 1), []);
    expect(r.plans[0]!.body).toMatchObject({ bwlimit: 50000, fleecing: "enabled=1,storage=local-lvm", vmid: "100" });
    expect(r.plans[0]!.body).not.toHaveProperty("repeat-missed");
    expect(r.plans[0]!.body).not.toHaveProperty("schedule");
    expect(r.plans[0]!.body).not.toHaveProperty("all");
  });

  it("names the excluded paths this run cannot leave out", () => {
    const r = runPlan({ ...WEEKLY, "exclude-path": ["/tmp/?*", "/var/cache/?*"] } as JobConfig, guests, []);
    expect(r.notExcluded).toEqual(["/tmp/?*", "/var/cache/?*"]);
    expect(r.plans[0]!.body).not.toHaveProperty("exclude-path");
    expect(runPlan(WEEKLY, guests, [])).not.toHaveProperty("notExcluded");
  });

  it("keeps the retention for other guests and refuses a stop-mode run of a protected one", () => {
    const r = runPlan({ ...WEEKLY, all: 0, vmid: "100", mode: "stop" }, guests, PROT);
    expect(r.plans).toEqual([
      { node: "proxmox", body: { storage: "usb-backups", mode: "stop", compress: "zstd", "notes-template": "{{guestname}}", "prune-backups": "keep-daily=7,keep-weekly=4", vmid: "100" } },
    ]);
    expect(guard("POST", "nodes/proxmox/vzdump", r.plans[0]!.body)).toBeNull();
    const bad = runPlan({ ...WEEKLY, mode: "stop" }, guests, PROT);
    expect(bad.plans).toEqual([]);
    expect(bad.blocked).toMatch(/snapshot/);
    expect(runPlan({ ...WEEKLY, all: 0, pool: "prod" }, guests, PROT, [200]).plans.map((p) => p.node)).toEqual(["pve2"]);
  });
});

describe("schedules in words", () => {
  it.each([
    ["02:00", "Every day at 02:00"],
    ["2:30", "Every day at 02:30"],
    ["sun 03:00", "Sundays at 03:00"],
    ["mon..fri 22:30", "Monday to Friday at 22:30"],
    ["sat,sun 04:00", "Saturdays, Sundays at 04:00"],
    ["daily", "Every day at 00:00"],
    ["weekly", "Mondays at 00:00"],
    ["*/30", "Every 30 minutes"],
    ["*/6:00", "Every 6 hours at :00"],
    ["mon *:15", "Mondays, every hour at :15"],
  ])("%s", (schedule, words) => expect(describeSchedule(schedule)).toBe(words));

  it("gives up on what it cannot say", () => {
    expect(describeSchedule("")).toBeNull();
    expect(describeSchedule("2026-12-24 10:00")).toBeNull();
    expect(describeSchedule("funday 02:00")).toBeNull();
  });
});

describe("coverage helpers", () => {
  const g = (over: Partial<GuestCoverage>): GuestCoverage => ({
    vmid: 100,
    type: "lxc",
    node: "proxmox",
    template: false,
    last: { at: 1, size: 1, storage: "s", node: "proxmox", volid: "s:backup/x" },
    lastAttempt: null,
    count: 1,
    bytes: 1,
    storages: ["s"],
    copies: 2,
    jobs: ["j"],
    excludedBy: [],
    excludedVolumes: [],
    stale: false,
    unread: false,
    unknown: false,
    noJob: false,
    jobUnknown: false,
    singleCopy: false,
    onDegradedOnly: false,
    ageDays: 0.5,
    skipped: false,
    ...over,
  });

  it("tones and filters guests", () => {
    expect(guestTone(g({}))).toBe("ok");
    expect(guestTone(g({ singleCopy: true }))).toBe("warn");
    expect(guestTone(g({ onDegradedOnly: true }))).toBe("err");
    expect(guestTone(g({ last: null, stale: true }))).toBe("err");
    expect(guestTone(g({ template: true, last: null }))).toBe("off");
    // Not known is neither fine nor missing.
    expect(guestTone(g({ last: null, unread: true, unknown: true }))).toBe("warn");
    expect(guestTone(g({ jobUnknown: true }))).toBe("warn");
    const list = [g({ vmid: 1 }), g({ vmid: 2, stale: true }), g({ vmid: 3, noJob: true }), g({ vmid: 4, singleCopy: true }), g({ vmid: 5, template: true }), g({ vmid: 6, last: null, skipped: true })];
    expect(filterGuests(list, "attention").map((x) => x.vmid)).toEqual([2, 3, 4]);
    expect(filterGuests(list, "stale").map((x) => x.vmid)).toEqual([2]);
    expect(filterGuests(list, "skipped").map((x) => x.vmid)).toEqual([6]);
    expect(filterGuests(list, "nojob").map((x) => x.vmid)).toEqual([3]);
    expect(filterGuests(list, "single").map((x) => x.vmid)).toEqual([4]);
    expect(filterGuests(list, "all")).toHaveLength(6);
  });

  it("explains exclusions and adds the backup content type", () => {
    expect(excludedReason("disabled")).toBe("backup=0: not in backups");
    expect(excludedReason("not a volume")).toBe("bind mount: never in backups");
    expect(addBackupContent("rootdir,snippets,images,iso,vztmpl", "abc")).toEqual({ content: "rootdir,snippets,images,iso,vztmpl,backup", digest: "abc" });
    expect(addBackupContent("backup,iso")).toEqual({ content: "backup,iso" });
  });
});

describe("keep fields that are not shown", () => {
  it("are not checked unless retention is Keep", () => {
    const f = { ...newJobForm("s"), keepLast: "x", keepDaily: "", keepWeekly: "" };
    expect(validateJob({ ...f, retention: "keep" })).toHaveProperty("keepLast");
    expect(validateJob({ ...f, retention: "never" })).toEqual({});
    expect(validateJob({ ...f, retention: "storage" })).toEqual({});
    expect(validateJob(effectiveForm(f, [100]))).toEqual({});
  });
});

describe("rereadCoverageAfter", () => {
  it("reads only once the deleting task has ended", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    let done = false;
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      const body = url.includes("/tasks/") ? { status: done ? "stopped" : "running", exitstatus: "OK" } : { checkedAt: 2 };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
    const client = new QueryClient();
    const after = rereadCoverageAfter(client, ["UPID:pve:0001:0002:6A000000:imgdel:x@local:root@pam:", null]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(urls.filter((u) => u.includes("backups"))).toEqual([]);
    done = true;
    await vi.advanceTimersByTimeAsync(2000);
    await after;
    expect(urls.at(-1)).toBe("/api/backups?days=2&fresh=backups");
    client.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

describe("rereadCoverage", () => {
  it("asks the server to read anew and shows that answer", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ checkedAt: 2 }), { headers: { "content-type": "application/json" } });
    });
    const client = new QueryClient();
    client.setQueryData(["host", "backups", 7], { checkedAt: 1 });
    await rereadCoverage(client);
    expect(urls).toEqual(["/api/backups?days=7&fresh=backups"]);
    expect(client.getQueryData(["host", "backups", 7])).toEqual({ checkedAt: 2 });
    client.clear();
    vi.unstubAllGlobals();
  });
});
