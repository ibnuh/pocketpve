import { describe, expect, it } from "vitest";
import {
  ISO_PRESETS,
  algorithmForChecksum,
  applianceName,
  safeInfoPage,
  applianceTitle,
  cleanChecksum,
  contentForFilename,
  downloadAccessBlock,
  downloadContents,
  downloadTargets,
  filenameFromUrl,
  groupAppliances,
  normalizeFilename,
  parseDownloadProgress,
  splitCompression,
  templatesOnStorage,
  validateChecksum,
  validateFilename,
  validateUrl,
} from "./downloads.ts";
import type { Appliance } from "./downloads.ts";
import type { NodeStorage } from "./storage-queries.ts";

describe("normalizeFilename", () => {
  it("does what PVE's normalize_content_filename does", () => {
    expect(normalizeFilename("Debian 13 (netinst).iso")).toBe("Debian_13__netinst_.iso");
    expect(normalizeFilename("a/b/c.iso")).toBe("c.iso");
    expect(normalizeFilename("a\\b.iso")).toBe("b.iso");
    expect(normalizeFilename("ok-name_1.2.iso\n")).toBe("ok-name_1.2.iso");
    expect(normalizeFilename("über.iso")).toBe("_ber.iso");
  });
});

describe("validateFilename", () => {
  it.each([
    ["alpine-virt-3.24.4-x86_64.iso", "iso"],
    ["DEBIAN.ISO", "iso"],
    ["disk.img", "iso"],
    ["debian-13-standard_13.1-2_amd64.tar.zst", "vztmpl"],
    ["x.tar", "vztmpl"],
    ["x.TAR.GZ", "vztmpl"],
    ["x.tar.xz", "vztmpl"],
    ["x.tar.bz2", "vztmpl"],
    ["vm.qcow2", "import"],
    ["appliance.ova", "import"],
    ["disk.raw", "import"],
    ["disk.vmdk", "import"],
  ] as const)("accepts %s as %s", (name, content) => {
    expect(validateFilename(name, content).error).toBeUndefined();
  });

  it.each([
    ["", "iso", /Enter/],
    ["   ", "iso", /Enter/],
    ["dir/x.iso", "iso", /\//],
    ["dir\\x.iso", "iso", /\//],
    ["x.iso.zst", "iso", /\.iso or \.img/],
    ["x.txt", "iso", /\.iso/],
    ["x.tgz", "vztmpl", /\.tar/],
    ["x.tar.lzo", "vztmpl", /\.tar/],
    ["x.tar.gz.part", "vztmpl", /\.tar/],
    ["x.iso", "vztmpl", /\.tar/],
    ["x.ovf", "import", /\.ova/],
    ["x.QCOW2", "import", /\.ova/],
    [".iso", "iso", /dot/],
    [`${"a".repeat(252)}.iso`, "iso", /255/],
  ] as const)("refuses %j as %s", (name, content, msg) => {
    expect(validateFilename(name, content).error).toMatch(msg);
  });

  it("checks the normalized name and reports it", () => {
    expect(validateFilename("My Disk.iso", "iso")).toEqual({ normalized: "My_Disk.iso" });
    expect(validateFilename(" x.iso ", "iso")).toEqual({ normalized: "x.iso" });
  });
});

describe("contentForFilename", () => {
  it("guesses the content type from the extension", () => {
    expect(contentForFilename("a.iso")).toBe("iso");
    expect(contentForFilename("a.tar.zst")).toBe("vztmpl");
    expect(contentForFilename("a.qcow2")).toBe("import");
    expect(contentForFilename("a.zip")).toBeUndefined();
  });
});

describe("validateUrl / filenameFromUrl", () => {
  it("wants http(s)", () => {
    expect(validateUrl("https://example.com/a.iso")).toBeUndefined();
    expect(validateUrl("HTTP://example.com/a.iso")).toBeUndefined();
    expect(validateUrl("")).toMatch(/Enter/);
    expect(validateUrl("ftp://example.com/a.iso")).toMatch(/http/);
    expect(validateUrl("https://")).toMatch(/valid/);
  });
  it("takes the last path segment, decoded, without the query", () => {
    expect(filenameFromUrl("https://h/x/y/My%20File.iso?token=1#f")).toBe("My File.iso");
    expect(filenameFromUrl("https://h/")).toBe("");
    expect(filenameFromUrl("nope")).toBe("");
  });
});

describe("splitCompression", () => {
  it("strips a compression suffix from ISOs only", () => {
    expect(splitCompression("a.iso.zst")).toEqual({ filename: "a.iso", compression: "zst" });
    expect(splitCompression("a.img.GZ")).toEqual({ filename: "a.img", compression: "gz" });
    expect(splitCompression("a.tar.zst")).toEqual({ filename: "a.tar.zst" });
    expect(splitCompression("a.iso")).toEqual({ filename: "a.iso" });
  });
});

describe("checksums", () => {
  const sha256 = "157d353f8e54252cad2d9812a0d56bb7fa2231fc154a110e1d180d7480ef8b4f";
  it("cleans pasted lines", () => {
    expect(cleanChecksum(`  ${sha256.toUpperCase()}  alpine.iso\n`)).toBe(sha256);
    expect(cleanChecksum(`${sha256} *ubuntu.iso`)).toBe(sha256);
    expect(cleanChecksum(`SHA256 (alpine.iso) = ${sha256}`)).toBe(sha256);
  });
  it("detects the algorithm by length", () => {
    expect(algorithmForChecksum(sha256)).toBe("sha256");
    expect(algorithmForChecksum("a".repeat(128))).toBe("sha512");
    expect(algorithmForChecksum("a".repeat(32))).toBe("md5");
    expect(algorithmForChecksum("abc")).toBeUndefined();
  });
  it("validates hex and length", () => {
    expect(validateChecksum("", "sha256")).toBeUndefined();
    expect(validateChecksum(sha256, "sha256")).toBeUndefined();
    expect(validateChecksum(sha256, "sha512")).toMatch(/128/);
    expect(validateChecksum("zz", "md5")).toMatch(/hex/);
  });
});

describe("download targets", () => {
  const storages: NodeStorage[] = [
    { storage: "local", type: "dir", content: "backup,import,iso,vztmpl,snippets", active: 1, enabled: 1 },
    { storage: "local-lvm", type: "lvmthin", content: "rootdir,images", active: 1, enabled: 1 },
    { storage: "nas", type: "nfs", content: "iso", active: 0, enabled: 1 },
    { storage: "off", type: "dir", content: "iso", active: 1, enabled: 0 },
    { storage: "cephfs", type: "cephfs", content: "vztmpl,iso", active: 1, enabled: 1 },
    { storage: "pbs", type: "pbs", content: "backup", active: 1, enabled: 1 },
  ];
  it("offers only active, enabled, file-based storages that take the content type", () => {
    expect(downloadTargets(storages, "iso").map((s) => s.storage)).toEqual(["local", "cephfs"]);
    expect(downloadTargets(storages, "vztmpl").map((s) => s.storage)).toEqual(["local", "cephfs"]);
    expect(downloadTargets(storages, "import").map((s) => s.storage)).toEqual(["local"]);
  });
  it("lists what one storage can receive", () => {
    expect(downloadContents(storages[0]!)).toEqual(["iso", "vztmpl", "import"]);
    expect(downloadContents(storages[1]!)).toEqual([]);
    expect(downloadContents({ type: "lvm", content: "iso" })).toEqual([]);
  });
});

describe("downloadAccessBlock", () => {
  const full = { "Sys.Audit": 1, "Sys.Modify": 1, "Datastore.AllocateTemplate": 1 };
  it("passes with the privileges PVE asks for", () => {
    expect(downloadAccessBlock("url", { root: full, node: {}, storage: full }, "local")).toBeUndefined();
    expect(downloadAccessBlock("url", { root: {}, node: { "Sys.AccessNetwork": 1 }, storage: full }, "local")).toBeUndefined();
    expect(downloadAccessBlock("template", { storage: { "Datastore.AllocateTemplate": 1 } }, "local")).toBeUndefined();
  });
  it("names what is missing", () => {
    expect(downloadAccessBlock("url", { root: { "Sys.Audit": 1 }, node: {}, storage: full }, "local")).toMatch(/Sys.Modify/);
    expect(downloadAccessBlock("url", { root: full, node: {}, storage: {} }, "local")).toMatch(/AllocateTemplate on \/storage\/local/);
    expect(downloadAccessBlock("template", { storage: {} }, "nas")).toMatch(/\/storage\/nas/);
    expect(downloadAccessBlock("template", { root: {}, storage: { "Datastore.AllocateTemplate": 1 } }, "nas")).toBeUndefined();
  });
});

describe("parseDownloadProgress", () => {
  // Real lines from a PVE 9.2 download-url task (wget --progress=dot:giga).
  const log = [
    "downloading https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-virt-3.24.4-x86_64.iso to /var/lib/vz/template/iso/alpine-virt-3.24.4-x86_64.iso",
    "HTTP request sent, awaiting response... 200 OK",
    "Length: 70254592 (67M) [application/octet-stream]",
    "     0K ........ ........ ........ ........ 47% 22.2M 2s",
    " 32768K ........ ........ ........ ........ 95% 55.1M 0s",
    " 65536K ...                                100% 44.0M=2.1s",
    "2026-11-20 12:33:52 (32.0 MB/s) - '/var/lib/vz/template/iso/alpine-virt-3.24.4-x86_64.iso.tmp_dwnl.160907' saved [70254592/70254592]",
    "TASK OK",
  ];
  it("returns the last percentage", () => {
    expect(parseDownloadProgress(log.slice(0, 3))).toBeUndefined();
    expect(parseDownloadProgress(log.slice(0, 4))).toBe(47);
    expect(parseDownloadProgress(log.slice(0, 5))).toBe(95);
    expect(parseDownloadProgress(log)).toBe(100);
  });
  it("ignores percentages in other lines", () => {
    expect(parseDownloadProgress(["calculating checksum... 50% done"])).toBeUndefined();
  });
});

describe("appliances", () => {
  const a = (template: string, section: string, extra: Partial<Appliance> = {}): Appliance => ({ template, section, ...extra });
  const list: Appliance[] = [
    a("debian-13-turnkey-wordpress_19.0.3_amd64.tar.gz", "turnkeylinux", { package: "turnkey-wordpress", headline: "TurnKey WordPress", os: "debian-13", version: "19.0.3" }),
    a("debian-12-standard_12.12-1_amd64.tar.zst", "system", { package: "debian-12-standard", os: "debian-12", version: "12.12-1", headline: "Debian 12 Bookworm (standard)" }),
    a("debian-13-standard_13.1-2_amd64.tar.zst", "system", { package: "debian-13-standard", os: "debian-13", version: "13.1-2", headline: "Debian 13 Trixie (standard)" }),
    a("alpine-3.22-default_20250617_amd64.tar.xz", "system", { package: "alpine-3.22-default", os: "alpine", version: "3.22-default", headline: "Alpine 3.22" }),
    a("mailgw_8.2-1_amd64.tar.zst", "mail", { package: "proxmox-mailgateway-8.2-standard", description: "Proxmox Mail Gateway" }),
    a("", "system"),
  ];
  it("groups by section, system first then TurnKey then the rest", () => {
    const g = groupAppliances(list);
    expect(g.map((x) => x.section)).toEqual(["system", "turnkeylinux", "mail"]);
    expect(g[0]!.items.map((x) => x.package)).toEqual(["alpine-3.22-default", "debian-12-standard", "debian-13-standard"]);
  });
  it("searches template, headline, description, OS and version", () => {
    expect(groupAppliances(list, "wordpress").flatMap((x) => x.items.map((i) => i.package))).toEqual(["turnkey-wordpress"]);
    expect(groupAppliances(list, "debian-13").flatMap((x) => x.items.length)).toEqual([1, 1]);
    expect(groupAppliances(list, "mail gateway").map((x) => x.section)).toEqual(["mail"]);
    expect(groupAppliances(list, "nothing-like-this")).toEqual([]);
  });
  it("titles a template without the LXC boilerplate", () => {
    expect(applianceTitle({ template: "t", headline: "LXC default image for alpine 3.23 (20261105)" })).toBe("Alpine 3.23 (20261105)");
    expect(applianceTitle({ template: "t", headline: "TurnKey WordPress" })).toBe("TurnKey WordPress");
    expect(applianceTitle({ template: "x-1_2.tar", package: "x-pkg" })).toBe("x-pkg");
  });
  it("names a template by package, else by file name", () => {
    expect(applianceName({ template: "x-1_2_amd64.tar.zst" })).toBe("x-1");
    expect(applianceName({ template: "t", package: "p" })).toBe("p");
  });
  it("finds the templates already on a storage", () => {
    const set = templatesOnStorage([
      { volid: "local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst", content: "vztmpl" },
      { volid: "local:iso/x.iso", content: "iso" },
      { volid: "nas:vztmpl/alpine-3.22-default_20250617_amd64.tar.xz" },
    ]);
    expect([...set].sort()).toEqual(["alpine-3.22-default_20250617_amd64.tar.xz", "debian-13-standard_13.1-2_amd64.tar.zst"]);
  });
});

describe("ISO_PRESETS", () => {
  it("are official https links to ISO files with a checksum page and no built-in checksum", () => {
    for (const p of ISO_PRESETS) {
      expect(p.url).toMatch(/^https:\/\//);
      expect(validateFilename(filenameFromUrl(p.url), "iso").error).toBeUndefined();
      expect(p.checksumsUrl).toMatch(/^https:\/\//);
      expect(Object.keys(p)).not.toContain("checksum");
    }
  });
});

describe("safeInfoPage", () => {
  it("keeps http(s) project pages and drops anything a click could run", () => {
    expect(safeInfoPage("https://www.turnkeylinux.org/wordpress")).toBe("https://www.turnkeylinux.org/wordpress");
    expect(safeInfoPage("http://example.org/x")).toBe("http://example.org/x");
    expect(safeInfoPage("javascript:alert(1)")).toBeUndefined();
    expect(safeInfoPage(" JavaScript:alert(1)")).toBeUndefined();
    expect(safeInfoPage("data:text/html,<script>alert(1)</script>")).toBeUndefined();
    expect(safeInfoPage("/relative")).toBeUndefined();
    expect(safeInfoPage(undefined)).toBeUndefined();
  });
});
