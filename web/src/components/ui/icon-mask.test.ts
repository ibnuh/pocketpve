import { readFileSync } from "node:fs";
import { Ellipsis, Play, SquareTerminal } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../styles.css", import.meta.url), "utf8");
/** The shapes, in one notation. */
const shapes = (svg: string) => svg.replace(/^<svg[^>]*>|<\/svg>$/g, "").replaceAll("'", '"').replace(/><\/(path|circle|rect)>/g, "/>");

describe("icons in the style sheet", () => {
  it.each([["more", Ellipsis], ["console", SquareTerminal], ["play", Play]] as const)("icon-%s has the shapes of Lucide's", (name, Icon) => {
    const url = new RegExp(`\\.icon-${name}::before \\{\\s*--shape: url\\("data:image/svg\\+xml,([^"]+)"\\)`).exec(css)?.[1];
    expect(shapes(decodeURIComponent(url ?? ""))).toBe(shapes(renderToStaticMarkup(createElement(Icon))));
  });
});
