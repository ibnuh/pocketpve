import { PveError, type Pve } from "./pve.ts";

// Proxmox VE 9 keeps guests of a positive affinity rule on one node: moving one of them moves
// the others too, and the request names only the first. So the rules are read before a move.

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const truthy = (v: unknown) => v !== undefined && v !== null && v !== "" && !/^(0|false|no|off)$/i.test(String(v).trim());

/** "vm:103,ct:104" or "103 104" to ids; NaN for anything that is not a guest. */
const guests = (v: unknown): number[] =>
  String(v ?? "")
    .split(/[,;\s]+/)
    .filter(Boolean)
    .map((g) => Number(/^(?:vm:|ct:)?(\d+)$/.exec(g)?.[1] ?? Number.NaN));

/** The guests a request moves, or whose HA placement it decides; empty for every other request. */
export function movedGuests(method: string, segments: readonly string[], params: Readonly<Record<string, string>>): number[] {
  const m = method.toUpperCase();
  const s = segments.map((x) => x.toLowerCase());
  if (s[0] === "cluster" && s[1] === "ha" && s[2] === "rules") return (m === "POST" || m === "PUT") && params.resources ? guests(params.resources) : [];
  if (m !== "POST") return [];
  if (s[0] === "nodes" && (s[2] === "qemu" || s[2] === "lxc") && s.length === 5 && s[4] === "migrate") return guests(segments[3]);
  if (s[0] === "nodes" && s.length === 3 && s[2] === "migrateall") return guests(params.vms);
  if (s.join("/") === "cluster/bulk-action/guest/migrate") return guests(params.vms);
  if (s[0] === "cluster" && s[1] === "ha" && s[2] === "resources" && s.length === 5 && (s[4] === "migrate" || s[4] === "relocate")) return guests(segments[3]);
  return [];
}

/** The stored HA rule a request changes or deletes: it moves the guests in it, named or not. */
function storedRule(method: string, segments: readonly string[]): string | undefined {
  if (!/^(PUT|DELETE)$/i.test(method) || segments.length !== 4) return undefined;
  return segments.slice(0, 3).join("/").toLowerCase() === "cluster/ha/rules" ? segments[3] : undefined;
}

/** `ids`, the guests of `rule`, and every guest that moves with them, through one rule or
 *  several; null when unknown. */
async function withAffinity(pve: Pick<Pve, "request">, ids: readonly number[], rule: string | undefined): Promise<Set<number> | null> {
  let rules: unknown;
  try {
    rules = (await pve.request("GET", "cluster/ha/rules")).data;
  } catch (e) {
    // Proxmox VE 8 has no HA rules, and so no guests that move together.
    if (e instanceof PveError && e.status === 501) return new Set(ids);
    return null;
  }
  if (!Array.isArray(rules)) return null;
  const all = new Set(ids);
  const together: number[][] = [];
  for (const r of rules) {
    if (!isRecord(r)) return null;
    if (rule !== undefined && r.rule === rule) for (const id of guests(r.resources)) all.add(id);
    if (r.type !== "resource-affinity" || r.affinity !== "positive" || truthy(r.disable)) continue;
    if (typeof r.resources !== "string") return null;
    together.push(guests(r.resources));
  }
  for (let before = 0; before !== all.size; ) {
    before = all.size;
    for (const t of together) if (t.some((id) => all.has(id))) for (const id of t) all.add(id);
  }
  return all;
}

/** The refusal when a move takes along a guest that `allowed` refuses, or that cannot be told. */
export async function affinityRefusal(
  pve: Pick<Pve, "request">,
  allowed: (vmid: number) => boolean,
  method: string,
  segments: readonly string[],
  params: Readonly<Record<string, string>>,
  why: string,
): Promise<string | null> {
  const ids = movedGuests(method, segments, params);
  const rule = storedRule(method, segments);
  if (!ids.length && rule === undefined) return null;
  const all = await withAffinity(pve, ids, rule);
  if (!all) return "PocketPVE could not read the HA rules, so it cannot tell which guests would move along";
  const hit = [...all].find((id) => !Number.isFinite(id) || !allowed(id));
  return hit === undefined ? null : `An HA rule keeps guest ${hit} with the others, so it would move too (${why})`;
}
