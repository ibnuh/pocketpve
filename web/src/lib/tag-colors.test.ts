import { describe, expect, it } from "vitest";
import { contrast as ratio } from "./contrast.ts";
import { orderTags, parseColorMap, parseTagStyle, stringToRgb, tagColor, textContrast } from "./tag-colors.ts";

// Reference values computed with proxmox-widget-toolkit's own stringToRGB/getTextContrastClass.
const REF: [string, [number, number, number], "light" | "dark"][] = [
  ["media", [132, 167, 189], "light"],
  ["arr", [130, 80, 121], "light"],
  ["tailscale", [147, 186, 181], "dark"],
  ["gpu", [93, 254, 147], "dark"],
  ["monitoring", [202, 235, 186], "dark"],
  ["proxy", [228, 170, 198], "dark"],
  ["dev", [77, 91, 253], "light"],
];

describe("tag colours match the Proxmox web UI", () => {
  it.each(REF)("%s", (tag, rgb, contrast) => {
    const c = stringToRgb(tag);
    expect(c.map(Math.round)).toEqual(rgb);
    expect(textContrast(c)).toBe(contrast);
    expect(tagColor(tag).bg).toBe(`rgb(${rgb.join(" ")})`);
  });
});

describe("tag text is readable", () => {
  it("keeps PVE's pick where it reads, and takes the other colour where it does not", () => {
    expect(tagColor("dev").fg).toBe("#fff");
    expect(tagColor("gpu").fg).toBe("#000");
    // PVE draws white on this one, at 2.6:1.
    expect(tagColor("media").fg).toBe("#000");
  });

  it("reaches 4.5:1 for every hashed colour", () => {
    for (let i = 0; i < 2000; i++) {
      const { bg, fg } = tagColor(`tag-${i}`);
      expect(ratio(fg, bg.replaceAll(" ", ","))).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("tag-style", () => {
  it("parses color-map overrides, with and without a text colour", () => {
    const m = parseColorMap("media:ff0000;arr:00ff00:000000;bad:zz;:123456;");
    expect(m.get("media")).toEqual({ bg: [255, 0, 0], fg: undefined });
    expect(m.get("arr")).toEqual({ bg: [0, 255, 0], fg: [0, 0, 0] });
    expect(m.has("bad")).toBe(false);
    expect(m.size).toBe(2);
  });

  it("applies overrides; text colour follows contrast unless given", () => {
    const style = parseTagStyle({ "color-map": "media:ffffff;arr:000000:ff0000" });
    expect(tagColor("media", style)).toEqual({ bg: "rgb(255 255 255)", fg: "#000" });
    expect(tagColor("arr", style)).toEqual({ bg: "rgb(0 0 0)", fg: "rgb(255 0 0)" });
    expect(tagColor("gpu", style)).toEqual(tagColor("gpu"));
  });

  it("reads the property-string form and ordering", () => {
    const s = parseTagStyle("shape=full,ordering=config,color-map=dev:112233");
    expect(s.sort).toBe(false);
    expect(s.colors.get("dev")?.bg).toEqual([0x11, 0x22, 0x33]);
    expect(parseTagStyle(undefined).sort).toBe(true);
    expect(orderTags(["b", "a"], s)).toEqual(["b", "a"]);
    expect(orderTags(["b", "a"], parseTagStyle(undefined))).toEqual(["a", "b"]);
  });
});
