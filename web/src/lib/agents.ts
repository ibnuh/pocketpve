/**
 * Agent API tokens and the approvals they wait for (docs/agents.md). Owner-side only: the
 * token itself is shown once, right after it is made, and never stored in the browser.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { app, request } from "./api.ts";
import { formatTimeLeft } from "./format.ts";

export type Scope = "read" | "operate" | "admin";
export const SCOPES: Scope[] = ["read", "operate", "admin"];

export const SCOPE_TEXT: Record<Scope, { label: string; description: string }> = {
  read: { label: "Read", description: "Status, metrics, tasks, alerts and logs. No changes." },
  operate: { label: "Operate", description: "Read, plus start, shut down, reboot, snapshots, backups now and acknowledging alerts." },
  admin: { label: "Admin", description: "Everything the app can do, under the same server guards. Never consoles, shells or security settings." },
};

export type ApprovalKey =
  | "start"
  | "stop"
  | "shutdown"
  | "reboot"
  | "snapshot"
  | "backup"
  | "rollback"
  | "delete"
  | "restore"
  | "network"
  | "firewall"
  | "nodePower"
  | "alerts"
  | "config";

export const APPROVAL_TEXT: Record<ApprovalKey, { label: string; description?: string }> = {
  start: { label: "Start" },
  stop: { label: "Stop", description: "Hard stop, suspend and HA changes" },
  shutdown: { label: "Shut down" },
  reboot: { label: "Reboot", description: "Also reset" },
  snapshot: { label: "Create snapshot" },
  backup: { label: "Back up now" },
  rollback: { label: "Roll back a snapshot" },
  delete: { label: "Delete", description: "Any delete, and changes to node disks" },
  restore: { label: "Restore a backup" },
  network: { label: "Network changes", description: "Edit, apply and revert" },
  firewall: { label: "Firewall changes" },
  nodePower: { label: "Host power", description: "Reboot or shut down a node, stop all, Wake-on-LAN" },
  alerts: { label: "Alert actions", description: "Acknowledge, snooze, dismiss" },
  config: { label: "Any other change", description: "Configuration, storage, services ..." },
};

export interface GuestLimit {
  vmids: number[];
  tags: string[];
}

export interface AgentToken {
  id: string;
  name: string;
  prefix: string;
  scope: Scope;
  hosts: string[] | null;
  guests: GuestLimit | null;
  ratePerMin: number;
  approval: Record<ApprovalKey, boolean>;
  approvalTimeoutMin: number;
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  lastIp: string | null;
  /** `blocked`: the OIDC user who made it may no longer sign in. */
  status: "active" | "expired" | "revoked" | "blocked";
}

export interface AgentsState {
  tokens: AgentToken[];
  hosts: { id: string; name: string }[];
  scopes: Scope[];
  approvalKeys: ApprovalKey[];
  defaults: { approval: Record<ApprovalKey, boolean>; ratePerMin: number; approvalTimeoutMin: number };
  pending: number;
}

export type TokenSettings = Pick<AgentToken, "name" | "scope" | "hosts" | "guests" | "ratePerMin" | "approval" | "approvalTimeoutMin" | "expiresAt">;

export type ApprovalStatus = "pending" | "approved" | "executed" | "failed" | "denied" | "expired" | "cancelled";

export interface Approval {
  id: string;
  tokenId: string;
  tokenName: string;
  hostId: string;
  hostName: string;
  action: string;
  summary: string;
  guest?: { type: "qemu" | "lxc"; vmid: number; name?: string };
  node?: string;
  paramKeys: string[];
  /** The parameters as they will be sent, in full; `value` null is a secret. Missing from an older server. */
  params?: { name: string; value: string | null }[];
  method: string;
  path: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  result: { status: number; upid?: string; data?: unknown; message?: string } | null;
}

export const agentKeys = { tokens: ["agents"] as const, approvals: ["approvals"] as const };

const tokensQuery = {
  queryKey: agentKeys.tokens,
  queryFn: ({ signal }: { signal: AbortSignal }) => app.get<AgentsState>("agents", signal),
};

export function useAgents() {
  return useQuery(tokensQuery);
}

/** Only a live token can ask for an approval: without one the badge looks far less often.
 *  Until the tokens are known it keeps the normal pace. */
export const approvalsPollMs = (tokens: Pick<AgentsState, "tokens"> | undefined, pending: number): number =>
  pending === 0 && tokens && !tokens.tokens.some((t) => t.status === "active") ? 60_000 : 10_000;

/** Polls while the app is visible (react-query pauses hidden tabs) and on return to it. */
export function useApprovals() {
  // Read again on return: a token may have been made on another device.
  const tokens = useQuery({ ...tokensQuery, staleTime: 60_000 }).data;
  return useQuery({
    queryKey: agentKeys.approvals,
    queryFn: ({ signal }) => app.get<{ approvals: Approval[]; pending: number }>("approvals", signal),
    refetchInterval: (q) => approvalsPollMs(tokens, q.state.data?.pending ?? 0),
  });
}

/** Requests waiting for the owner, for badges. */
export function usePendingApprovals(): number {
  return useApprovals().data?.pending ?? 0;
}

function useInvalidate() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: agentKeys.tokens });
    void qc.invalidateQueries({ queryKey: agentKeys.approvals });
  };
}

export function useCreateToken() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (s: TokenSettings) => app.post<{ token: AgentToken; secret: string }>("agents", s),
    onSuccess: invalidate,
  });
}

export function useUpdateToken() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, settings }: { id: string; settings: Partial<TokenSettings> }) =>
      request<AgentToken>("PUT", `/api/agents/${encodeURIComponent(id)}`, { body: settings }),
    onSuccess: invalidate,
  });
}

export function useRevokeToken() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (id: string) => app.post<AgentToken>(`agents/${encodeURIComponent(id)}/revoke`), onSuccess: invalidate });
}

export function useDeleteToken() {
  const invalidate = useInvalidate();
  return useMutation({ mutationFn: (id: string) => request<{ removed: boolean }>("DELETE", `/api/agents/${encodeURIComponent(id)}`), onSuccess: invalidate });
}

export function useDecideApproval() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: "approve" | "deny" }) => app.post<Approval>(`approvals/${encodeURIComponent(id)}/${decision}`),
    onSuccess: invalidate,
  });
}

/** How long an approval still waits: "40 s left", "42 min left", "12 h left". */
export function approvalTimeLeft(ms: number): string {
  if (ms <= 0) return "timing out";
  if (ms < 60_000) return `${Math.ceil(ms / 1000)} s left`;
  return `${formatTimeLeft(ms, 0)} left`;
}

/** Text a bot sent, with what cannot be seen (any blank but a plain space, too) or turns the reading direction around spelled out. */
export const spellOut = (text: string): string =>
  text.replace(/(?! )[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, (c) => (c === "\n" ? "\\n" : `\\u{${c.codePointAt(0)!.toString(16)}}`));

/** The card's sentence, without `suffix` (the host has its own line). It holds names a bot chose. */
export function approvalTitle(summary: string, suffix: string): string {
  const what = spellOut(summary.endsWith(suffix) ? summary.slice(0, -suffix.length) : summary);
  return what.charAt(0).toUpperCase() + what.slice(1);
}

/** A value longer than this is shown shortened until the owner asks for all of it. */
export const SHOWN_AT_FIRST = 2000;

/** The start of a long value, never ending in half a character. */
export const shortened = (value: string): string => value.slice(0, /[\ud800-\udbff]/.test(value.charAt(SHOWN_AT_FIRST - 1)) ? SHOWN_AT_FIRST - 1 : SHOWN_AT_FIRST);

/** Whether a long value has not been shown in full yet: nothing is approved unseen. */
export const hasUnseen = (params: Approval["params"], shown: ReadonlySet<string>): boolean =>
  !!params?.some((p) => p.value !== null && p.value.length > SHOWN_AT_FIRST && !shown.has(p.name));

/** What waits, oldest first (a new request must not push the one under your thumb down), and the last decisions. */
export function sortApprovals<T extends Pick<Approval, "status" | "createdAt">>(list: readonly T[]): { waiting: T[]; done: T[] } {
  const waits = (a: T) => a.status === "pending" || a.status === "approved";
  return { waiting: list.filter(waits).sort((a, b) => a.createdAt - b.createdAt), done: list.filter((a) => !waits(a)).slice(0, 50) };
}

/** How long Approve ignores a press after the cards moved. */
export const SETTLE_MS = 700;

/** Watches the waiting cards (one key each, in order). When one that was shown is no longer in its
 *  place, or looks different, another may have slid under the finger: `settling` says to ignore
 *  Approve for a moment. A card added at the end moves nothing. */
export function cardSettler(now: () => number = () => performance.now()) {
  let shown: readonly string[] = [];
  let movedAt = -Infinity;
  return {
    show(keys: readonly string[]): void {
      if (shown.some((key, i) => keys[i] !== key)) movedAt = now();
      shown = keys;
    },
    settling: (): boolean => now() - movedAt < SETTLE_MS,
  };
}

/** Actions whose title does not say what exactly changes: their request line is shown from the start. */
export const VAGUE_ACTIONS = /^(pve\.(write|delete)|guest\.(change|firewall|agent|remote-migrate)|node\.(status|network|firewall|disks|config)|storage\.change|backup\.(job|job-delete|prune)|cluster\.(firewall|ha))$/;

/** Actions whose approval goes through a confirm step (they take something down or undo work). */
export const RISKY_ACTIONS = /^(guest\.(stop|shutdown|reboot|reset|suspend|delete|restore|remote-migrate)|snapshot\.(rollback|delete)|backup\.(risky|prune|job-delete)|(volume|pve)\.delete|node\.|wol\.|guest\.firewall|cluster\.)/;

/** "/api/pve/..." -> the MCP endpoint and config snippets for this origin. */
export function mcpSnippets(origin: string, token: string) {
  const url = `${origin}/api/mcp`;
  return {
    url,
    claudeCode: `claude mcp add --transport http pocketpve ${url} --header "Authorization: Bearer ${token}"`,
    json: JSON.stringify({ mcpServers: { pocketpve: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
    /** Claude Desktop speaks stdio to local servers: the mcp-remote bridge carries the header. */
    desktop: JSON.stringify(
      {
        mcpServers: {
          pocketpve: {
            command: "npx",
            args: ["-y", "mcp-remote", url, "--header", "Authorization:${POCKETPVE_AUTH}"],
            env: { POCKETPVE_AUTH: `Bearer ${token}` },
          },
        },
      },
      null,
      2,
    ),
  };
}

/** Comma/space separated ids and tags from the guest-limit fields; null when both are empty. */
export function parseGuestLimit(ids: string, tags: string): GuestLimit | null | { error: string } {
  const idParts = ids.split(/[\s,;]+/).filter(Boolean);
  const tagParts = tags.split(/[\s,;]+/).filter(Boolean);
  if (!idParts.length && !tagParts.length) return null;
  if (!idParts.every((p) => /^\d{3,9}$/.test(p))) return { error: "Guest ids are numbers like 104" };
  if (!tagParts.every((t) => /^[A-Za-z0-9_.+-]{1,64}$/.test(t))) return { error: "Tags are letters, digits and _.+-" };
  return { vmids: idParts.map(Number), tags: tagParts };
}
