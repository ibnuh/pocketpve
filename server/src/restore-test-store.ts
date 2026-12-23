/**
 * What "test this backup" keeps: the running and left-over jobs (so a restart finds their
 * temporary guests) and the newest result of each backup, in `<DATA_DIR>/restore-tests.json`
 * (mode 600, atomic). A damaged file is never overwritten: it may name a guest to clean up.
 */
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./alerts/store.ts";
import type { TestEnd, TestResult, TestRun } from "./restore-test.ts";

export const TESTS_FILE = "restore-tests.json";
export const MAX_RESULTS = 500;

export interface TestData {
  version: 1;
  runs: TestRun[];
  results: TestResult[];
  /** Per host id. */
  last: Record<string, TestEnd>;
}

export interface TestStore {
  data: TestData;
  save(): Promise<void>;
}

export const emptyData = (): TestData => ({ version: 1, runs: [], results: [], last: {} });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseData(text: string, file: string): TestData {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON; check Proxmox for pp-test guests, then move it away`);
  }
  if (!isRecord(raw) || !Array.isArray(raw.runs)) throw new Error(`${file} is not a restore test file; move it away`);
  return {
    version: 1,
    runs: (raw.runs as unknown[]).filter(
      (r): r is TestRun => isRecord(r) && typeof r.id === "string" && typeof r.host === "string" && typeof r.vmid === "number" && typeof r.token === "string" && typeof r.name === "string",
    ),
    results: Array.isArray(raw.results) ? (raw.results as unknown[]).filter((r): r is TestResult => isRecord(r) && typeof r.volid === "string" && typeof r.host === "string") : [],
    last: isRecord(raw.last) ? (raw.last as Record<string, TestEnd>) : {},
  };
}

export class FileTestStore implements TestStore {
  readonly file: string;
  data: TestData;
  private chain: Promise<void> = Promise.resolve();

  private constructor(file: string, data: TestData) {
    this.file = file;
    this.data = data;
  }

  /** Throws when the directory is not writable or the file is damaged. */
  static async open(dir: string): Promise<FileTestStore> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, TESTS_FILE);
    let text: string | null = null;
    try {
      text = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const store = new FileTestStore(file, text === null ? emptyData() : parseData(text, file));
    await store.save(); // proves the directory is writable
    return store;
  }

  save(): Promise<void> {
    const next = this.chain.then(() => writeAtomic(this.file, `${JSON.stringify(this.data, null, 1)}\n`));
    this.chain = next.catch(() => {});
    return next;
  }
}
