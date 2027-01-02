import { describe, expect, it } from "vitest";
// @ts-expect-error noVNC ships no types for its parts
import { DESECBCipher } from "../../node_modules/@novnc/novnc/core/crypto/des.js";
import { createVncLogin, vncResponse } from "./vnc-login.ts";

const VERSION = "RFB 003.008\n";
const bytes = (...parts: (string | number[] | Buffer)[]) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));
const CHALLENGE = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const INIT = bytes([4, 0, 3, 0], "pixelformat-16by", [0, 0, 0, 2], "vm");

function setup(password = "vncpass1") {
  const answers: Buffer[] = [];
  const login = createVncLogin(password, (b) => void answers.push(Buffer.from(b)));
  return { login, answers, sent: () => Buffer.concat(answers) };
}

describe("VNC login", () => {
  it("answers a challenge as noVNC would", () => {
    for (const password of ["vncpass1", "PVEVNC:6789ABCDEF", "abc", ""]) {
      // Its DES takes the password as it is, and turns the bits around itself.
      const key = [...Buffer.from(password.slice(0, 8).padEnd(8, "\0"), "latin1")];
      const expected = DESECBCipher.importKey(new Uint8Array(key), { name: "DES-ECB" }, false, ["encrypt"]).encrypt({ name: "DES-ECB" }, new Uint8Array(CHALLENGE)) as Uint8Array;
      expect(vncResponse(password, CHALLENGE).toString("hex")).toBe(Buffer.from(expected).toString("hex"));
    }
  });

  it("logs in on its own, and hands the browser one greeting without a password", () => {
    for (const size of [1, 7, 1000]) {
      const t = setup();
      const host = bytes(VERSION, [2, 19, 2], CHALLENGE, [0, 0, 0, 0], INIT);
      const got: Buffer[] = [];
      for (let i = 0; i < host.length; i += size) got.push(...t.login.fromHost(host.subarray(i, i + size)));
      expect(got[0]).toEqual(bytes(VERSION)); // alone: noVNC reads no further until the next message
      expect(Buffer.concat(got)).toEqual(bytes(VERSION, [1, 1], [0, 0, 0, 0], INIT));
      expect(t.sent()).toEqual(bytes(VERSION, [2], vncResponse("vncpass1", CHALLENGE), [1]));
      // The browser's own answers stop here, however they are cut; what follows goes on.
      expect(t.login.fromBrowser(bytes(VERSION))).toHaveLength(0);
      expect(t.login.fromBrowser(bytes([1]))).toHaveLength(0);
      expect(t.login.fromBrowser(bytes([1], "pixels"))).toEqual(bytes("pixels"));
      expect(t.login.fromBrowser(bytes("keys"))).toEqual(bytes("keys"));
    }
  });

  it("takes a display without a password", () => {
    const t = setup();
    expect(t.login.fromHost(bytes(VERSION, [1, 1], [0, 0, 0, 0]))).toEqual([bytes(VERSION), bytes([1, 1], [0, 0, 0, 0])]);
    expect(t.sent()).toEqual(bytes(VERSION, [1, 1]));
  });

  it("passes a refusal on with its reason, and keeps only the answers that were given", () => {
    const t = setup();
    const no = bytes([0, 0, 0, 1], [0, 0, 0, 2], "no");
    expect(t.login.fromHost(bytes(VERSION, [1, 2], CHALLENGE, no))).toEqual([bytes(VERSION), bytes([1, 1], no)]);
    expect(t.login.refused).toBe(true);
    expect(t.sent()).toEqual(bytes(VERSION, [2], vncResponse("vncpass1", CHALLENGE)));
    expect(t.login.fromBrowser(bytes(VERSION, [1], "x"))).toEqual(bytes("x"));
  });

  it("leaves what it does not know to the browser", () => {
    const old = setup();
    expect(old.login.fromHost(bytes("RFB 003.003\n"))).toEqual([bytes("RFB 003.003\n")]);
    expect(old.login.fromBrowser(bytes("RFB 003.003\n"))).toEqual(bytes("RFB 003.003\n"));
    expect(old.answers).toEqual([]);

    for (const types of [[1, 19], [0, 0, 0, 0, 2, 110, 111]]) { // the second: none, because "no"
      const t = setup();
      expect(t.login.fromHost(bytes(VERSION, types))).toEqual([bytes(VERSION), bytes(types)]);
      expect(t.login.fromBrowser(bytes(VERSION, [19]))).toEqual(bytes([19])); // the version is there already
      expect(t.login.fromHost(bytes("more"))).toEqual([bytes("more")]);
      expect(t.login.refused).toBe(types[0] === 0);
    }
  });
});
