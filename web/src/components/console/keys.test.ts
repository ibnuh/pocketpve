import { describe, expect, it } from "vitest";
import { NO_MODS, anyMod, applyMods, ctrlChar, keySequence } from "./keys.ts";
import type { Mods } from "./keys.ts";
import { KEYSYM, charKeysym, diffInput, namedKeysym } from "./keysym.ts";

const none = NO_MODS;
const m = (o: Partial<Mods>): Mods => ({ ...NO_MODS, ...o });

describe("keySequence", () => {
  it("sends CSI arrows, SS3 in application cursor mode", () => {
    expect(keySequence("ArrowUp")).toBe("\x1b[A");
    expect(keySequence("ArrowLeft", none, true)).toBe("\x1bOD");
    expect(keySequence("Home")).toBe("\x1b[H");
    expect(keySequence("End", none, true)).toBe("\x1bOF");
  });
  it("encodes modifiers the xterm way", () => {
    expect(keySequence("ArrowRight", m({ ctrl: true }))).toBe("\x1b[1;5C");
    expect(keySequence("ArrowLeft", m({ alt: true }), true)).toBe("\x1b[1;3D");
    expect(keySequence("PageUp", m({ ctrl: true, alt: true }))).toBe("\x1b[5;7~");
  });
  it("covers the plain keys", () => {
    expect(keySequence("Escape")).toBe("\x1b");
    expect(keySequence("Tab")).toBe("\t");
    expect(keySequence("Enter")).toBe("\r");
    expect(keySequence("Backspace")).toBe("\x7f");
    expect(keySequence("PageDown")).toBe("\x1b[6~");
    expect(keySequence("Delete")).toBe("\x1b[3~");
  });
  it("sends function keys", () => {
    expect(keySequence("F1")).toBe("\x1bOP");
    expect(keySequence("F4")).toBe("\x1bOS");
    expect(keySequence("F5")).toBe("\x1b[15~");
    expect(keySequence("F10")).toBe("\x1b[21~");
    expect(keySequence("F12")).toBe("\x1b[24~");
    expect(keySequence("F2", m({ ctrl: true }))).toBe("\x1b[1;5Q");
    expect(keySequence("F9", m({ alt: true }))).toBe("\x1b[20;3~");
  });
});

describe("Shift", () => {
  const shift = m({ shift: true });
  it("adds 1 to the xterm modifier parameter", () => {
    expect(keySequence("ArrowUp", shift)).toBe("\x1b[1;2A");
    expect(keySequence("ArrowUp", shift, true)).toBe("\x1b[1;2A");
    expect(keySequence("ArrowLeft", m({ shift: true, alt: true }))).toBe("\x1b[1;4D");
    expect(keySequence("ArrowRight", m({ shift: true, ctrl: true }))).toBe("\x1b[1;6C");
    expect(keySequence("End", m({ shift: true, ctrl: true, alt: true }))).toBe("\x1b[1;8F");
    expect(keySequence("Home", shift)).toBe("\x1b[1;2H");
    expect(keySequence("PageUp", shift)).toBe("\x1b[5;2~");
    expect(keySequence("Delete", m({ shift: true, ctrl: true }))).toBe("\x1b[3;6~");
  });
  it("modifies function keys", () => {
    expect(keySequence("F1", shift)).toBe("\x1b[1;2P");
    expect(keySequence("F4", m({ shift: true, ctrl: true }))).toBe("\x1b[1;6S");
    expect(keySequence("F5", shift)).toBe("\x1b[15;2~");
    expect(keySequence("F12", m({ shift: true, alt: true }))).toBe("\x1b[24;4~");
  });
  it("sends back-tab and a plain Enter", () => {
    expect(keySequence("Tab", shift)).toBe("\x1b[Z");
    expect(keySequence("Tab", m({ shift: true, alt: true }))).toBe("\x1b\x1b[Z");
    expect(keySequence("Enter", shift)).toBe("\r");
    expect(keySequence("Escape", shift)).toBe("\x1b");
    expect(keySequence("Backspace", shift)).toBe("\x7f");
  });
  it("uppercases one typed letter and is used up by any character", () => {
    expect(applyMods("a", shift)).toEqual({ data: "A", used: true });
    expect(applyMods("é", shift)).toEqual({ data: "É", used: true });
    expect(applyMods("A", shift)).toEqual({ data: "A", used: true });
    expect(applyMods("/", shift)).toEqual({ data: "/", used: true });
    expect(applyMods("ß", shift)).toEqual({ data: "ß", used: true });
    expect(applyMods("ls", shift)).toEqual({ data: "ls", used: false });
  });
  it("combines with Ctrl and Alt", () => {
    expect(applyMods("c", m({ shift: true, ctrl: true }))).toEqual({ data: "\x03", used: true });
    expect(applyMods("b", m({ shift: true, alt: true }))).toEqual({ data: "\x1bB", used: true });
    expect(applyMods("x", m({ shift: true, ctrl: true, alt: true }))).toEqual({ data: "\x1b\x18", used: true });
  });
  it("counts as an armed modifier", () => {
    expect(anyMod(NO_MODS)).toBe(false);
    expect(anyMod(shift)).toBe(true);
  });
});

describe("sticky modifiers", () => {
  it("maps Ctrl+letter to control characters", () => {
    expect(ctrlChar("c")).toBe("\x03");
    expect(ctrlChar("C")).toBe("\x03");
    expect(ctrlChar("d")).toBe("\x04");
    expect(ctrlChar("z")).toBe("\x1a");
    expect(ctrlChar("[")).toBe("\x1b");
    expect(ctrlChar("\\")).toBe("\x1c");
    expect(ctrlChar(" ")).toBe("\x00");
    expect(ctrlChar("é")).toBeUndefined();
  });
  it("applies to exactly one typed character", () => {
    expect(applyMods("c", m({ ctrl: true }))).toEqual({ data: "\x03", used: true });
    expect(applyMods("b", m({ alt: true }))).toEqual({ data: "\x1bb", used: true });
    expect(applyMods("x", m({ ctrl: true, alt: true }))).toEqual({ data: "\x1b\x18", used: true });
    expect(applyMods("c", none)).toEqual({ data: "c", used: false });
  });
  it("leaves pastes and IME words alone and stays armed", () => {
    expect(applyMods("hello", m({ ctrl: true }))).toEqual({ data: "hello", used: false });
    expect(applyMods("", m({ ctrl: true }))).toEqual({ data: "", used: false });
  });
});

describe("keysyms", () => {
  it("maps characters", () => {
    expect(charKeysym("a")).toBe(0x61);
    expect(charKeysym("~")).toBe(0x7e);
    expect(charKeysym("é")).toBe(0xe9);
    expect(charKeysym("€")).toBe(0x010020ac);
    expect(charKeysym("😀")).toBe(0x0101f600);
    expect(charKeysym("\n")).toBe(KEYSYM.Return);
    expect(charKeysym("\t")).toBe(KEYSYM.Tab);
    expect(charKeysym("\x01")).toBeUndefined();
  });
  it("maps named keys", () => {
    expect(namedKeysym("Enter")).toEqual({ keysym: 0xff0d, code: "Enter" });
    expect(namedKeysym("ArrowUp")).toEqual({ keysym: 0xff52, code: "ArrowUp" });
    expect(namedKeysym("F1")).toEqual({ keysym: 0xffbe, code: "F1" });
    expect(namedKeysym("F12")).toEqual({ keysym: 0xffc9, code: "F12" });
    expect(namedKeysym("a")).toBeUndefined();
    expect(namedKeysym("Unidentified")).toBeUndefined();
  });
  it("diffs the hidden input", () => {
    expect(diffInput("____", "____a")).toEqual({ backspaces: 0, added: ["a"] });
    expect(diffInput("____", "___")).toEqual({ backspaces: 1, added: [] });
    expect(diffInput("____teh", "____the")).toEqual({ backspaces: 2, added: ["h", "e"] });
    expect(diffInput("____", "____😀\n")).toEqual({ backspaces: 0, added: ["😀", "\n"] });
    expect(diffInput("ab", "ab")).toEqual({ backspaces: 0, added: [] });
  });
});
