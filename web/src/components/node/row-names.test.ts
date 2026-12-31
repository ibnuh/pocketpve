import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { Nodes } from "../cluster/NodesSection.tsx";
import { Iface } from "./NetworkTab.tsx";
import { PackageRow } from "./UpdatesTab.tsx";

const render = (el: ReactElement) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(MemoryRouter, null, el)));

/** The opening tag of the row itself: an aria-label there replaces everything inside it. */
const row = (html: string, tag: "button" | "a") => new RegExp(`<${tag}\\b[^>]*>`).exec(html)?.[0];

describe("list rows are read with what they show", () => {
  it("a network interface keeps its address", () => {
    const html = render(createElement(Iface, { i: { iface: "vmbr0", type: "bridge", active: 1, cidr: "192.0.2.10/24" }, mgmt: true, onEdit: () => {} }));
    expect(row(html, "button")).not.toContain("aria-label");
    expect(html).toContain("Edit </span>vmbr0");
    expect(html).toContain("192.0.2.10/24");
  });

  it("a package keeps its versions", () => {
    const html = render(createElement(PackageRow, { p: { Package: "pve-manager", Version: "9.0.2", OldVersion: "9.0.1" }, onOpen: () => {} }));
    expect(row(html, "button")).not.toContain("aria-label");
    expect(html).toContain("Changelog</span>");
  });

  it("a cluster node keeps its guests and load", () => {
    const node = { node: "pve2", online: true, cpu: 0.1, mem: 1, maxmem: 2, uptime: 3600, guests: { running: 1, total: 2 } };
    const html = render(createElement(Nodes, { nodes: [node] }));
    expect(row(html, "a")).not.toContain("aria-label");
    expect(html).toContain("guests");
  });
});
