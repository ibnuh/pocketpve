import { createCipheriv, getCiphers } from "node:crypto";

/**
 * Logs in to a VM's display in place of the browser. RFB takes turns: version, kind of login,
 * challenge, result, start. Each turn is a round trip, and the browser's are long: four of them
 * before the first picture. Here they are between this server and the Proxmox host. The browser
 * gets the greeting of a display without a password, all of it at once, and its answers, which
 * are known beforehand, go no further than this server.
 *
 * At once, but the version as a message of its own: noVNC stops reading after it until the next
 * message comes. With a refusal there is no next one, so its reason would never be read.
 *
 * A display that speaks anything but RFB 3.8 with VNC's own login, or none, is left to the browser.
 */
const VERSION = Buffer.from("RFB 003.008\n");
const NONE = 1;
const VNC_AUTH = 2;
/** The display may be shared with other viewers, as the page asks for too. */
const SHARED = Buffer.from([1]);
/** What the browser answers to the greeting below: the version, the kind of login, and the start. */
const ANSWERS = VERSION.length + 1;

/** One round of DES, by a cipher that is still there: three rounds with one key are the same. */
const DES = "des-ede3-ecb";
const hasDes = getCiphers().includes(DES);

/** VNC's answer to a challenge: DES with the first 8 characters, the bits of each reversed. */
export function vncResponse(password: string, challenge: Buffer): Buffer {
  const key = Buffer.alloc(8);
  for (const [i, char] of Buffer.from(password, "latin1").subarray(0, 8).entries())
    for (let bit = 0; bit < 8; bit++) if (char & (1 << bit)) key[i]! |= 0x80 >> bit;
  const des = createCipheriv(DES, Buffer.concat([key, key, key]), null).setAutoPadding(false);
  return Buffer.concat([des.update(challenge), des.final()]);
}

export interface VncLogin {
  /** Takes what the display sent, and returns what the browser gets of it, message by message. */
  fromHost(chunk: Buffer): Buffer[];
  /** Takes what the browser sent, and returns what the display gets of it. */
  fromBrowser(frame: Buffer): Buffer;
  /** Has the display said no? It closes then, and what it said is all there will be. */
  readonly refused: boolean;
}

export function createVncLogin(password: string, answer: (bytes: Buffer) => void): VncLogin {
  let step: "version" | "types" | "challenge" | "result" | "done" = "version";
  let seen = Buffer.alloc(0);
  let at = 0;
  /** Bytes of the browser that have been answered for it. */
  let answered = 0;
  let refused = false;

  const done = (bytes: Buffer, answers: number) => {
    step = "done";
    answered = answers;
    return [bytes.subarray(0, VERSION.length), bytes.subarray(VERSION.length)].filter((b) => b.length);
  };
  const leaveToBrowser = () => done(seen, answered);
  const greeting = () => done(Buffer.concat([VERSION, Buffer.from([1, NONE]), seen.subarray(at)]), ANSWERS);

  /** One turn; undefined when more has to arrive first, null when there is a next one. */
  function turn(): Buffer[] | null | undefined {
    const rest = seen.subarray(at);
    if (step === "version") {
      if (rest.length < VERSION.length) return undefined;
      if (!rest.subarray(0, VERSION.length).equals(VERSION)) return leaveToBrowser();
      at += VERSION.length;
      answer(VERSION);
      answered = VERSION.length;
      step = "types";
      return null;
    }
    if (step === "types") {
      if (!rest.length || rest.length < 1 + rest[0]!) return undefined;
      refused = rest[0] === 0; // no kind of login at all, and the reason follows
      const type = rest.subarray(1, 1 + rest[0]!).find((t) => t === NONE || (t === VNC_AUTH && hasDes));
      if (!type) return leaveToBrowser();
      at += 1 + rest[0]!;
      answer(Buffer.from([type]));
      step = type === NONE ? "result" : "challenge";
      return null;
    }
    if (step === "challenge") {
      if (rest.length < 16) return undefined;
      at += 16;
      answer(vncResponse(password, rest.subarray(0, 16)));
      step = "result";
      return null;
    }
    if (rest.length < 4) return undefined;
    // Refused: the browser hears so, with the reason that follows, and asks for a new ticket.
    refused = rest.readUInt32BE(0) !== 0;
    if (refused) return greeting();
    answer(SHARED);
    const all = greeting();
    answered += SHARED.length;
    return all;
  }

  return {
    fromHost(chunk) {
      if (step === "done") return [chunk];
      seen = Buffer.concat([seen, chunk]);
      for (;;) {
        const out = turn();
        if (out === undefined) return [];
        if (out) return out;
      }
    },
    fromBrowser(frame) {
      const own = Math.min(answered, frame.length);
      answered -= own;
      return frame.subarray(own);
    },
    get refused() {
      return refused;
    },
  };
}
