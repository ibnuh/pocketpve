import { describe, expect, it } from "vitest";
import { placeMenu } from "./menu-anchor.ts";

const view = { width: 1440, height: 900 };
const menu = { width: 256, height: 300 };

describe("placeMenu", () => {
  it("opens at the pointer, to the other side where it would leave the window", () => {
    expect(placeMenu({ x: 400, y: 200 }, menu, view)).toEqual({ left: 400, top: 200 });
    expect(placeMenu({ x: 1400, y: 850 }, menu, view)).toEqual({ left: 1144, top: 550 });
  });
  it("hangs under a button, at the edge that keeps it inwards", () => {
    expect(placeMenu({ left: 20, right: 60, top: 100, bottom: 136 }, menu, view)).toEqual({ left: 20, top: 140 });
    expect(placeMenu({ left: 1380, right: 1416, top: 100, bottom: 136 }, menu, view)).toEqual({ left: 1160, top: 140 });
  });
  it("goes above a button at the bottom", () => {
    expect(placeMenu({ left: 20, right: 60, top: 800, bottom: 836 }, menu, view)).toEqual({ left: 20, top: 496 });
  });
  it("stays inside a window too small for it", () => {
    expect(placeMenu({ x: 100, y: 100 }, menu, { width: 260, height: 280 })).toEqual({ left: 8, top: 8 });
  });
});
