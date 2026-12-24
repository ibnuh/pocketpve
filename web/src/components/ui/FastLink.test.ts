import { createElement } from "react";
import type { ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Link, MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { FastLink } from "./FastLink.tsx";

const html = (basename: string, component: unknown, to: string) =>
  renderToStaticMarkup(
    createElement(MemoryRouter, { basename, initialEntries: [basename] }, createElement(component as ComponentType<{ to: string }>, { to }, "x")),
  ).replace(' data-discover="true"', "");

describe("FastLink", () => {
  it.each([["/"], ["/app"]])("points where react-router's Link points (basename %s)", (basename) => {
    for (const to of ["/", "/guests", "/guests?f=running", "/tasks/UPID%3Apve%3A1", "/node?tab=firewall&fw=log"]) {
      expect(html(basename, FastLink, to)).toBe(html(basename, Link, to));
    }
  });
});
