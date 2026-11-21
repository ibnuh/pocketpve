/** Storage library: the appliance index, downloads from a URL, OCI image pulls and the
 *  permission lookup that gates them. Nothing is fetched: a "download" is a task whose log
 *  counts up like wget and whose end adds the file to the storage. */
import { normalizeFilename } from "../lib/downloads.ts";
import { GiB, MiB, hashUnit, nodeOf } from "./extras-util.ts";
import type { DemoStorage, DemoVolume } from "./model.ts";
import { HttpError, bool, str } from "./router.ts";
import type { Ctx, Router } from "./router.ts";

const APPLIANCES = [
  { section: "system", package: "debian-13-standard", os: "debian-13", version: "13.1-2", template: "debian-13-standard_13.1-2_amd64.tar.zst", headline: "Debian 13 (standard)", description: "A small Debian Trixie system including all standard packages.", size: 128 },
  { section: "system", package: "debian-12-standard", os: "debian-12", version: "12.12-1", template: "debian-12-standard_12.12-1_amd64.tar.zst", headline: "Debian 12 (standard)", description: "A small Debian Bookworm system including all standard packages.", size: 120 },
  { section: "system", package: "ubuntu-24.04-standard", os: "ubuntu-24.04", version: "24.04-2", template: "ubuntu-24.04-standard_24.04-2_amd64.tar.zst", headline: "Ubuntu 24.04 (standard)", description: "A small Ubuntu 24.04 Noble Numbat system including all standard packages.", size: 141 },
  { section: "system", package: "ubuntu-25.04-standard", os: "ubuntu-25.04", version: "25.04-1.1", template: "ubuntu-25.04-standard_25.04-1.1_amd64.tar.zst", headline: "Ubuntu 25.04 (standard)", description: "A small Ubuntu 25.04 Plucky Puffin system including all standard packages.", size: 150 },
  { section: "system", package: "alpine-3.22-default", os: "alpine-3.22", version: "20250617", template: "alpine-3.22-default_20250617_amd64.tar.xz", headline: "LXC default image for alpine 3.22 (20250617)", description: "LXC default image for alpine 3.22 (20250617)", size: 3 },
  { section: "system", package: "archlinux-base", os: "archlinux", version: "20250705-1", template: "archlinux-base_20250705-1_amd64.tar.zst", headline: "LXC default image for archlinux (20250705)", description: "LXC default image for archlinux (20250705)", size: 170 },
  { section: "system", package: "fedora-42-default", os: "fedora-42", version: "20250428", template: "fedora-42-default_20250428_amd64.tar.xz", headline: "LXC default image for fedora 42 (20250428)", description: "LXC default image for fedora 42 (20250428)", size: 92 },
  { section: "system", package: "rockylinux-9-default", os: "rockylinux-9", version: "20240912", template: "rockylinux-9-default_20240912_amd64.tar.xz", headline: "LXC default image for rockylinux 9 (20240912)", description: "LXC default image for rockylinux 9 (20240912)", size: 98 },
  { section: "turnkeylinux", package: "debian-12-turnkey-nextcloud", os: "debian-12", version: "18.2-1", template: "debian-12-turnkey-nextcloud_18.2-1_amd64.tar.gz", headline: "TurnKey Nextcloud", description: "Store, sync and share your files.", size: 412 },
  { section: "turnkeylinux", package: "debian-12-turnkey-wordpress", os: "debian-12", version: "18.1-1", template: "debian-12-turnkey-wordpress_18.1-1_amd64.tar.gz", headline: "TurnKey WordPress", description: "Blog publishing platform.", size: 344 },
  { section: "turnkeylinux", package: "debian-12-turnkey-gitea", os: "debian-12", version: "18.0-1", template: "debian-12-turnkey-gitea_18.0-1_amd64.tar.gz", headline: "TurnKey Gitea", description: "Self-hosted Git service.", size: 301 },
  { section: "mail", package: "proxmox-mailgateway-9.0-standard", os: "debian-13", version: "9.0-1", template: "proxmox-mailgateway-9.0-standard_9.0-1_amd64.tar.zst", headline: "Proxmox Mailgateway 9.0", description: "Proxmox Mailgateway 9.0 container image.", size: 520 },
];

function storageOn(c: Ctx, name: string, content: string): DemoStorage {
  const node = nodeOf(c);
  const st = c.host.storages.find((s) => s.storage === name && s.nodes.includes(node.node));
  if (!st) throw new HttpError(500, `storage '${name}' does not exist`);
  if (!st.content.split(",").includes(content)) throw new HttpError(500, `storage '${name}' does not support content-type '${content}'`);
  if (["rbd", "lvmthin", "lvm", "zfspool"].includes(st.plugintype)) throw new HttpError(500, `storage '${name}' is not a file based storage`);
  return st;
}

function fmt(bytes: number): string {
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(1)}G`;
  return `${Math.max(1, Math.round(bytes / MiB))}M`;
}

/** wget --progress=dot:giga lines, 5 % apart (the task pill reads the last percentage). */
function wgetLog(url: string, file: string, size: number): string[] {
  const host = /^https?:\/\/([^/]+)/.exec(url)?.[1] ?? "example.org";
  const lines = [
    `downloading ${url} to ${file}`,
    `--${new Date().toISOString().slice(0, 19).replace("T", " ")}--  ${url}`,
    `Resolving ${host} (${host})... 192.0.2.80`,
    `Connecting to ${host} (${host})|192.0.2.80|:443... connected.`,
    "HTTP request sent, awaiting response... 200 OK",
    `Length: ${size} (${fmt(size)}) [application/octet-stream]`,
    `Saving to: '${file}.tmp_dwnl.${Math.floor(hashUnit(size) * 900000) + 100000}'`,
  ];
  const chunk = Math.max(1, Math.round(size / 1024 / 20));
  for (let p = 5; p <= 100; p += 5) {
    const k = Math.round((chunk * p) / 5);
    lines.push(`${String(k).padStart(7)}K ........ ........ ........ ........ ${String(p).padStart(3)}% ${(40 + hashUnit(p, size) * 60).toFixed(1)}M ${Math.max(0, Math.round((100 - p) / 12))}s`);
  }
  lines.push(`'${file}' saved [${size}/${size}]`, `download of '${url}' to '${file}' finished`);
  return lines;
}

const volumeFor = (storage: string, content: "iso" | "vztmpl" | "import", file: string, size: number): DemoVolume => ({
  volid: `${storage}:${content}/${file}`,
  content,
  size,
  ctime: 0,
  format: content === "iso" ? "iso" : file.endsWith(".tar") ? "tar" : file.replace(/^.*\.tar\./, "t").replace(/^.*\./, ""),
});

/** Seconds of "download" for a size: quick enough for a demo, slow enough to see the bar. */
const durationFor = (size: number) => Math.round(5000 + Math.min(1, size / (4 * GiB)) * 7000);

export function registerLibrary(r: Router): void {
  r.get("pve/nodes/:node/aplinfo", (c) => {
    nodeOf(c);
    return APPLIANCES.map(({ size, ...a }) => ({
      ...a,
      type: "lxc",
      architecture: "amd64",
      location: `http://download.proxmox.com/images/${a.section}/${a.template}`,
      source: a.section === "turnkeylinux" ? "https://releases.turnkeylinux.org/pve" : "http://download.proxmox.com/images",
      maintainer: a.section === "turnkeylinux" ? "TurnKey Linux <maintainers@example.org>" : "Proxmox Support Team <support@example.org>",
      infopage: a.section === "turnkeylinux" ? "https://www.turnkeylinux.org/" : "https://linuxcontainers.org",
      sha512sum: `${(size * 7919).toString(16)}`.padEnd(128, "0"),
      size: size * MiB,
    }));
  });
  r.post("pve/nodes/:node/aplinfo", (c) => {
    const n = nodeOf(c);
    const template = str(c.body.template) ?? "";
    const a = APPLIANCES.find((x) => x.template === template);
    if (!a) throw new HttpError(400, "Parameter verification failed.", { template: `no such template '${template}'` });
    const st = storageOn(c, str(c.body.storage) ?? "", "vztmpl");
    const size = a.size * MiB;
    const url = `http://download.proxmox.com/images/${a.section}/${a.template}`;
    return c.server.startTask(c.host, {
      node: n.node,
      type: "download",
      id: a.template,
      duration: durationFor(size),
      log: [...wgetLog(url, `/var/lib/vz/template/cache/${a.template}`, size), "calculating checksum...OK, checksum verified"],
      effect: { k: "download", storage: st.storage, volume: volumeFor(st.storage, "vztmpl", a.template, size) },
    });
  });

  r.get("pve/nodes/:node/query-url-metadata", (c) => {
    nodeOf(c);
    const url = c.q.get("url") ?? "";
    if (!/^https?:\/\/[^/\s]+/.test(url)) throw new HttpError(400, "Parameter verification failed.", { url: "value does not match the regex pattern" });
    const name = decodeURIComponent(url.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/^.*\//, "")) || "index.html";
    if (/(^|\.)invalid(\/|:|$)|\/404/.test(url)) throw new HttpError(500, "invalid server response: '404 Not Found'");
    const ext = name.split(".").pop()?.toLowerCase() ?? "";
    const size = Math.round((ext === "iso" ? 0.6 + hashUnit(url.length, 3) * 2.5 : ext === "qcow2" || ext === "img" ? 0.3 + hashUnit(url.length) : 0.05 + hashUnit(url.length) * 0.2) * GiB);
    const mimetype = ext === "iso" ? "application/x-iso9660-image" : ext === "zst" || ext === "xz" || ext === "gz" ? "application/octet-stream" : "application/octet-stream";
    return { filename: name, size, mimetype };
  });

  r.post("pve/nodes/:node/storage/:storage/download-url", (c) => {
    const n = nodeOf(c);
    const url = str(c.body.url) ?? "";
    if (!/^https?:\/\//.test(url)) throw new HttpError(400, "Parameter verification failed.", { url: "value does not match the regex pattern" });
    const content = str(c.body.content) as "iso" | "vztmpl" | "import" | undefined;
    if (content !== "iso" && content !== "vztmpl" && content !== "import") throw new HttpError(400, "Parameter verification failed.", { content: "value must be one of iso, vztmpl, import" });
    const st = storageOn(c, c.p.storage!, content);
    const file = normalizeFilename(str(c.body.filename) ?? "");
    const ok = content === "iso" ? /\.(iso|img)$/.test(file) : content === "vztmpl" ? /\.tar(\.(gz|xz|zst|bz2))?$/.test(file) : /\.(ova|qcow2|raw|vmdk)$/.test(file);
    if (!ok) throw new HttpError(400, "Parameter verification failed.", { filename: "wrong file extension" });
    const size = Math.round((content === "iso" ? 0.6 + hashUnit(file.length, url.length) * 2.5 : 0.1 + hashUnit(file.length) * 0.4) * GiB);
    const dir = content === "iso" ? "/var/lib/vz/template/iso" : content === "vztmpl" ? "/var/lib/vz/template/cache" : "/var/lib/vz/import";
    const log = wgetLog(url, `${dir}/${file}`, size);
    if (str(c.body.checksum)) log.push(`calculating checksum of '${dir}/${file}'...`, "OK, checksum verified");
    if (str(c.body.compression)) log.push(`decompressing ${dir}/${file}.${String(c.body.compression)} to ${dir}/${file}`);
    void bool;
    return c.server.startTask(c.host, {
      node: n.node,
      type: "download",
      id: file,
      duration: durationFor(size),
      log,
      effect: { k: "download", storage: st.storage, volume: volumeFor(st.storage, content, file, size) },
    });
  });

  r.post("pve/nodes/:node/storage/:storage/oci-registry-pull", (c) => {
    const n = nodeOf(c);
    const reference = str(c.body.reference) ?? "";
    if (!/^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9._/-]+:[A-Za-z0-9._-]+$/.test(reference)) throw new HttpError(400, "Parameter verification failed.", { reference: "value does not match the regex pattern" });
    const st = storageOn(c, c.p.storage!, "vztmpl");
    const file = `${normalizeFilename(str(c.body.filename) ?? reference)}.tar`;
    const volid = `${st.storage}:vztmpl/${file}`;
    if (st.volumes.some((v) => v.volid === volid)) throw new HttpError(500, `refusing to override existing file '/var/lib/vz/template/cache/${file}'`);
    const size = Math.round((0.004 + hashUnit(reference.length, 9) * 0.25) * GiB);
    const blobs = 2 + Math.floor(hashUnit(reference.length) * 4);
    const log = [`/usr/bin/skopeo copy docker://${reference} oci-archive:/var/lib/vz/template/cache/${file}`, "Getting image source signatures"];
    for (let i = 0; i < blobs; i++) log.push(`Copying blob sha256:${Math.floor(hashUnit(i, reference.length) * 2 ** 48).toString(16).padStart(12, "0")}${"0".repeat(52)}`);
    log.push(`Copying config sha256:${Math.floor(hashUnit(99, reference.length) * 2 ** 48).toString(16).padStart(12, "0")}${"0".repeat(52)}`, "Writing manifest to image destination");
    return c.server.startTask(c.host, {
      node: n.node,
      type: "ociregistrypull",
      id: file,
      duration: 4000 + blobs * 700,
      log,
      effect: { k: "download", storage: st.storage, volume: volumeFor(st.storage, "vztmpl", file, size) },
    });
  });

  r.get("pve/access/permissions", (c) => {
    const path = c.q.get("path") ?? "/";
    const all = {
      "Datastore.Allocate": 1,
      "Datastore.AllocateSpace": 1,
      "Datastore.AllocateTemplate": 1,
      "Datastore.Audit": 1,
      "Sys.Audit": 1,
      "Sys.Modify": 1,
      "Sys.AccessNetwork": 1,
      "Sys.PowerMgmt": 1,
      "Sys.Console": 1,
      "VM.Allocate": 1,
      "VM.Audit": 1,
      "VM.PowerMgmt": 1,
      "VM.Snapshot": 1,
      "VM.Backup": 1,
      "VM.Config.Disk": 1,
      "VM.Config.Memory": 1,
      "VM.Config.CPU": 1,
    };
    return { [path]: all };
  });
}
