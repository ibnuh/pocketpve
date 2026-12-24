/**
 * Settings > Agents: API tokens for AI agents and bots (MCP or REST). Each token has a scope,
 * optional host and guest limits, a rate limit and a policy of which actions wait for the
 * owner's approval. The token itself is shown once, right after it is made.
 */
import { Bot, Copy, Hand, Plus, ShieldOff, Trash2 } from "lucide-react";
import { VerifySheet, needsVerify } from "./AppLock.tsx";
import { useSecurity } from "../../lib/auth.ts";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { errorMessage, ApiError } from "../../lib/api.ts";
import {
  APPROVAL_TEXT,
  SCOPES,
  SCOPE_TEXT,
  mcpSnippets,
  parseGuestLimit,
  useAgents,
  useCreateToken,
  useDeleteToken,
  usePendingApprovals,
  useRevokeToken,
  useUpdateToken,
  type AgentToken,
  type AgentsState,
  type ApprovalKey,
  type Scope,
  type TokenSettings,
} from "../../lib/agents.ts";
import { formatRelative } from "../../lib/format.ts";
import { toast } from "../../lib/toast.ts";
import { copyText } from "../guest/shared.tsx";
import {
  BottomSheet,
  Button,
  Card,
  ConfirmSheet,
  ErrorState,
  IconButton,
  ListRow,
  Meta,
  Section,
  Segmented,
  Select,
  Skeleton,
  Switch,
  TextField,
} from "../ui/index.ts";
import { rememberCount, rememberedCount } from "../../lib/remembered.ts";

const DAY = 86_400_000;
type Expiry = "keep" | "never" | "7" | "30" | "90" | "365";

const Note = ({ tone = "plain", children }: { tone?: "warn" | "plain"; children: ReactNode }) => (
  <p className={tone === "warn" ? "rounded-control bg-warn-soft px-3 py-2.5 text-sm leading-relaxed text-warn" : "text-sm leading-relaxed text-fg-2"}>{children}</p>
);

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** An end date is worth a place on the row only when it is near. */
const EXPIRES_SOON = 14 * DAY;

const ENDED_TEXT = { revoked: "Revoked", expired: "Expired", blocked: "Blocked: its maker may no longer sign in" };

/** The row says how it stands and when it was last used; the rest is in the edit sheet. */
function tokenSubtitle(t: AgentToken): ReactNode {
  const state = t.status === "active" ? SCOPE_TEXT[t.scope].label : ENDED_TEXT[t.status];
  const used = t.lastUsedAt ? `used ${formatRelative(t.lastUsedAt)}` : "never used";
  const exp = t.status === "active" && t.expiresAt && t.expiresAt - Date.now() < EXPIRES_SOON ? `expires ${dateFormat.format(t.expiresAt)}` : null;
  // Why it is blocked needs the whole line.
  return <Meta items={t.status === "blocked" ? [state] : [state, used, exp]} />;
}

/** The create / edit form. */
function TokenSheet({
  open,
  onClose,
  state,
  token,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  state: AgentsState;
  token: AgentToken | null;
  onCreated: (secret: string, name: string) => void;
}) {
  const create = useCreateToken();
  const update = useUpdateToken();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<Scope>("read");
  const [expiry, setExpiry] = useState<Expiry>("never");
  const [hosts, setHosts] = useState<string[] | null>(null);
  const [ids, setIds] = useState("");
  const [tags, setTags] = useState("");
  const [rate, setRate] = useState("");
  const [timeout, setTimeoutMin] = useState("");
  const [approval, setApproval] = useState<Record<ApprovalKey, boolean>>(state.defaults.approval);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(token?.name ?? "");
    setScope(token?.scope ?? "read");
    setExpiry(token ? "keep" : "never");
    setHosts(token?.hosts ?? null);
    setIds(token?.guests?.vmids.join(", ") ?? "");
    setTags(token?.guests?.tags.join(", ") ?? "");
    setRate(String(token?.ratePerMin ?? state.defaults.ratePerMin));
    setTimeoutMin(String(token?.approvalTimeoutMin ?? state.defaults.approvalTimeoutMin));
    setApproval(token?.approval ?? state.defaults.approval);
    setErrors({});
    // Only when the sheet opens: later polls must not reset what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, token?.id]);

  const multiHost = state.hosts.length > 1;

  const security = useSecurity();
  const [verify, setVerify] = useState(false);

  const save = async () => {
    const guests = parseGuestLimit(ids, tags);
    const local: Record<string, string> = {};
    if (guests && "error" in guests) local.guests = guests.error;
    if (!/^\d+$/.test(rate)) local.ratePerMin = "A whole number";
    if (!/^\d+$/.test(timeout)) local.approvalTimeoutMin = "A whole number of minutes";
    if (hosts && hosts.length === 0) local.hosts = "Pick at least one host";
    if (Object.keys(local).length) return setErrors(local);
    const settings: Partial<TokenSettings> = {
      name: name.trim(),
      scope,
      hosts,
      guests: guests as TokenSettings["guests"],
      ratePerMin: Number(rate),
      approvalTimeoutMin: Number(timeout),
      approval,
      ...(expiry === "keep" ? {} : { expiresAt: expiry === "never" ? null : Date.now() + Number(expiry) * DAY }),
    };
    setBusy(true);
    setErrors({});
    try {
      if (token) {
        await update.mutateAsync({ id: token.id, settings });
        toast("Token saved", { tone: "ok" });
        onClose();
      } else {
        const made = await create.mutateAsync(settings as TokenSettings);
        onClose();
        onCreated(made.secret, made.token.name);
      }
    } catch (e) {
      if (needsVerify(e) && security.data) setVerify(true);
      else if (e instanceof ApiError && e.errors) setErrors(e.errors);
      else toast(token ? "Could not save the token" : "Could not make the token", { tone: "error", detail: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const expiryOptions: { value: Expiry; label: string }[] = [
    ...(token ? [{ value: "keep" as const, label: token.expiresAt ? `Keep (${dateFormat.format(token.expiresAt)})` : "Keep (never)" }] : []),
    { value: "never", label: "Never" },
    { value: "7", label: "In 7 days" },
    { value: "30", label: "In 30 days" },
    { value: "90", label: "In 90 days" },
    { value: "365", label: "In a year" },
  ];

  return (
    <>
    <BottomSheet
      open={open}
      onClose={onClose}
      title={token ? `Edit ${token.name}` : "New agent token"}
      subtitle={
        token
          ? <Meta items={[`${token.prefix}…`, token.lastUsedAt ? `used ${formatRelative(token.lastUsedAt)}${token.lastIp ? ` from ${token.lastIp}` : ""}` : "never used"]} />
          : "For an AI agent or bot (MCP or REST)"
      }
      footer={
        <Button variant="primary" full loading={busy} disabled={!name.trim()} onClick={() => void save()}>
          {token ? "Save" : "Make token"}
        </Button>
      }
    >
      <div className="space-y-4">
        <TextField label="Name" value={name} onChange={setName} maxLength={40} placeholder="hermes" error={errors.name} hint="Shown in approvals, push notifications and the activity log." />
        <div>
          <p className="mb-1.5 text-13 font-medium text-fg-2">Scope</p>
          <Segmented label="Scope" items={SCOPES.map((s) => ({ value: s, label: SCOPE_TEXT[s].label }))} value={scope} onChange={setScope} className="w-full [&>button]:flex-1" />
          <p className="mt-1.5 text-xs leading-relaxed text-fg-3">{SCOPE_TEXT[scope].description}</p>
          {errors.scope && <p className="mt-1 text-xs text-err">{errors.scope}</p>}
        </div>
        <Select label="Expires" value={expiry} onChange={setExpiry} options={expiryOptions} error={errors.expiresAt} />
        {multiHost && (
          <div className="space-y-1">
            <p className="text-13 font-medium text-fg-2">Hosts</p>
            <Switch label="Every host" checked={hosts === null} onChange={(on) => setHosts(on ? null : state.hosts.map((h) => h.id))} />
            {hosts !== null &&
              state.hosts.map((h) => (
                <Switch
                  key={h.id}
                  label={h.name}
                  description={h.id}
                  checked={hosts.includes(h.id)}
                  onChange={(on) => setHosts(on ? [...hosts, h.id] : hosts.filter((x) => x !== h.id))}
                />
              ))}
            {errors.hosts && <p className="text-xs text-err">{errors.hosts}</p>}
          </div>
        )}
        <TextField label="Only these guests" value={ids} onChange={setIds} mono placeholder="All guests" hint="Guest ids, comma separated. Empty with no tags = every guest." error={errors.guests} />
        <TextField label="...or guests with these tags" value={tags} onChange={setTags} mono placeholder="agent-ok" hint="Proxmox tags, comma separated." />
        <div className="grid grid-cols-2 gap-3">
          <TextField label="Requests / min" value={rate} onChange={setRate} inputMode="numeric" error={errors.ratePerMin} />
          <TextField label="Approval timeout (min)" value={timeout} onChange={setTimeoutMin} inputMode="numeric" error={errors.approvalTimeoutMin} />
        </div>
        <div>
          <p className="text-13 font-medium text-fg-2">Needs your approval</p>
          <p className="mb-1 text-xs leading-relaxed text-fg-3">The agent gets "waiting for approval" and you get a push to approve or deny it. Reads never wait.</p>
          {(state.approvalKeys.length ? state.approvalKeys : (Object.keys(APPROVAL_TEXT) as ApprovalKey[])).map((k) => (
            <Switch
              key={k}
              label={APPROVAL_TEXT[k]?.label ?? k}
              description={APPROVAL_TEXT[k]?.description}
              checked={approval[k] !== false}
              onChange={(on) => setApproval({ ...approval, [k]: on })}
            />
          ))}
          {errors.approval && <p className="text-xs text-err">{errors.approval}</p>}
        </div>
      </div>
    </BottomSheet>
    {security.data && (
      <VerifySheet
        open={verify}
        state={security.data}
        reason="A new agent token, or more power for one, needs a fresh check: a token outlives this session, so a borrowed or stolen phone must not be able to make one."
        onClose={() => setVerify(false)}
        onVerified={() => {
          setVerify(false);
          void save();
        }}
      />
    )}
    </>
  );
}

function CopyBlock({ label, value, what }: { label: string; value: string; what: string }) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <p className="text-13 font-medium text-fg-2">{label}</p>
        <IconButton label={`Copy ${what}`} icon={<Copy size={18} />} onClick={() => void copyText(value, what)} />
      </div>
      <pre tabIndex={-1} className="overflow-x-auto rounded-control bg-surface-2 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all select-all">{value}</pre>
    </div>
  );
}

/** Shown once after a token is made: the secret and ready-made MCP configs. */
function RevealSheet({ secret, name, onClose }: { secret: string | null; name: string; onClose: () => void }) {
  const s = secret ? mcpSnippets(window.location.origin, secret) : null;
  return (
    <BottomSheet
      open={secret !== null}
      onClose={onClose}
      locked
      title={`Token for ${name}`}
      subtitle="Shown only now"
      footer={
        <Button variant="primary" full onClick={onClose}>
          I have saved it
        </Button>
      }
    >
      {s && secret && (
        <div className="space-y-4">
          <Note tone="warn">Copy it now. The server keeps only a hash: this token cannot be shown again. If it is lost, revoke it and make a new one.</Note>
          <CopyBlock label="Token" value={secret} what="Token" />
          <CopyBlock label="Claude Code (terminal)" value={s.claudeCode} what="Claude Code command" />
          <CopyBlock label="Claude Code .mcp.json, other MCP clients" value={s.json} what="MCP config" />
          <CopyBlock label="Claude Desktop (claude_desktop_config.json)" value={s.desktop} what="Claude Desktop config" />
          <Note>
            MCP endpoint <span tabIndex={-1} className="select-text font-mono text-13 break-all">{s.url}</span>. REST works too: send{" "}
            <span className="font-mono text-13">Authorization: Bearer …</span> to any allowed <span className="font-mono text-13">/api</span> route. Setup guide: docs/agents.md.
          </Note>
        </div>
      )}
    </BottomSheet>
  );
}

function TokenRow({ t, onEdit, onRevoke, onDelete }: { t: AgentToken; onEdit: () => void; onRevoke: () => void; onDelete: () => void }) {
  const live = t.status === "active";
  return (
    <ListRow
      leading={<Bot size={20} className={live ? "text-fg-2" : "text-fg-3"} aria-hidden />}
      title={t.name}
      subtitle={tokenSubtitle(t)}
      {...(live ? { onClick: onEdit } : {})}
      action={
        live ? (
          <IconButton label={`Revoke ${t.name}`} icon={<ShieldOff size={18} />} onClick={onRevoke} />
        ) : (
          <IconButton label={`Delete ${t.name}`} icon={<Trash2 size={18} />} onClick={onDelete} />
        )
      }
    />
  );
}

/** As tall as a TokenRow, which is taller than a skeleton row. */
function TokenPlaceholder() {
  const bar = (width: string) => <Skeleton className={`inline-block h-3 align-middle ${width}`} />;
  return <ListRow leading={<Skeleton className="size-5 rounded-full" />} title={bar("w-32")} subtitle={bar("w-48")} action={<span className="size-touch" />} />;
}

export function AgentSettings() {
  const q = useAgents();
  const pending = usePendingApprovals();
  const revoke = useRevokeToken();
  const remove = useDeleteToken();
  const [editing, setEditing] = useState<AgentToken | null>(null);
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<{ secret: string; name: string } | null>(null);
  const [revoking, setRevoking] = useState<AgentToken | null>(null);
  const [deleting, setDeleting] = useState<AgentToken | null>(null);

  const tokens = q.data?.tokens ?? [];
  const count = q.data?.tokens.length;
  useEffect(() => {
    if (count !== undefined) rememberCount("agentTokens", count);
  }, [count]);
  const sorted = [...tokens].sort((a, b) => Number(b.status === "active") - Number(a.status === "active") || b.createdAt - a.createdAt);

  return (
    <Section title="Agents">
      <Card pad="none">
        <ListRow
          leading={<Hand size={20} className={pending ? "text-warn" : "text-fg-2"} aria-hidden />}
          title="Approvals"
          subtitle={pending ? `${pending} waiting for you` : "Requests from agents that wait for you"}
          chevron
          to="/approvals"
        />
        {!q.data && q.isError ? (
          <div className="p-3">
            <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
          </div>
        ) : !q.data ? (
          <div role="status" aria-label="Loading" className="divide-y divide-line">
            {Array.from({ length: rememberedCount("agentTokens", 2) }, (_, i) => (
              <TokenPlaceholder key={i} />
            ))}
          </div>
        ) : (
          sorted.map((t) => (
            <TokenRow key={t.id} t={t} onEdit={() => setEditing(t)} onRevoke={() => setRevoking(t)} onDelete={() => setDeleting(t)} />
          ))
        )}
        <div className="p-3">
          <Button full icon={<Plus size={16} aria-hidden />} onClick={() => setCreating(true)} disabled={!q.data}>
            New agent token
          </Button>
        </div>
      </Card>
      <p className="mt-2 px-1 text-xs leading-relaxed text-fg-3">
        Let an AI agent or bot use PocketPVE (MCP or REST) instead of a Proxmox root token. Every action is in the activity log; risky ones wait for
        your approval. No token can open a console or shell, or change tokens and security settings.
      </p>

      {q.data && (
        <TokenSheet
          open={creating || editing !== null}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          state={q.data}
          token={editing}
          onCreated={(secret, name) => setRevealed({ secret, name })}
        />
      )}
      <RevealSheet secret={revealed?.secret ?? null} name={revealed?.name ?? ""} onClose={() => setRevealed(null)} />
      <ConfirmSheet
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title="Revoke this token?"
        subject={revoking?.name ?? ""}
        subjectDetail={revoking ? <Meta items={[`${revoking.prefix}…`, SCOPE_TEXT[revoking.scope].label]} /> : undefined}
        message="The agent is locked out at once and its pending approvals are cancelled. This cannot be undone."
        confirmLabel="Revoke token"
        onConfirm={async () => {
          if (!revoking) return;
          try {
            await revoke.mutateAsync(revoking.id);
            toast(`Revoked ${revoking.name}`, { tone: "ok" });
          } catch (e) {
            toast("Could not revoke the token", { tone: "error", detail: errorMessage(e) });
          }
        }}
      />
      <ConfirmSheet
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete this token?"
        subject={deleting?.name ?? ""}
        message="It disappears from this list. The activity log keeps what it did."
        confirmLabel="Delete token"
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await remove.mutateAsync(deleting.id);
          } catch (e) {
            toast("Could not delete the token", { tone: "error", detail: errorMessage(e) });
          }
        }}
      />
    </Section>
  );
}
