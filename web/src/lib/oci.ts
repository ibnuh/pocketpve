/** OCI (Docker) images as container templates, PVE 9:
 *  `POST nodes/{node}/storage/{storage}/oci-registry-pull { reference, filename? }` runs
 *  `skopeo copy docker://<reference> oci-archive:<dir>/<name>.tar` in a task of type
 *  `ociregistrypull`. Pure helpers only; the rules mirror pve-storage 9.2
 *  (API2/Storage/Status.pm) and pve-container (LXC/Create.pm). */
import { FILENAME_MAX, normalizeFilename } from "./downloads.ts";

/** PVE's own `reference` pattern, verbatim: optional registry host[:port]/, a lowercase
 *  repository path, and a tag that is REQUIRED (no digests). */
export const PVE_REFERENCE_PATTERN = new RegExp(
  "^(?:(?:[a-zA-Z\\d]|[a-zA-Z\\d][a-zA-Z\\d-]*[a-zA-Z\\d])" +
    "(?:\\.(?:[a-zA-Z\\d]|[a-zA-Z\\d][a-zA-Z\\d-]*[a-zA-Z\\d]))*(?::\\d+)?/)?[a-z\\d]+" +
    "(?:(?:[._]|__|[-]*)[a-z\\d]+)*(?:/[a-z\\d]+(?:(?:[._]|__|[-]*)[a-z\\d]+)*)*" +
    ":\\w[\\w.-]{0,127}$",
);

const DOCKER_HUB = "docker.io";
const HOST_PART = /^(?:[a-zA-Z\d]|[a-zA-Z\d][a-zA-Z\d-]*[a-zA-Z\d])(?:\.(?:[a-zA-Z\d]|[a-zA-Z\d][a-zA-Z\d-]*[a-zA-Z\d]))*(?::\d+)?$/;
const PATH_COMPONENT = /^[a-z\d]+(?:(?:[._]|__|-*)[a-z\d]+)*$/;
const TAG = /^\w[\w.-]{0,127}$/;

export interface OciReference {
  /** "docker.io", "ghcr.io", "registry.example.com:5000". */
  registry: string;
  /** "library/alpine", "owner/image". */
  repository: string;
  tag: string;
  /** Fully qualified, what is sent to PVE: "docker.io/library/alpine:latest". */
  full: string;
}

export type OciParse = { ok: true; ref: OciReference } | { ok: false; error: string };

/** Docker's rule: the first path component is a registry when it has a dot or a port, or
 *  is "localhost"; otherwise the image is on Docker Hub. */
const looksLikeRegistry = (c: string) => c.includes(".") || c.includes(":") || c === "localhost";

/** Parses an image reference the way docker/skopeo read it, then checks it against PVE's
 *  pattern. Short Docker Hub names are expanded ("alpine:3.22" ->
 *  "docker.io/library/alpine:3.22"). A missing tag is an error (PVE needs one) unless
 *  `defaultTag` is given. */
export function parseOciReference(input: string, opts: { defaultTag?: string } = {}): OciParse {
  let s = input.trim();
  if (s === "") return { ok: false, error: "Enter an image reference" };
  s = s.replace(/^docker:\/\//i, "");
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(s)) return { ok: false, error: "Leave out the scheme (https://): enter registry/name:tag" };
  if (/\s/.test(s)) return { ok: false, error: "A reference has no spaces" };
  if (s.includes("@")) return { ok: false, error: "Digests (@sha256:…) are not supported by Proxmox: use a tag such as :latest" };

  const parts = s.split("/");
  if (parts.some((p) => p === "")) return { ok: false, error: "Empty path component (check the slashes)" };

  let registry = DOCKER_HUB;
  if (parts.length > 1 && looksLikeRegistry(parts[0]!)) {
    registry = parts.shift()!;
    if (!HOST_PART.test(registry)) return { ok: false, error: `“${registry}” is not a valid registry host` };
  }

  // The tag is after the last colon of the last component.
  let last = parts[parts.length - 1]!;
  let tag: string | undefined;
  const colon = last.lastIndexOf(":");
  if (colon >= 0) {
    tag = last.slice(colon + 1);
    last = last.slice(0, colon);
    parts[parts.length - 1] = last;
    if (tag === "") return { ok: false, error: "Empty tag after “:”" };
  }
  for (const p of parts) {
    if (p.includes(":")) return { ok: false, error: "Only one tag, at the end" };
    if (p !== p.toLowerCase()) return { ok: false, error: "Image names are lowercase" };
    if (!PATH_COMPONENT.test(p)) return { ok: false, error: `“${p}” is not a valid name: use a-z, 0-9 and single . _ or - between them` };
  }

  if (tag === undefined) {
    if (!opts.defaultTag) return { ok: false, error: "Add a tag, for example :latest (Proxmox needs one)" };
    tag = opts.defaultTag;
  }
  if (!TAG.test(tag)) return { ok: false, error: "A tag is letters, digits, _ . - (at most 128, not starting with . or -)" };

  if (registry === DOCKER_HUB && parts.length === 1) parts.unshift("library");
  const repository = parts.join("/");
  const full = `${registry}/${repository}:${tag}`;
  if (!PVE_REFERENCE_PATTERN.test(full)) return { ok: false, error: "Proxmox does not accept this reference" };
  return { ok: true, ref: { registry, repository, tag, full } };
}

/** The base name PVE derives when no filename is sent: the reference normalized (only the
 *  part after the last slash, ":" -> "_"). "docker.io/library/alpine:latest" -> "alpine_latest". */
export const defaultOciName = (ref: OciReference): string => normalizeFilename(ref.full);

export interface OciFilenameCheck {
  /** What to send as `filename` (without .tar; PVE appends it). */
  base: string;
  /** The file PVE will create: base + ".tar". */
  file: string;
  error?: string;
}

/** Checks the name the user typed for the pulled archive. PVE normalizes it and always
 *  appends ".tar", so a typed ".tar" is dropped to avoid "x.tar.tar". */
export function validateOciFilename(name: string): OciFilenameCheck {
  const trimmed = name.trim().replace(/\.tar$/i, "");
  const base = normalizeFilename(trimmed);
  const file = `${base}.tar`;
  if (trimmed === "") return { base, file, error: "Enter a file name" };
  if (/[/\\]/.test(trimmed)) return { base, file, error: "The file name cannot contain / or \\" };
  if (trimmed.length > FILENAME_MAX - 4) return { base, file, error: `At most ${FILENAME_MAX - 4} characters` };
  if (base.startsWith(".")) return { base, file, error: "The file name cannot start with a dot" };
  return { base, file };
}

/** Whether a container template volume is (most likely) a pulled OCI image. PVE keeps both
 *  kinds in `vztmpl` and does not say which is which: pulled images are always an
 *  uncompressed `.tar` (format "tar"), while the appliance templates are compressed. PVE
 *  itself looks inside the tar (oci-layout, index.json, blobs/) when creating the
 *  container; a hand-made uncompressed rootfs tar would show as OCI here. */
export function isOciTemplate(v: { volid: string; content?: string; format?: string }): boolean {
  if (v.content !== undefined && v.content !== "vztmpl") return false;
  if (v.format !== undefined) return v.format === "tar";
  return /\.tar$/i.test(v.volid);
}

/** Display name of a pulled image: "local:vztmpl/alpine_latest.tar" -> "alpine_latest". */
export function ociTemplateName(volid: string): string {
  const path = volid.slice(volid.indexOf(":") + 1);
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.tar$/i, "");
}

export interface OciPreset {
  id: string;
  name: string;
  reference: string;
  note: string;
}

/** Official Docker Hub images. Tags move; the reference pulls whatever they point at. */
export const OCI_PRESETS: readonly OciPreset[] = [
  { id: "alpine", name: "Alpine", reference: "docker.io/library/alpine:latest", note: "About 4 MB. A shell and apk; a good first test." },
  { id: "debian", name: "Debian", reference: "docker.io/library/debian:stable-slim", note: "About 30 MB. Minimal Debian userland with apt." },
  { id: "ubuntu", name: "Ubuntu", reference: "docker.io/library/ubuntu:latest", note: "About 30 MB. Minimal Ubuntu LTS userland with apt." },
  { id: "nginx", name: "nginx", reference: "docker.io/library/nginx:alpine", note: "About 20 MB. Starts nginx as its entrypoint and serves on port 80." },
];
