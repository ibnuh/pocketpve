import { describe, expect, it } from "vitest";
import {
  DEFAULT_NET,
  bridgesOf,
  cidrError,
  cloneBody,
  cloneDisks,
  credentialErrors,
  ctBody,
  ctNet0,
  diskSizeError,
  disksBytes,
  dnsNameError,
  gatewayError,
  linkedCloneBlock,
  netErrors,
  roomiestStorage,
  sshKeysError,
  storagesFor,
  vmBody, templateLabel, templateOptions
} from "./create.ts";
import { isIpv6 } from "../../lib/firewall-edit.ts";
import { ipText } from "./netconfig.ts";
import type { CtForm, VmForm } from "./create.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3x me@phone";

describe("validation", () => {
  it("checks names like PVE's dns-name", () => {
    expect(dnsNameError("", true)).toMatch(/Enter/);
    expect(dnsNameError("", false)).toBeUndefined();
    expect(dnsNameError("web-01.lan", true)).toBeUndefined();
    expect(dnsNameError("-web", true)).toMatch(/dash/);
    expect(dnsNameError("web_01", true)).toMatch(/Letters/);
  });

  it("checks addresses with a prefix and gateways", () => {
    expect(cidrError("192.168.1.20/24", 4)).toBeUndefined();
    expect(cidrError("192.168.1.20", 4)).toMatch(/prefix/);
    expect(cidrError("192.168.1.256/24", 4)).toMatch(/prefix/);
    expect(cidrError("10.0.0.1/33", 4)).toMatch(/prefix/);
    expect(cidrError("2001:db8::20/64", 6)).toBeUndefined();
    expect(cidrError("2001:db8::20/129", 6)).toMatch(/prefix/);
    expect(cidrError("2001:db8::20/64", 4)).toMatch(/prefix/);
    expect(gatewayError("", 4)).toBeUndefined();
    expect(gatewayError("192.168.1.1", 4)).toBeUndefined();
    expect(gatewayError("fe80::1", 4)).toMatch(/IPv4/);
    expect(isIpv6("fe80::1")).toBe(true);
    expect(isIpv6("1:2:3:4:5:6:7:8")).toBe(true);
    expect(isIpv6("1::2::3")).toBe(false);
    expect(isIpv6("12345::1")).toBe(false);
    for (const bad of ["1:::2", ":::", "fd00:::1", ":1::2", "1::2:", "2001:db8::1:", "1:2:3:4:5:6:7:8:", ":1:2:3:4:5:6:7:8"]) expect(isIpv6(bad), bad).toBe(false);
  });

  it("judges every step of typing an IPv6 address", () => {
    const full = "2001:db8::1:2";
    const valid = ["2001:db8::", "2001:db8::1", "2001:db8::1:2"];
    for (let n = 1; n <= full.length; n++) {
      const typed = full.slice(0, n);
      expect(isIpv6(typed), typed).toBe(valid.includes(typed));
    }
  });

  it("wants a password, an SSH key or both", () => {
    expect(credentialErrors("", "", "")).toEqual({ password: expect.stringMatching(/password, an SSH key/) });
    expect(credentialErrors("", "", KEY)).toEqual({});
    expect(credentialErrors("abcd", "abcd", "")).toEqual({ password: expect.stringMatching(/5/) });
    expect(credentialErrors("abcde", "abcdx", "")).toEqual({ confirm: expect.stringMatching(/match/) });
    expect(credentialErrors("abcde", "abcde", "")).toEqual({});
    expect(credentialErrors("abcde", "abcde", "not a key")).toEqual({ keys: expect.stringMatching(/SSH/) });
    expect(sshKeysError(`${KEY}\n\n# comment\necdsa-sha2-nistp256 AAAAE2Vj x`)).toBeUndefined();
    expect(sshKeysError(`${KEY}\nnope`)).toMatch(/Line 2/);
  });

  it("checks disk sizes", () => {
    expect(diskSizeError(8)).toBeUndefined();
    expect(diskSizeError(0)).toMatch(/1 GiB/);
    expect(diskSizeError(1.5)).toMatch(/1 GiB/);
    expect(diskSizeError(70000)).toMatch(/64 TiB/);
  });

  it("checks static network settings only when static", () => {
    expect(netErrors(DEFAULT_NET)).toEqual({});
    expect(netErrors({ ...DEFAULT_NET, bridge: "" })).toEqual({ bridge: expect.any(String) });
    expect(netErrors({ ...DEFAULT_NET, ip4: "static", address4: "10.0.0.5", gateway4: "x" })).toEqual({
      address4: expect.any(String),
      gateway4: expect.any(String),
    });
    expect(netErrors({ ...DEFAULT_NET, ip6: "static", address6: "2001:db8::5/64" })).toEqual({});
  });
});

describe("storages and bridges", () => {
  const storages = [
    { storage: "local", type: "dir", content: "vztmpl,iso,backup", avail: 27e9 },
    { storage: "local-lvm", type: "lvmthin", content: "images,rootdir", avail: 20e9 },
    { storage: "big", type: "zfspool", content: "images,rootdir", avail: 900e9, active: 0 as const },
    { storage: "nfs", type: "nfs", content: "images", avail: 500e9 },
  ];
  it("lists active storages by content and picks the roomiest", () => {
    expect(storagesFor(storages, "rootdir").map((s) => s.storage)).toEqual(["local-lvm"]);
    expect(storagesFor(storages, "images").map((s) => s.storage)).toEqual(["local-lvm", "nfs"]);
    expect(roomiestStorage(storagesFor(storages, "images"))).toBe("nfs");
    expect(roomiestStorage([])).toBe("");
  });
  it("lists bridges with vmbr0 first", () => {
    expect(
      bridgesOf([
        { iface: "vmbr10", type: "bridge" },
        { iface: "nic0", type: "eth" },
        { iface: "vmbr0", type: "bridge" },
        { iface: "vmbr2", type: "OVSBridge" },
      ]),
    ).toEqual(["vmbr0", "vmbr2", "vmbr10"]);
  });
});

describe("container body", () => {
  const form: CtForm = {
    vmid: 9002,
    ostemplate: "local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst",
    hostname: " ct-test ",
    password: "secret1",
    sshKeys: `${KEY}\n\n`,
    unprivileged: true,
    nesting: true,
    cores: 1,
    memory: 512,
    swap: 512,
    storage: "local-lvm",
    diskGiB: 2,
    net: DEFAULT_NET,
    start: true,
  };
  it("builds the request PVE's wizard would send", () => {
    expect(ctBody(form)).toEqual({
      vmid: 9002,
      ostemplate: form.ostemplate,
      hostname: "ct-test",
      password: "secret1",
      "ssh-public-keys": KEY,
      unprivileged: 1,
      features: "nesting=1",
      cores: 1,
      memory: 512,
      swap: 512,
      rootfs: "local-lvm:2",
      net0: "name=eth0,bridge=vmbr0,ip=dhcp,firewall=1",
      start: 1,
    });
  });
  it("never sends an empty password or key list", () => {
    const body = ctBody({ ...form, password: "", sshKeys: "", start: false, nesting: false, unprivileged: false });
    expect(body).not.toHaveProperty("password");
    expect(body).not.toHaveProperty("ssh-public-keys");
    expect(body).not.toHaveProperty("start");
    expect(body).not.toHaveProperty("features");
    expect(body.unprivileged).toBe(0);
  });
  it("writes static and IPv6 settings into net0", () => {
    const net = { ...DEFAULT_NET, ip4: "static" as const, address4: "10.0.0.5/24", gateway4: "10.0.0.1", ip6: "static" as const, address6: "2001:db8::5/64", gateway6: "2001:db8::1", firewall: false };
    expect(ctNet0(net)).toBe("name=eth0,bridge=vmbr0,ip=10.0.0.5/24,gw=10.0.0.1,ip6=2001:db8::5/64,gw6=2001:db8::1");
    expect(ctNet0({ ...DEFAULT_NET, ip4: "none", ip6: "auto" })).toBe("name=eth0,bridge=vmbr0,ip6=auto,firewall=1");
    expect(ipText(net, 4)).toBe("10.0.0.5/24 via 10.0.0.1");
    expect(ipText({ ...DEFAULT_NET, ip6: "auto" }, 6)).toBe("SLAAC");
  });
});

describe("VM body", () => {
  const form: VmForm = {
    vmid: 9003,
    name: "vm-test",
    iso: "",
    ostype: "l26",
    bios: "seabios",
    cores: 2,
    memory: 2048,
    storage: "local-lvm",
    diskGiB: 8,
    bridge: "vmbr0",
    firewall: true,
    agent: true,
    start: false,
  };
  it("builds a q35, virtio-scsi-single VM without a CD drive when there is no ISO", () => {
    expect(vmBody(form)).toEqual({
      vmid: 9003,
      name: "vm-test",
      ostype: "l26",
      machine: "q35",
      bios: "seabios",
      cpu: "x86-64-v2-AES",
      sockets: 1,
      cores: 2,
      memory: 2048,
      scsihw: "virtio-scsi-single",
      scsi0: "local-lvm:8,iothread=1",
      net0: "virtio,bridge=vmbr0,firewall=1",
      agent: "enabled=1",
      boot: "order=scsi0;net0",
    });
  });
  it("adds the ISO, an EFI disk for OVMF and a TPM for Windows 11", () => {
    const body = vmBody({ ...form, iso: "local:iso/debian.iso", bios: "ovmf", ostype: "win11", start: true, name: "" });
    expect(body.ide2).toBe("local:iso/debian.iso,media=cdrom");
    expect(body.boot).toBe("order=scsi0;ide2;net0");
    expect(body.efidisk0).toBe("local-lvm:1,efitype=4m,pre-enrolled-keys=1");
    expect(body.tpmstate0).toBe("local-lvm:1,version=v2.0");
    expect(body.start).toBe(1);
    expect(body).not.toHaveProperty("name");
    expect(vmBody({ ...form, bios: "ovmf" })).not.toHaveProperty("tpmstate0");
  });
});

describe("clone", () => {
  const storages = [
    { storage: "local", type: "dir" },
    { storage: "local-lvm", type: "lvmthin" },
  ];
  it("finds the disks a clone copies, with their size", () => {
    const disks = cloneDisks("qemu", {
      scsi0: "local-lvm:base-9004-disk-0,iothread=1,size=8G",
      efidisk0: "local-lvm:base-9004-disk-1,efitype=4m,size=4M",
      ide2: "local:iso/x.iso,media=cdrom",
      ide0: "local-lvm:vm-9004-cloudinit,media=cdrom",
      unused0: "local-lvm:vm-9004-disk-9",
      name: "t",
    });
    expect(disks.map((d) => d.key)).toEqual(["scsi0", "efidisk0"]);
    expect(disksBytes(disks)).toBe(8 * 1024 ** 3 + 4 * 1024 ** 2);
    expect(cloneDisks("lxc", { rootfs: "local-lvm:base-9004-disk-0,size=1G", mp0: "/srv,mp=/srv" }).map((d) => d.key)).toEqual(["rootfs"]);
  });
  it("allows a linked clone only of a template on a storage that can share its disks", () => {
    const lvm = cloneDisks("lxc", { rootfs: "local-lvm:base-9004-disk-0,size=1G" });
    const dir = cloneDisks("lxc", { rootfs: "local:9004/base-9004-disk-0.raw,size=1G" });
    expect(linkedCloneBlock("lxc", true, lvm, storages)).toBeUndefined();
    expect(linkedCloneBlock("lxc", false, lvm, storages)).toMatch(/template/);
    expect(linkedCloneBlock("lxc", true, dir, storages)).toMatch(/rootfs is on local \(dir\)/);
    expect(linkedCloneBlock("lxc", true, lvm, undefined)).toMatch(/Checking/);
    const qcow = cloneDisks("qemu", { scsi0: "local:9004/base-9004-disk-0.qcow2,size=8G" });
    expect(linkedCloneBlock("qemu", true, qcow, storages)).toBeUndefined();
    expect(linkedCloneBlock("lxc", true, cloneDisks("lxc", { rootfs: "local:9004/base-9004-disk-0.qcow2,size=1G" }), storages)).toMatch(/cannot/);
  });
  it("sends storage only with a full clone and names the CT by hostname", () => {
    expect(cloneBody({ type: "lxc", newid: 9005, name: "copy", full: false, storage: "local-lvm" })).toEqual({ newid: 9005, full: 0, hostname: "copy" });
    expect(cloneBody({ type: "qemu", newid: 9005, name: " ", full: true, storage: "local-lvm" })).toEqual({ newid: 9005, full: 1, storage: "local-lvm" });
    expect(cloneBody({ type: "qemu", newid: 9005, name: "copy", full: true, storage: "" })).toEqual({ newid: 9005, full: 1, name: "copy" });
  });
});

describe("templateLabel", () => {
  it("reads Proxmox's template names", () => {
    expect(templateLabel("ubuntu-24.04-standard_24.04-2_amd64.tar.zst")).toBe("Ubuntu 24.04 (standard)");
    expect(templateLabel("alpine-3.22-default_20250617_amd64.tar.xz")).toBe("Alpine 3.22 (default)");
    expect(templateLabel("debian-12-turnkey-wordpress_18.2-1_amd64.tar.gz")).toBe("Debian 12 (turnkey wordpress)");
    expect(templateLabel("archlinux-base_20240911-1_amd64.tar.zst")).toBe("Arch Linux (base)");
  });
  it("leaves other files alone", () => {
    expect(templateLabel("nginx_latest.tar")).toBe("nginx_latest.tar");
  });
  it("tells two releases of one template apart", () => {
    const a = "local:vztmpl/debian-13-standard_13.1-1_amd64.tar.zst";
    const b = "local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst";
    expect(templateOptions([a, b]).map((o) => o.label)).toEqual(["local: debian-13-standard_13.1-1_amd64.tar.zst", "local: debian-13-standard_13.1-2_amd64.tar.zst"]);
  });
});
