import { afterEach, describe, expect, it, vi } from "vitest";
import { openLog } from "./log-open.ts";

const PATH = "nodes/pve/tasks/UPID:pve:1/log";
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

/** An answer whose pieces are handed out by `next`. */
function answer() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const fetched = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })));
  vi.stubGlobal("fetch", fetched);
  return { send: (text: string) => controller.enqueue(new TextEncoder().encode(text)), close: () => controller.close(), cut: () => controller.error(new TypeError("network error")) };
}
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(() => void vi.unstubAllGlobals());

describe("openLog", () => {
  it("hands out each part when its line is there, cut anywhere on the way", async () => {
    const { send, close } = answer();
    const got: unknown[] = [];
    const log = openLog(PATH, {}, { onPart: (p) => got.push(p) });
    await turn();
    const head = line({ from: 2, lines: ["c", "\u00e9"] });
    send(`\n${head.slice(0, 9)}`);
    await turn();
    expect(got).toEqual([]);
    send(`${head.slice(9)}\n`);
    await turn();
    expect(got).toEqual([{ from: 2, lines: ["c", "\u00e9"] }]);
    send(line({ from: 0, lines: ["a", "b"] }) + line({ end: 4, more: false }));
    close();
    expect(await log).toEqual({ from: 0, lines: ["a", "b", "c", "\u00e9"], more: false });
  });

  it("fails when the answer stops before its end, after the parts that came", async () => {
    for (const stop of ["close", "cut"] as const) {
      const it = answer();
      const got: unknown[] = [];
      const log = openLog(PATH, {}, { onPart: (p) => got.push(p) }).catch((e: unknown) => e);
      await turn();
      it.send(line({ from: 0, lines: ["a"] }));
      await turn();
      it[stop]();
      expect(await log).toMatchObject({ status: 0, message: "Cannot reach the PocketPVE server" });
      expect(got).toHaveLength(1);
    }
  });

  it("fails with what the server says of Proxmox, and with a page that is not ours", async () => {
    let it = answer();
    let log = openLog(PATH, {}).catch((e: unknown) => e);
    await turn();
    it.send(`\n${line({ error: { status: 504, message: "Proxmox did not answer in time", code: "no-answer" } })}`);
    expect(await log).toMatchObject({ status: 504, message: "Proxmox did not answer in time", code: "no-answer" });
    it = answer();
    log = openLog(PATH, {}).catch((e: unknown) => e);
    await turn();
    it.send("<html>\nSign in</html>\n");
    expect(await log).toMatchObject({ status: 200, message: "The answer did not come from PocketPVE" });
  });
});
