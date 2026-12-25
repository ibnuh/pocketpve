/** Downloads onto a storage: ISO images / templates / import files from a URL
 *  (`POST nodes/{node}/storage/{storage}/download-url`) and container templates from the
 *  appliance index (`POST nodes/{node}/aplinfo`). Pure helpers only; the hooks live in
 *  download-queries.ts. The rules mirror pve-storage (PVE 9.2, API2/Storage/Status.pm). */
import { formatBytes } from "./format.ts";
import { splitContent, toNum } from "./storage-queries.ts";
import type { NodeStorage } from "./storage-queries.ts";

export const DOWNLOAD_CONTENT = ["iso", "vztmpl", "import"] as const;
export type DownloadContent = (typeof DOWNLOAD_CONTENT)[number];

export const isDownloadContent = (v: string): v is DownloadContent => (DOWNLOAD_CONTENT as readonly string[]).includes(v);

/** What each content type accepts, as the user reads it. */
export const CONTENT_EXTENSIONS: Record<DownloadContent, string> = {
  iso: ".iso or .img",
  vztmpl: ".tar, .tar.gz, .tar.xz, .tar.zst or .tar.bz2",
  import: ".ova, .qcow2, .raw or .vmdk",
};

/** PVE's own checks, applied to the normalized name. ISO and templates ignore case;
 *  import does not, and only takes the "safe" characters. */
const EXTENSION: Record<DownloadContent, RegExp> = {
  iso: /^[^/]+\.(?:iso|img)$/i,
  vztmpl: /^[^/]+\.(?:tar|tar\.(?:gz|xz|zst|bz2))$/i,
  import: /^[a-zA-Z0-9\-.+=_]+\.(?:ova|qcow2|raw|vmdk)$/,
};

/** Storages as select options, each with what is free on it. */
export const storageOptions = (targets: readonly NodeStorage[]) =>
  targets.map((s) => ({
    value: s.storage,
    label: `${s.storage}${toNum(s.avail) !== undefined ? ` (${formatBytes(toNum(s.avail))} free)` : ""}`,
  }));

export const FILENAME_MAX = 255;

/** PVE::Storage::normalize_content_filename: drops a trailing newline, everything up to
 *  the last slash or backslash, and turns every other character outside [A-Za-z0-9_.-]
 *  into "_". PVE does this silently, so the form shows the result. */
export function normalizeFilename(name: string): string {
  return name
    .replace(/\n$/, "")
    .replace(/^.*[/\\]/, "")
    .replace(/[^a-zA-Z0-9_.-]/g, "_");
}

export interface FilenameCheck {
  /** The name PVE will create. */
  normalized: string;
  error?: string;
}

/** Validates a file name for a download the way PVE does, but refuses slashes outright
 *  (PVE would quietly keep only the part after the last one). */
export function validateFilename(name: string, content: DownloadContent): FilenameCheck {
  const trimmed = name.trim();
  const normalized = normalizeFilename(trimmed);
  if (trimmed === "") return { normalized, error: "Enter a file name" };
  if (/[/\\]/.test(trimmed)) return { normalized, error: "The file name cannot contain / or \\" };
  if (trimmed.length > FILENAME_MAX) return { normalized, error: `At most ${FILENAME_MAX} characters` };
  if (normalized.startsWith(".")) return { normalized, error: "The file name cannot start with a dot" };
  if (!EXTENSION[content].test(normalized)) return { normalized, error: `Must end in ${CONTENT_EXTENSIONS[content]}` };
  return { normalized };
}

/** The content type a file name suggests, if any. */
export function contentForFilename(name: string): DownloadContent | undefined {
  const n = normalizeFilename(name.trim());
  for (const c of DOWNLOAD_CONTENT) if (EXTENSION[c].test(n)) return c;
  return undefined;
}

/** PVE only takes http(s) URLs (`pattern => 'https?://.*'`). */
export function validateUrl(url: string): string | undefined {
  const u = url.trim();
  if (u === "") return "Enter a URL";
  if (!/^https?:\/\//i.test(u)) return "The URL must start with http:// or https://";
  try {
    const parsed = new URL(u);
    if (!parsed.hostname) return "Not a valid URL";
  } catch {
    return "Not a valid URL";
  }
  return undefined;
}

/** Last path segment of a URL, decoded, without query or fragment. */
export function filenameFromUrl(url: string): string {
  try {
    const path = new URL(url.trim()).pathname;
    const last = path.slice(path.lastIndexOf("/") + 1);
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  } catch {
    return "";
  }
}

/** Compression formats PVE can undo after an ISO download (KNOWN_COMPRESSION_FORMATS). */
export const COMPRESSIONS = ["gz", "lzo", "zst", "bz2"] as const;
export type Compression = (typeof COMPRESSIONS)[number];

/** "debian.iso.zst" -> { compression: "zst", filename: "debian.iso" }. Only ISOs are
 *  decompressed by PVE; anything else comes back unchanged. */
export function splitCompression(name: string): { filename: string; compression?: Compression } {
  const m = /^(.+\.(?:iso|img))\.(gz|lzo|zst|bz2)$/i.exec(name);
  if (!m) return { filename: name };
  return { filename: m[1]!, compression: m[2]!.toLowerCase() as Compression };
}

export const CHECKSUM_ALGORITHMS = ["sha256", "sha512", "sha1", "md5", "sha224", "sha384"] as const;
export type ChecksumAlgorithm = (typeof CHECKSUM_ALGORITHMS)[number];
const HEX_LENGTH: Record<ChecksumAlgorithm, number> = { md5: 32, sha1: 40, sha224: 56, sha256: 64, sha384: 96, sha512: 128 };

/** Pasted text -> bare hex. Accepts "hash  filename" lines and "SHA256 (file) = hash". */
export function cleanChecksum(text: string): string {
  const t = text.trim();
  const eq = /=\s*([0-9a-fA-F]+)\s*$/.exec(t);
  if (eq) return eq[1]!.toLowerCase();
  const first = t.split(/\s+/)[0] ?? "";
  return first.replace(/^\*/, "").toLowerCase();
}

/** The algorithm a hex digest of this length belongs to. */
export function algorithmForChecksum(hex: string): ChecksumAlgorithm | undefined {
  return CHECKSUM_ALGORITHMS.find((a) => HEX_LENGTH[a] === hex.length);
}

export function validateChecksum(hex: string, algorithm: ChecksumAlgorithm): string | undefined {
  if (hex === "") return undefined;
  if (!/^[0-9a-f]+$/.test(hex)) return "A checksum is hexadecimal (0-9, a-f)";
  if (hex.length !== HEX_LENGTH[algorithm])
    return `A ${algorithm.toUpperCase()} checksum has ${HEX_LENGTH[algorithm]} characters, this one ${hex.length}`;
  return undefined;
}

/** Storage types without a file system path: PVE refuses download-url on them. */
const BLOCK_TYPES = new Set(["lvm", "lvmthin", "zfspool", "rbd", "iscsi", "iscsidirect", "pbs"]);

/** Storages of a node a download of `content` can go to: enabled, active, file based and
 *  configured for that content type. */
export function downloadTargets(storages: readonly NodeStorage[], content: string): NodeStorage[] {
  return storages.filter(
    (s) =>
      s.enabled !== 0 &&
      s.active !== 0 &&
      !BLOCK_TYPES.has(s.type ?? "") &&
      splitContent(s.content).includes(content),
  );
}

/** Content types of one storage that a URL download can write. */
export function downloadContents(storage: Pick<NodeStorage, "content" | "type">): DownloadContent[] {
  if (BLOCK_TYPES.has(storage.type ?? "")) return [];
  return splitContent(storage.content).filter(isDownloadContent);
}

export type DownloadKind = "url" | "template" | "oci";

/** Privileges on one ACL path, as `GET access/permissions?path=` returns them. */
export type Privileges = Record<string, number | boolean | undefined>;
const has = (p: Privileges | undefined, priv: string) => !!p?.[priv];

/** Why the API token cannot download to this storage, or undefined when it can.
 *  download-url: Datastore.AllocateTemplate on /storage/{s} AND (Sys.Audit + Sys.Modify
 *  on / OR Sys.AccessNetwork on /nodes/{n}). aplinfo: only the first. oci-registry-pull:
 *  the first AND Sys.AccessNetwork on /nodes/{n} (no alternative). */
export function downloadAccessBlock(
  kind: DownloadKind,
  perms: { root?: Privileges; node?: Privileges; storage?: Privileges },
  storage: string,
): string | undefined {
  const missing: string[] = [];
  if (!has(perms.storage, "Datastore.AllocateTemplate")) missing.push(`Datastore.AllocateTemplate on /storage/${storage}`);
  if (
    kind === "url" &&
    !(has(perms.root, "Sys.Audit") && has(perms.root, "Sys.Modify")) &&
    !has(perms.node, "Sys.AccessNetwork")
  )
    missing.push("Sys.Audit and Sys.Modify on / (or Sys.AccessNetwork on the node)");
  if (kind === "oci" && !has(perms.node, "Sys.AccessNetwork")) missing.push("Sys.AccessNetwork on the node");
  if (missing.length === 0) return undefined;
  return `The API token lacks ${missing.join(", and ")}.`;
}

// In its own module so the task tracker (loaded at startup) does not pull in this one.
export { parseDownloadProgress } from "./download-progress.ts";

// ---------------------------------------------------------------------------------------
// Container templates (appliance index)
// ---------------------------------------------------------------------------------------

/** One entry of `GET nodes/{node}/aplinfo`. */
export interface Appliance {
  template: string;
  section?: string;
  package?: string;
  os?: string;
  version?: string;
  headline?: string;
  description?: string;
  type?: string;
  architecture?: string;
  infopage?: string;
  location?: string;
  source?: string;
  maintainer?: string;
}

/** An appliance's project page, when it is a plain http(s) link (the index comes from the
 *  host's downloaded aplinfo, so a `javascript:` or `data:` URL is never made a link). */
export function safeInfoPage(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export interface ApplianceGroup {
  section: string;
  items: Appliance[];
}

const SECTION_LABEL: Record<string, string> = { system: "System", turnkeylinux: "TurnKey Linux", mail: "Mail" };
export const sectionLabel = (s: string): string => SECTION_LABEL[s] ?? s.charAt(0).toUpperCase() + s.slice(1);

/** amd64 (what nearly every Proxmox host runs) before other architectures of the same image. */
const archRank = (a: Appliance) => (!a.architecture || a.architecture === "amd64" ? 0 : 1);

const sectionRank = (s: string) => (s === "system" ? 0 : s === "turnkeylinux" ? 1 : 2);

/** Display name: the headline without Proxmox's "LXC default image for" boilerplate
 *  ("LXC default image for alpine 3.23 (20261105)" -> "Alpine 3.23 (20261105)"). */
export function applianceTitle(a: Appliance): string {
  const h = (a.headline ?? "").replace(/^LXC default image for\s+/i, "").trim();
  if (!h) return applianceName(a);
  return h.charAt(0).toUpperCase() + h.slice(1);
}

/** "debian-13-standard_13.1-2_amd64.tar.zst" -> "debian-13-standard". */
export const applianceName = (a: Appliance): string => a.package ?? a.template.replace(/_.*$/, "");

/** Filter by free text (template, headline, description, OS, version, section) and group
 *  by section: System first, then TurnKey Linux, then the rest by name. Inside a group:
 *  by name, newest version first, amd64 before other architectures. */
export function groupAppliances(list: readonly Appliance[], q = ""): ApplianceGroup[] {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<string, Appliance[]>();
  for (const a of list) {
    if (!a?.template) continue;
    if (terms.length > 0) {
      const hay = [a.template, a.headline, a.description, a.os, a.version, a.section, a.package, a.architecture]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      if (!terms.every((t) => hay.includes(t))) continue;
    }
    const section = a.section || "other";
    const g = groups.get(section);
    if (g) g.push(a);
    else groups.set(section, [a]);
  }
  const byName = (a: Appliance, b: Appliance) =>
    applianceName(a).localeCompare(applianceName(b), undefined, { numeric: true }) ||
    (b.version ?? "").localeCompare(a.version ?? "", undefined, { numeric: true }) ||
    archRank(a) - archRank(b) ||
    a.template.localeCompare(b.template);
  return [...groups.entries()]
    .map(([section, items]) => ({ section, items: items.sort(byName) }))
    .sort((a, b) => sectionRank(a.section) - sectionRank(b.section) || a.section.localeCompare(b.section));
}

/** File names of the templates already on a storage, from its content list. */
export function templatesOnStorage(volids: readonly { volid: string; content?: string }[]): Set<string> {
  const out = new Set<string>();
  for (const v of volids) {
    if (v.content !== undefined && v.content !== "vztmpl") continue;
    const i = v.volid.indexOf(":");
    const path = v.volid.slice(i + 1);
    out.add(path.slice(path.lastIndexOf("/") + 1));
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Common ISO images
// ---------------------------------------------------------------------------------------

export interface IsoPreset {
  id: string;
  name: string;
  /** Version shown in the list; the URL points at exactly this one. */
  version: string;
  url: string;
  /** Official page listing the checksums for that file. Never copied into the app. */
  checksumsUrl: string;
  algorithm: ChecksumAlgorithm;
  /** Where newer versions are listed. */
  releasesUrl: string;
  note: string;
}

/** Official download URLs, checked in November 2026. A newer point release replaces the
 *  file at some of these mirrors, so the form queries the URL before downloading and
 *  points at the release page when it is gone. Checksums are deliberately NOT included:
 *  the user copies them from the official page. */
export const ISO_PRESETS: readonly IsoPreset[] = [
  {
    id: "debian",
    name: "Debian netinst",
    version: "13.7.0",
    url: "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/debian-13.7.0-amd64-netinst.iso",
    checksumsUrl: "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/SHA512SUMS",
    algorithm: "sha512",
    releasesUrl: "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/",
    note: "Small installer, fetches packages from the network",
  },
  {
    id: "ubuntu",
    name: "Ubuntu Server LTS",
    version: "26.04.1",
    url: "https://releases.ubuntu.com/26.04/ubuntu-26.04.1-live-server-amd64.iso",
    checksumsUrl: "https://releases.ubuntu.com/26.04/SHA256SUMS",
    algorithm: "sha256",
    releasesUrl: "https://releases.ubuntu.com/26.04/",
    note: "Long-term support server installer",
  },
  {
    id: "pbs",
    name: "Proxmox Backup Server",
    version: "4.2-1",
    url: "https://enterprise.proxmox.com/iso/proxmox-backup-server_4.2-1.iso",
    checksumsUrl: "https://enterprise.proxmox.com/iso/SHA256SUMS",
    algorithm: "sha256",
    releasesUrl: "https://www.proxmox.com/en/downloads/proxmox-backup-server",
    note: "Backup server for your guests",
  },
  {
    id: "alpine",
    name: "Alpine Linux virt",
    version: "3.24.4",
    url: "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-virt-3.24.4-x86_64.iso",
    checksumsUrl: "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/x86_64/alpine-virt-3.24.4-x86_64.iso.sha256",
    algorithm: "sha256",
    releasesUrl: "https://alpinelinux.org/downloads/",
    note: "Tiny (about 70 MB), made for virtual machines",
  },
];
