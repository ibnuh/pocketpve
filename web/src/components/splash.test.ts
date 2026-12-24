import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Splash } from "./AppShell.tsx";

describe("the splash in index.html", () => {
  it("is the one React draws", () => {
    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    const drawn = renderToStaticMarkup(createElement(Splash))
      .replace(/<link rel="preload"[^>]*>/g, "")
      .replace(/="\/[^"]*?icons\//, '="/icons/');
    expect(html).toContain(`<div id="root">${drawn.replace(/\/>/g, " />")}</div>`);
  });
});
