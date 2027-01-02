import { describe, expect, it } from "vitest";
import { KEYSYM, keyPress } from "./keysym.ts";

const key = (name: string, mods: Partial<Record<"ctrlKey" | "altKey" | "metaKey" | "shiftKey", boolean>> = {}, code = "", altGr = false) =>
  keyPress({ key: name, code, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, getModifierState: (name) => altGr && name === "AltGraph", ...mods });

describe("keyPress", () => {
  it("holds the modifiers of a hardware keyboard around keys that type nothing", () => {
    expect(key("Enter")).toEqual({ keysym: KEYSYM.Return, code: "Enter", held: [] });
    expect(key("Tab", { altKey: true, shiftKey: true })?.held.map((k) => k.code)).toEqual(["AltLeft", "ShiftLeft"]);
    expect(key("ArrowLeft", { ctrlKey: true })).toEqual({ keysym: KEYSYM.Left, code: "ArrowLeft", held: [{ keysym: KEYSYM.ControlLeft, code: "ControlLeft" }] });
    expect(key("F4", { altKey: true })?.held).toHaveLength(1);
  });
  it("sends a shortcut's letter, and leaves text and modifiers alone to the input", () => {
    expect(key("c", { ctrlKey: true }, "KeyC")).toEqual({ keysym: 0x63, code: "KeyC", held: [{ keysym: KEYSYM.ControlLeft, code: "ControlLeft" }] });
    expect(key("C", { ctrlKey: true, shiftKey: true }, "KeyC")?.held.map((k) => k.code)).toEqual(["ControlLeft"]);
    expect(key("a")).toBeUndefined();
    expect(key("@", { ctrlKey: true, altKey: true }, "KeyQ", true)).toBeUndefined();
    expect(key("Shift", { shiftKey: true })).toBeUndefined();
  });
});
