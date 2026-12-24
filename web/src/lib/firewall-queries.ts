/** Firewall reads for the guest and node screens, and the guest-level writes PocketPVE
 *  offers (firewall on/off, rules, IP sets, aliases, "block this IP"). Node and
 *  datacenter firewall stay read-only. Keys live under ["pve", ...] so runTask's
 *  invalidation refreshes them. No keepPreviousData across guests. */
import { useQuery } from "@tanstack/react-query";
import type { QueryFunctionContext, UseQueryResult } from "@tanstack/react-query";
import type { Reads } from "./ahead.ts";
import { pve, pvePath } from "./api.ts";
import type { Params } from "./api.ts";
import {
  BLOCK_SET,
  NO_BLOCK,
  blockRuleBody,
  cidrContains,
  findBlockRule,
  findBlockSetRule,
  findDisabledBlockRule,
  findDisabledBlockSetRule,
  hasDropFor,
  sameCidr,
} from "./firewall-edit.ts";
import type { BlockResult } from "./firewall-edit.ts";
import type { FirewallAlias, FirewallIpset, FirewallIpsetEntry, FirewallOptions, FirewallRule, SecurityGroup } from "./firewall.ts";
import { guestApi, guestKeys } from "./guest-queries.ts";
import type { GuestRef } from "./guest-queries.ts";
import { queryClient } from "./queries.ts";
import { runTask } from "./tasks.ts";

/** Where a firewall lives: a guest, the node or the datacenter. */
export type FirewallScope = { kind: "guest"; g: GuestRef } | { kind: "node"; node: string } | { kind: "cluster" };

const CLUSTER: FirewallScope = { kind: "cluster" };

const scopeKey = (s: FirewallScope): readonly unknown[] =>
  s.kind === "guest" ? [...guestKeys.all(s.g), "firewall"] : s.kind === "node" ? ["pve", "nodes", s.node, "firewall"] : ["pve", "cluster", "firewall"];

const scopePath = (s: FirewallScope, ...rest: (string | number)[]): string =>
  s.kind === "guest"
    ? guestApi(s.g, "firewall", ...rest)
    : s.kind === "node"
      ? pvePath("nodes", s.node, "firewall", ...rest)
      : pvePath("cluster", "firewall", ...rest);

const POLL = 30_000;

const firewallQuery = <T>(s: FirewallScope, part: (string | number)[]) => ({
  queryKey: [...scopeKey(s), ...part],
  queryFn: ({ signal }: QueryFunctionContext) => pve.get<T>(scopePath(s, ...part), undefined, signal),
});

/** What the Firewall tab of a guest or a node asks for first (lib/ahead.ts). */
export const firewallReads = (s: FirewallScope): Reads => [
  firewallQuery(s, ["options"]),
  firewallQuery(s, ["rules"]),
  ...(s.kind === "guest" ? [firewallQuery(s, ["aliases"]), firewallQuery(s, ["ipset"])] : []),
  firewallQuery(CLUSTER, ["options"]),
  firewallQuery(CLUSTER, ["groups"]),
];

function useFirewallGet<T>(scope: FirewallScope | undefined, part: (string | number)[], enabled = true): UseQueryResult<T> {
  return useQuery({
    ...firewallQuery<T>(scope ?? CLUSTER, part),
    enabled: !!scope && enabled,
    staleTime: 10_000,
    refetchInterval: POLL,
  });
}

export const useFirewallOptions = (scope: FirewallScope | undefined) => useFirewallGet<FirewallOptions>(scope, ["options"]);
export const useFirewallRules = (scope: FirewallScope | undefined) => useFirewallGet<FirewallRule[]>(scope, ["rules"]);
export const useFirewallAliases = (scope: FirewallScope | undefined) => useFirewallGet<FirewallAlias[]>(scope, ["aliases"]);
export const useFirewallIpsets = (scope: FirewallScope | undefined) => useFirewallGet<FirewallIpset[]>(scope, ["ipset"]);
export const useIpsetEntries = (scope: FirewallScope | undefined, name: string, enabled: boolean) =>
  useFirewallGet<FirewallIpsetEntry[]>(scope, ["ipset", name], enabled);

export const useSecurityGroups = () => useFirewallGet<SecurityGroup[]>(CLUSTER, ["groups"]);
export const useSecurityGroupRules = (group: string, enabled: boolean) => useFirewallGet<FirewallRule[]>(CLUSTER, ["groups", group], enabled);
export const useClusterFirewallOptions = () => useFirewallOptions(CLUSTER);

/** Refetch after a refused write too: runTask only invalidates on success, and a stale
 *  digest or rule position must not linger. */
const refresh = (g: GuestRef) => queryClient.invalidateQueries({ queryKey: scopeKey({ kind: "guest", g }) });

/** `PUT .../firewall/options enable=0|1`, guarded by the digest that was read. */
export async function setGuestFirewall(g: GuestRef, label: string, enable: boolean, digest: string | undefined): Promise<void> {
  await runTask(label, () => pve.put(guestApi(g, "firewall", "options"), { enable: enable ? 1 : 0, digest }));
  await refresh(g);
}

/** `PUT .../firewall/rules/<pos> enable=0|1` with the digest of the list `pos` came from. */
export async function setGuestRule(g: GuestRef, label: string, rule: FirewallRule, enable: boolean): Promise<void> {
  await runTask(label, () => pve.put(guestApi(g, "firewall", "rules", rule.pos), { enable: enable ? 1 : 0, digest: rule.digest }));
  await refresh(g);
}

/** One macro of `GET cluster/firewall/macros`. */
export interface FirewallMacro {
  macro: string;
  descr?: string;
}

/** An alias or IP set a guest rule may name (`GET .../firewall/refs`). */
export interface FirewallRef {
  type: "alias" | "ipset";
  name: string;
  /** What goes into source/dest: "nas", "+blocked". */
  ref: string;
  scope?: "dc" | "guest" | string;
  comment?: string;
}

export function useFirewallMacros(enabled = true): UseQueryResult<FirewallMacro[]> {
  return useQuery({
    queryKey: ["pve", "cluster", "firewall", "macros"],
    queryFn: ({ signal }) => pve.get<FirewallMacro[]>(pvePath("cluster", "firewall", "macros"), undefined, signal),
    enabled,
    staleTime: 3_600_000,
  });
}

export const useFirewallRefs = (scope: FirewallScope | undefined, enabled = true) => useFirewallGet<FirewallRef[]>(scope, ["refs"], enabled);

const fw = (g: GuestRef, ...rest: (string | number)[]) => guestApi(g, "firewall", ...rest);
/** An IP set entry: the CIDR's slash stays a literal path separator (the proxy refuses %2F). */
const ipsetEntryPath = (g: GuestRef, set: string, cidr: string) =>
  `${fw(g, "ipset", set)}/${cidr.split("/").map(encodeURIComponent).join("/")}`;

/** Run one guest firewall write through runTask and refetch the guest's firewall
 *  afterwards, also when it was refused. `rethrow` hands field errors to a form. */
async function guestWrite<T>(g: GuestRef, label: string, action: () => Promise<T>, opts: { rethrow?: boolean } = {}): Promise<T | undefined> {
  try {
    return await runTask(label, action, opts);
  } finally {
    await refresh(g);
  }
}

export const createGuestRule = (g: GuestRef, label: string, body: Params) =>
  guestWrite(g, label, () => pve.post<null>(fw(g, "rules"), body), { rethrow: true });

export const updateGuestRule = (g: GuestRef, label: string, pos: number, body: Params) =>
  guestWrite(g, label, () => pve.put(fw(g, "rules", pos), body), { rethrow: true });

export const moveGuestRule = (g: GuestRef, label: string, pos: number, body: Params) => guestWrite(g, label, () => pve.put(fw(g, "rules", pos), body));

export const deleteGuestRule = (g: GuestRef, label: string, rule: FirewallRule) =>
  guestWrite(g, label, () => pve.del<null>(fw(g, "rules", rule.pos), rule.digest ? { digest: rule.digest } : undefined));

export const createGuestIpset = (g: GuestRef, name: string, comment: string) =>
  guestWrite(g, `Create IP set ${name}`, () => pve.post<null>(fw(g, "ipset"), { name, ...(comment ? { comment } : {}) }), { rethrow: true });

export const addIpsetEntry = (g: GuestRef, set: string, cidr: string, comment: string, nomatch = false) =>
  guestWrite(g, `Add ${cidr} to ${set}`, () => pve.post<null>(fw(g, "ipset", set), { cidr, ...(comment ? { comment } : {}), ...(nomatch ? { nomatch: 1 } : {}) }), {
    rethrow: true,
  });

export const removeIpsetEntry = (g: GuestRef, set: string, cidr: string) =>
  guestWrite(g, `Remove ${cidr} from ${set}`, () => pve.del<null>(ipsetEntryPath(g, set, cidr)));

/** Deletes the entries first: PVE refuses to delete a set that is not empty. */
export const deleteGuestIpset = (g: GuestRef, set: string) =>
  guestWrite(g, `Delete IP set ${set}`, async () => {
    const entries = await pve.get<FirewallIpsetEntry[]>(fw(g, "ipset", set));
    for (const e of entries ?? []) await pve.del<null>(ipsetEntryPath(g, set, e.cidr));
    return pve.del<null>(fw(g, "ipset", set));
  });

export const createGuestAlias = (g: GuestRef, name: string, cidr: string, comment: string) =>
  guestWrite(g, `Create alias ${name}`, () => pve.post<null>(fw(g, "aliases"), { name, cidr, ...(comment ? { comment } : {}) }), { rethrow: true });

export const deleteGuestAlias = (g: GuestRef, alias: FirewallAlias) =>
  guestWrite(g, `Delete alias ${alias.name}`, () => pve.del<null>(fw(g, "aliases", alias.name), alias.digest ? { digest: alias.digest } : undefined));

export type BlockMethod = "rule" | "ipset";

/** Block incoming traffic from `cidr` on a guest: a DROP rule at the top, or an entry in
 *  the guest's `blocked` IP set (creating the set, and the top DROP rule for it, when
 *  missing). Every step re-reads what it changes, so each write carries a fresh digest. */
export async function blockIp(g: GuestRef, label: string, cidr: string, method: BlockMethod, comment: string): Promise<BlockResult | undefined> {
  return guestWrite(g, label, async () => {
    const res: BlockResult = { ...NO_BLOCK, excluded: [] };
    const readRules = () => pve.get<FirewallRule[]>(fw(g, "rules"));
    const switchOn = async (rule: FirewallRule) => {
      await pve.put(fw(g, "rules", rule.pos), { enable: 1, digest: rule.digest });
      res.enabledRule = true;
    };
    const addAtTop = async (rules: FirewallRule[], source: string, text: string) => {
      res.passedOver = hasDropFor(rules, source);
      await pve.post<null>(fw(g, "rules"), blockRuleBody(source, text, rules[0]?.digest));
      res.createdRule = true;
    };
    if (method === "rule") {
      const rules = await readRules();
      const blocking = findBlockRule(rules, cidr);
      if (blocking) return { ...res, already: true, by: blocking.source!.trim() };
      const off = findDisabledBlockRule(rules, cidr);
      if (off) await switchOn(off);
      else await addAtTop(rules, cidr, comment);
      return res;
    }
    const sets = await pve.get<FirewallIpset[]>(fw(g, "ipset"));
    if (!sets.some((s) => s.name === BLOCK_SET)) {
      await pve.post<null>(fw(g, "ipset"), { name: BLOCK_SET, comment: "Blocked from PocketPVE" });
      res.createdSet = true;
    }
    const entries = res.createdSet ? [] : await pve.get<FirewallIpsetEntry[]>(fw(g, "ipset", BLOCK_SET));
    const excludes = (e: FirewallIpsetEntry) => e.nomatch === 1 || e.nomatch === true || e.nomatch === "1";
    const same = entries.find((e) => sameCidr(e.cidr, cidr));
    res.excluded = entries.filter((e) => excludes(e) && !sameCidr(e.cidr, cidr) && cidrContains(cidr, e.cidr)).map((e) => e.cidr);
    if (same && !excludes(same)) res.already = true;
    else {
      // An excluded (nomatch) entry lets the address through: take it out first.
      if (same) {
        await pve.del<null>(ipsetEntryPath(g, BLOCK_SET, same.cidr));
        res.replaced = true;
      }
      await pve.post<null>(fw(g, "ipset", BLOCK_SET), { cidr: cidr.trim(), comment });
    }
    const rules = await readRules();
    if (!findBlockSetRule(rules, cidr)) {
      const off = findDisabledBlockSetRule(rules, cidr);
      if (off) await switchOn(off);
      else await addAtTop(rules, `+${BLOCK_SET}`, `Drop IP set ${BLOCK_SET} (PocketPVE)`);
    }
    return res;
  });
}
