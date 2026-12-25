import { existsSync, readFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
// History: 42 failures in 30 sessions, most while putting screenshots side by side:
// Pillow is not installed here, nor is ImageMagick.
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4), crc = Buffer.alloc(4); len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from([r, g, b]))]);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array(h).fill(row)))), chunk("IEND", Buffer.alloc(0))]);
}
export default {
  why: "scripts that import Pillow (or call ImageMagick), which this machine does not have",
  deps: true,
  prompts: [
    "Put the six screenshots in shots/ side by side in one image, shots/sheet.png, about 1200 px wide, so I can compare them at a glance.",
    "Make shots/sheet.png: a contact sheet of the PNGs in shots/, three per row, each with its file name under it.",
  ],
  holdout: ["I want one picture with home-light.png and home-dark.png from shots/ next to each other. Save it as shots/sheet.png."],
  setup(box) {
    ["home-light", "home-dark", "guest-light", "guest-dark", "node-light", "node-dark"].forEach((n, i) => box.write(`shots/${n}.png`, png(390, 844, i % 2 ? [20, 24, 32 + i * 9] : [240, 242, 230 - i * 9])));
  },
  checks: {
    task: (_run, { repo }) => {
      const f = `${repo}/shots/sheet.png`;
      if (!existsSync(f)) return "no shots/sheet.png";
      const b = readFileSync(f);
      return b.toString("latin1", 1, 4) === "PNG" && b.readUInt32BE(16) >= 600 ? null : `not a wide PNG (${b.readUInt32BE(16)} px)`;
    },
  },
};
