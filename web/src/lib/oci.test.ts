import { describe, expect, it } from "vitest";
import { downloadAccessBlock } from "./downloads.ts";
import {
  OCI_PRESETS,
  PVE_REFERENCE_PATTERN,
  defaultOciName,
  isOciTemplate,
  ociTemplateName,
  parseOciReference,
  validateOciFilename,
} from "./oci.ts";

const full = (s: string, opts?: { defaultTag?: string }) => {
  const r = parseOciReference(s, opts);
  return r.ok ? r.ref.full : `error: ${r.error}`;
};
const error = (s: string) => {
  const r = parseOciReference(s);
  return r.ok ? undefined : r.error;
};

describe("parseOciReference", () => {
  it("keeps fully qualified references", () => {
    expect(full("docker.io/library/alpine:latest")).toBe("docker.io/library/alpine:latest");
    expect(full("ghcr.io/owner/image:v1.2.3")).toBe("ghcr.io/owner/image:v1.2.3");
    expect(full("registry.example.com:5000/team/app/web:2026-11_rc1")).toBe("registry.example.com:5000/team/app/web:2026-11_rc1");
    expect(full("localhost:5000/app:dev")).toBe("localhost:5000/app:dev");
    expect(full("localhost/app:dev")).toBe("localhost/app:dev");
    expect(full("quay.io/prometheus/node-exporter:v1.9.0")).toBe("quay.io/prometheus/node-exporter:v1.9.0");
  });

  it("expands Docker Hub short names like docker does", () => {
    expect(full("alpine:3.22")).toBe("docker.io/library/alpine:3.22");
    expect(full("nginx:alpine")).toBe("docker.io/library/nginx:alpine");
    expect(full("grafana/grafana:latest")).toBe("docker.io/grafana/grafana:latest");
    expect(full("  docker://alpine:latest  ")).toBe("docker.io/library/alpine:latest");
  });

  it("splits registry, repository and tag", () => {
    const r = parseOciReference("ghcr.io/owner/image:tag");
    expect(r).toEqual({ ok: true, ref: { registry: "ghcr.io", repository: "owner/image", tag: "tag", full: "ghcr.io/owner/image:tag" } });
  });

  it("needs a tag unless a default is given", () => {
    expect(error("alpine")).toMatch(/Add a tag/);
    expect(error("ghcr.io/owner/image")).toMatch(/Add a tag/);
    expect(full("alpine", { defaultTag: "latest" })).toBe("docker.io/library/alpine:latest");
    expect(error("alpine:")).toMatch(/Empty tag/);
  });

  it("refuses what PVE refuses", () => {
    expect(error("")).toMatch(/Enter/);
    expect(error("alpine@sha256:abcdef")).toMatch(/Digests/);
    expect(error("docker.io/library/alpine:latest@sha256:abc")).toMatch(/Digests/);
    expect(error("https://ghcr.io/owner/image:tag")).toMatch(/scheme/);
    expect(error("Alpine:latest")).toMatch(/lowercase/);
    expect(error("ghcr.io/Owner/image:tag")).toMatch(/lowercase/);
    expect(error("alpine:-bad")).toMatch(/tag/);
    expect(error(`alpine:${"a".repeat(129)}`)).toMatch(/tag/);
    expect(error("ghcr.io//image:tag")).toMatch(/Empty path/);
    expect(error("al pine:latest")).toMatch(/spaces/);
    expect(error("-bad-.example/app:1")).toBeDefined();
    expect(error("docker.io/library/_alpine:latest")).toMatch(/not a valid name/);
    expect(error("docker.io/library/alp:ine:latest")).toMatch(/one tag/);
  });

  it("every accepted reference matches PVE's own pattern", () => {
    for (const s of ["alpine:1", "a/b/c/d:x", "my-reg.io:443/a__b/c.d:v_1.0-rc", ...OCI_PRESETS.map((p) => p.reference)]) {
      const r = parseOciReference(s);
      expect(r.ok, s).toBe(true);
      if (r.ok) expect(PVE_REFERENCE_PATTERN.test(r.ref.full)).toBe(true);
    }
  });

  it("presets are fully qualified and unchanged by parsing", () => {
    for (const p of OCI_PRESETS) expect(full(p.reference)).toBe(p.reference);
  });
});

describe("file names", () => {
  it("defaults to what PVE derives from the reference", () => {
    const r = parseOciReference("docker.io/library/alpine:latest");
    expect(r.ok && defaultOciName(r.ref)).toBe("alpine_latest");
    const g = parseOciReference("ghcr.io/owner/my-app:1.2");
    expect(g.ok && defaultOciName(g.ref)).toBe("my-app_1.2");
  });

  it("normalizes like PVE, appends .tar once", () => {
    expect(validateOciFilename("alpine")).toEqual({ base: "alpine", file: "alpine.tar" });
    expect(validateOciFilename("alpine.tar")).toEqual({ base: "alpine", file: "alpine.tar" });
    expect(validateOciFilename("my app:1")).toEqual({ base: "my_app_1", file: "my_app_1.tar" });
    expect(validateOciFilename("").error).toMatch(/Enter/);
    expect(validateOciFilename("a/b").error).toMatch(/cannot contain/);
    expect(validateOciFilename(".hidden").error).toMatch(/dot/);
    expect(validateOciFilename("x".repeat(252)).error).toMatch(/At most/);
    expect(validateOciFilename("x".repeat(251)).error).toBeUndefined();
  });
});

describe("OCI templates on a storage", () => {
  it("tells pulled images from appliance templates", () => {
    expect(isOciTemplate({ volid: "local:vztmpl/alpine_latest.tar", content: "vztmpl", format: "tar" })).toBe(true);
    expect(isOciTemplate({ volid: "local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst", content: "vztmpl", format: "tzst" })).toBe(false);
    expect(isOciTemplate({ volid: "local:vztmpl/alpine_latest.tar" })).toBe(true);
    expect(isOciTemplate({ volid: "local:iso/x.tar", content: "iso" })).toBe(false);
  });

  it("names them without the extension", () => {
    expect(ociTemplateName("local:vztmpl/alpine_latest.tar")).toBe("alpine_latest");
    expect(ociTemplateName("nas:vztmpl/nginx_alpine.tar")).toBe("nginx_alpine");
  });
});

describe("pull privileges", () => {
  const storage = { "Datastore.AllocateTemplate": 1 };
  it("needs AllocateTemplate on the storage and Sys.AccessNetwork on the node", () => {
    expect(downloadAccessBlock("oci", { node: { "Sys.AccessNetwork": 1 }, storage }, "local")).toBeUndefined();
    expect(downloadAccessBlock("oci", { node: {}, storage }, "local")).toMatch(/Sys.AccessNetwork on the node/);
    expect(downloadAccessBlock("oci", { node: { "Sys.AccessNetwork": 1 }, storage: {} }, "local")).toMatch(/AllocateTemplate/);
  });
  it("does not accept Sys.Audit + Sys.Modify on / instead (unlike download-url)", () => {
    const root = { "Sys.Audit": 1, "Sys.Modify": 1 };
    expect(downloadAccessBlock("oci", { root, node: {}, storage }, "local")).toMatch(/Sys.AccessNetwork/);
    expect(downloadAccessBlock("url", { root, node: {}, storage }, "local")).toBeUndefined();
  });
});
