import { describe, expect, it } from "vitest";
import { contentPath, supportsBackup } from "./guest-queries.ts";

describe("contentPath", () => {
  it("keeps the slash of a volume id literal (the proxy rejects %2F)", () => {
    const p = contentPath("proxmox", "usb-backups", "usb-backups:backup/vzdump-lxc-9000-2026_11_20-10_00_00.tar.zst");
    expect(p).toBe("nodes/proxmox/storage/usb-backups/content/usb-backups%3Abackup/vzdump-lxc-9000-2026_11_20-10_00_00.tar.zst");
    expect(p).not.toMatch(/%2F/i);
  });
  it("still encodes every other unsafe character per segment", () => {
    expect(contentPath("n", "s", "s:backup/a b?.zst")).toBe("nodes/n/storage/s/content/s%3Abackup/a%20b%3F.zst");
  });
});

describe("supportsBackup", () => {
  it("looks for the backup content type", () => {
    expect(supportsBackup({ storage: "local", content: "vztmpl,iso,backup" })).toBe(true);
    expect(supportsBackup({ storage: "local-lvm", content: "rootdir,images" })).toBe(false);
    expect(supportsBackup({ storage: "x" })).toBe(false);
  });
});
