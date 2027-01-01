import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusBadge, StatusDot } from "./Status.tsx";

describe("StatusBadge", () => {
  it("is read once: its dot says nothing beside the word", () => {
    for (const props of [{ status: "running" }, { tone: "off" as const, label: "disabled" }]) {
      const html = renderToStaticMarkup(createElement(StatusBadge, props));
      expect(html).not.toContain("aria-label");
      expect(html).toContain('aria-hidden="true"');
    }
  });

  it("leaves a dot on its own named", () => {
    expect(renderToStaticMarkup(createElement(StatusDot, { status: "running" }))).toContain('aria-label="running"');
  });
});
