/** Small helpers shared by the extra routes. */
import type { DemoNode } from "./model.ts";
import type { DemoNodeX } from "./extras-model.ts";
import { HttpError } from "./router.ts";
import type { Ctx } from "./router.ts";

export function nodeOf(c: Ctx, name = c.p.node ?? ""): DemoNode {
  const n = c.host.nodes.find((x) => x.node === name);
  if (!n) throw new HttpError(595, `no such cluster node '${name}'`);
  if (!n.online) throw new HttpError(595, `Connection refused (node '${name}' is offline)`);
  return n;
}

export function nodeX(c: Ctx, name = c.p.node ?? ""): DemoNodeX {
  nodeOf(c, name);
  const x = c.host.x.nodes[name];
  if (!x) throw new HttpError(500, `node '${name}' has no state`);
  return x;
}

/** A short stable hash, as hex (PVE digests are SHA1; any stable string works for the UI). */
export function digestOf(v: unknown): string {
  const s = JSON.stringify(v);
  let h1 = 0x811c9dc5;
  let h2 = 0x1234567;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x5bd1e995) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).repeat(2).slice(0, 40);
}

/** Base64 of the UTF-8 text (the X-PVE-Changes header). */
export function base64Utf8(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Deterministic 0..1 from integers. */
export function hashUnit(...n: number[]): number {
  let h = 2166136261;
  for (const x of n) h = Math.imul(h ^ (x | 0), 16777619) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995) >>> 0;
  return (h >>> 0) / 0xffffffff;
}

export const pick = <T>(list: readonly T[], u: number): T => list[Math.min(list.length - 1, Math.floor(u * list.length))]!;

const pad = (n: number) => String(n).padStart(2, "0");
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Nov 21 14:03:07" (journal / syslog prefix). */
export function syslogDate(ms: number): string {
  const d = new Date(ms);
  return `${MON[d.getMonth()]} ${String(d.getDate()).padStart(2, " ")} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
/** "21/Nov/2026:14:03:07" (firewall log). */
export function fwDate(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getDate())}/${MON[d.getMonth()]}/${d.getFullYear()}:${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const GiB = 1024 ** 3;
export const MiB = 1024 ** 2;
