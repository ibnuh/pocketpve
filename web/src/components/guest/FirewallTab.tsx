import { ArrowDown, ArrowUp, Ellipsis, Pencil, ShieldOff, ToggleLeft, ToggleRight, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { moveBody } from "../../lib/firewall-edit.ts";
import {
  firewallEnabled,
  firewallPolicy,
  isGroupRule,
  netKeys,
  nicLabel,
  nicsWithoutFirewall,
  referencedGroups,
  ruleEnabled,
  ruleMatch,
  rulesSummary,
  sortRules,
} from "../../lib/firewall.ts";
import type { FirewallRule } from "../../lib/firewall.ts";
import {
  deleteGuestRule,
  moveGuestRule,
  setGuestFirewall,
  setGuestRule,
  useClusterFirewallOptions,
  useFirewallAliases,
  useFirewallIpsets,
  useFirewallOptions,
  useFirewallRules,
  useSecurityGroups,
} from "../../lib/firewall-queries.ts";
import type { FirewallScope } from "../../lib/firewall-queries.ts";
import { guestApi, useGuestConfig, useGuestConfigNow } from "../../lib/guest-queries.ts";
import { useLast } from "../../lib/hooks.ts";
import { useDesk } from "../../lib/media.ts";
import { GUEST_KIND, guestName } from "../../lib/guests.ts";
import { After, BottomSheet, Button, Card, ConfirmSheet, EmptyState, ErrorState, Freshness, IconButton, KeyValue, Meta, Section, Segmented, SheetAction, Skeleton, SkeletonRows } from "../ui/index.ts";
import { BlockIpSheet } from "../firewall/BlockIpSheet.tsx";
import { FirewallLog } from "../firewall/FirewallLog.tsx";
import { GuestSets } from "../firewall/GuestSets.tsx";
import { EnabledBadge, GroupList, PolicyValue, ReadOnlyRulesNote, RuleList, RuleSheet, RuleTable } from "../firewall/parts.tsx";
import { RuleFormSheet } from "../firewall/RuleForm.tsx";
import { useUrlParam } from "../node/url.ts";
import { Notice, SectionButton } from "./shared.tsx";
import type { GuestTabProps } from "./shared.tsx";

type View = "rules" | "sets" | "log";
const VIEWS: readonly View[] = ["rules", "sets", "log"];

export function FirewallTab({ g, gref, block }: GuestTabProps) {
  const scope = useMemo<FirewallScope>(() => ({ kind: "guest", g: gref }), [gref]);
  const options = useFirewallOptions(scope);
  const rules = useFirewallRules(scope);
  const aliases = useFirewallAliases(scope);
  const ipsets = useFirewallIpsets(scope);
  const cluster = useClusterFirewallOptions();
  const groups = useSecurityGroups();
  const config = useGuestConfig(gref);
  const configNow = useGuestConfigNow(gref);
  const [view, setView] = useUrlParam<View>("fw", "rules", VIEWS);
  const [confirm, setConfirm] = useState<"enable" | "disable" | undefined>();
  const [picked, setPicked] = useState<number | undefined>();
  const [busyRule, setBusyRule] = useState(false);
  const [form, setForm] = useState<{ rule?: FirewallRule } | undefined>();
  const [deleting, setDeleting] = useState<FirewallRule | undefined>();
  const [blockIp, setBlockIp] = useState<{ ip: string } | undefined>();
  const [menu, setMenu] = useState<number | undefined>();
  const lastMenu = useLast(menu);
  const desk = useDesk();

  const kind = GUEST_KIND[g.type];
  const name = guestName(g);
  const who = `${kind.short} ${g.vmid}`;

  if (!options.data) {
    return options.isError ? (
      <ErrorState error={options.error} onRetry={() => void options.refetch()} retrying={options.isFetching} />
    ) : (
      <div className="space-y-4">
        <Skeleton className="h-28 rounded-card desk:h-[58px]" />
        <Card pad="none">
          <SkeletonRows count={4} />
        </Card>
      </div>
    );
  }

  const on = firewallEnabled(options.data);
  const clusterOn = cluster.data ? firewallEnabled(cluster.data) : undefined;
  const policyIn = firewallPolicy(options.data, "in");
  const policyOut = firewallPolicy(options.data, "out");
  const nics = nicsWithoutFirewall(configNow.data);
  const nicKeys = config.data ? netKeys(config.data) : undefined;
  const list = sortRules(rules.data ?? []);
  const rule = picked === undefined ? undefined : list.find((r) => r.pos === picked);
  const used = referencedGroups(list);
  const groupComments = new Map((groups.data ?? []).map((x) => [x.group, x.comment]));
  const target = { g: gref, name, who };

  const withRule = async (fn: () => Promise<unknown>) => {
    setBusyRule(true);
    try {
      await fn();
    } finally {
      setBusyRule(false);
      setPicked(undefined);
    }
  };
  const toggleRule = (r: FirewallRule) => {
    const enable = !ruleEnabled(r);
    return withRule(() => setGuestRule(gref, `${enable ? "Enable" : "Disable"} rule #${r.pos} on ${name}`, r, enable));
  };
  const move = (r: FirewallRule, dir: "up" | "down") => {
    const body = moveBody(r, dir, list.length);
    if (!body) return;
    return withRule(() => moveGuestRule(gref, `Move rule #${r.pos} ${dir} on ${name}`, r.pos, body));
  };
  const openSheet = (next: () => void) => {
    setPicked(undefined);
    setMenu(undefined);
    next();
  };
  const menuRule = list.find((r) => r.pos === lastMenu);
  const fwButton = (
    <Button
      size="sm"
      variant={on ? "danger-soft" : "secondary"}
      icon={on ? <ToggleLeft size={16} aria-hidden /> : <ToggleRight size={16} aria-hidden />}
      disabled={!!block}
      onClick={() => setConfirm(on ? "disable" : "enable")}
    >
      {on ? "Disable" : "Enable"}
    </Button>
  );
  /** What can be done with a rule: the rows of the detail sheet and of the desktop row menu. */
  const ruleActions = (rule: FirewallRule) => (
    <>
      {!isGroupRule(rule) && (
        <SheetAction
          icon={<Pencil size={18} aria-hidden />}
          label="Edit rule"
          disabled={!!block || busyRule}
          onClick={() => openSheet(() => setForm({ rule }))}
        />
      )}
      <SheetAction
        icon={<ArrowUp size={18} aria-hidden />}
        label="Move up"
        description={rule.pos === 0 ? "Already the first rule" : `Becomes rule #${rule.pos - 1}, checked earlier`}
        disabled={!!block || busyRule || rule.pos === 0}
        onClick={() => {
          setMenu(undefined);
          void move(rule, "up");
        }}
      />
      <SheetAction
        icon={<ArrowDown size={18} aria-hidden />}
        label="Move down"
        description={rule.pos >= list.length - 1 ? "Already the last rule" : `Becomes rule #${rule.pos + 1}, checked later`}
        disabled={!!block || busyRule || rule.pos >= list.length - 1}
        onClick={() => {
          setMenu(undefined);
          void move(rule, "down");
        }}
      />
      <SheetAction
        icon={ruleEnabled(rule) ? <ToggleLeft size={18} aria-hidden /> : <ToggleRight size={18} aria-hidden />}
        label={ruleEnabled(rule) ? "Disable rule" : "Enable rule"}
        description={ruleEnabled(rule) ? "The rule stays in the list but no longer matches" : "The rule matches traffic again"}
        disabled={!!block || busyRule}
        onClick={() => {
          setMenu(undefined);
          void toggleRule(rule);
        }}
      />
      <SheetAction
        icon={<Trash2 size={18} aria-hidden />}
        label="Delete rule"
        tone="danger"
        disabled={!!block || busyRule}
        onClick={() => openSheet(() => setDeleting(rule))}
      />
    </>
  );

  return (
    <div>
      {clusterOn === false && (
        <Notice tone="warn" className="mb-3">
          The datacenter firewall is off, so nothing on this page is applied. It is switched on in the Proxmox web interface (Datacenter, Firewall,
          Options).
        </Notice>
      )}
      {nics.length > 0 && (
        <Notice tone={on ? "warn" : "info"} className="mb-3">
          {nics.map(nicLabel).join(", ")} {nics.length === 1 ? "does" : "do"} not set <span className="font-mono">firewall=1</span>: the guest firewall
          does not filter {nics.length === 1 ? "this network device" : "these network devices"}. Tick Firewall on the device in the Proxmox web
          interface to change that.
        </Notice>
      )}

      <Section title="Guest firewall" action={<Freshness className="text-xs" updatedAt={options.dataUpdatedAt} stale={options.isError} />}>
        {desk ? (
          <Card pad="none">
            <div className="flex min-h-14 items-center gap-8 px-gutter py-2.5 text-14">
              <EnabledBadge on={on} />
              <span className="flex items-center gap-2">
                <span className="text-fg-2">Input policy</span>
                <PolicyValue {...policyIn} />
              </span>
              <span className="flex items-center gap-2">
                <span className="text-fg-2">Output policy</span>
                <PolicyValue {...policyOut} />
              </span>
              <span className="ml-auto">{fwButton}</span>
            </div>
          </Card>
        ) : (
          <Card pad="none">
            <div className="flex min-h-14 items-center gap-3 px-gutter py-2.5">
              <span className="min-w-0 flex-1">
                <EnabledBadge on={on} />
              </span>
              {fwButton}
            </div>
            <KeyValue
              items={[
                { label: "Input policy", value: <PolicyValue {...policyIn} /> },
                { label: "Output policy", value: <PolicyValue {...policyOut} /> },
              ]}
            />
          </Card>
        )}
        {block && (
          <Notice tone="blocked" className="mt-2">
            {block}
          </Notice>
        )}
      </Section>

      <Segmented<View>
        label="Firewall sections"
        className="mt-5 mb-4 w-full desk:max-w-md"
        items={[
          { value: "rules", label: "Rules" },
          { value: "sets", label: "Sets & aliases" },
          { value: "log", label: "Log" },
        ]}
        value={view}
        onChange={(v) => setView(v)}
      />

      {view === "rules" && (
        <>
          <Section
            title={rules.data ? rulesSummary(list) : "Rules"}
            action={
              <span className="flex items-center gap-3">
                <SectionButton onClick={() => setBlockIp({ ip: "" })} disabled={!!block || !rules.data}>
                  Block IP
                </SectionButton>
                <SectionButton onClick={() => setForm({})} disabled={!!block || !rules.data}>
                  Add rule
                </SectionButton>
              </span>
            }
          >
            {!rules.data ? (
              rules.isError ? (
                <ErrorState error={rules.error} onRetry={() => void rules.refetch()} retrying={rules.isFetching} />
              ) : desk ? (
                <RuleTable rules={undefined} actionsClass="w-28" actions={() => null} />
              ) : (
                <Card pad="none">
                  <SkeletonRows count={3} />
                </Card>
              )
            ) : list.length === 0 ? (
              <EmptyState
                icon={<ShieldOff size={22} aria-hidden />}
                title="No rules"
                description={`With no rules the input policy (${policyIn.value}) decides for all incoming traffic once the firewall is on.`}
              />
            ) : desk ? (
              <RuleTable
                rules={list}
                onOpen={(r) => setPicked(r.pos)}
                onMenu={(r) => setMenu(r.pos)}
                actionsClass="w-28"
                actions={(r) => (
                  <>
                    {!isGroupRule(r) && (
                      <IconButton label={`Edit rule #${r.pos}`} icon={<Pencil size={16} />} className="size-8" disabled={!!block || busyRule} onClick={() => setForm({ rule: r })} />
                    )}
                    <IconButton
                      label={`${ruleEnabled(r) ? "Disable" : "Enable"} rule #${r.pos}`}
                      icon={ruleEnabled(r) ? <ToggleRight size={16} /> : <ToggleLeft size={16} />}
                      className="size-8"
                      disabled={!!block || busyRule}
                      onClick={() => void toggleRule(r)}
                    />
                    <IconButton label={`More actions for rule #${r.pos}`} icon={<Ellipsis size={16} />} className="size-8" onClick={() => setMenu(r.pos)} />
                  </>
                )}
              />
            ) : (
              <RuleList rules={list} onOpen={(r) => setPicked(r.pos)} />
            )}
          </Section>

          <After ready={!rules.isPending}>
            {used.length > 0 && (
              <Section title="Security groups">
                <GroupList groups={used.map((name) => ({ name, comment: groupComments.get(name) }))} />
              </Section>
            )}

            <ReadOnlyRulesNote>
              Security groups, the firewall options and the node and datacenter firewall are changed in the Proxmox web interface.
            </ReadOnlyRulesNote>
          </After>
        </>
      )}

      {view === "sets" && (
        <GuestSets g={gref} scope={scope} subtitle={<Meta items={[name, who]} />} who={`${who} on ${g.node}`} aliases={aliases.data} ipsets={ipsets.data} block={block} />
      )}

      {view === "log" && (
        <div className="mt-4">
          <FirewallLog
            path={guestApi(gref, "firewall", "log")}
            showGuest={false}
            blockFor={() => ({ label: `DROP it on ${name} (${who})`, blocked: block })}
            onBlock={(_, ip) => setBlockIp({ ip })}
          />
        </div>
      )}

      <RuleSheet rule={rule} onClose={() => setPicked(undefined)} subtitle={<Meta items={[name, who]} />}>
        {rule && (
          <div className="pt-1">
            {block && (
              <Notice tone="blocked" className="mx-gutter mt-2 mb-1">
                {block}
              </Notice>
            )}
            {ruleActions(rule)}
          </div>
        )}
      </RuleSheet>

      {desk && menuRule && (
        <BottomSheet pad="none" desktopMode="menu" open={menu !== undefined} onClose={() => setMenu(undefined)} title={`Rule #${menuRule.pos}`}>
          {block && (
            <Notice tone="blocked" className="mx-2 my-1">
              {block}
            </Notice>
          )}
          {ruleActions(menuRule)}
        </BottomSheet>
      )}

      <RuleFormSheet
        open={!!form}
        onClose={() => setForm(undefined)}
        g={gref}
        scope={scope}
        subtitle={name}
        rule={form?.rule}
        digest={list[0]?.digest}
        nics={nicKeys}
        block={block}
      />

      <BlockIpSheet open={!!blockIp} onClose={() => setBlockIp(undefined)} target={target} ip={blockIp?.ip} block={block} />

      <ConfirmSheet
        open={!!deleting}
        onClose={() => setDeleting(undefined)}
        onConfirm={() => (deleting ? deleteGuestRule(gref, `Delete rule #${deleting.pos} on ${name}`, deleting) : undefined)}
        title="Delete rule?"
        subject={deleting ? `Rule #${deleting.pos}: ${deleting.action} ${ruleMatch(deleting)}` : ""}
        subjectDetail={deleting?.comment ? <Meta items={[deleting.comment, who]} /> : `${who} on ${g.node}`}
        message="The rules below it move up one place. This cannot be undone here."
        confirmLabel={deleting ? `Delete rule #${deleting.pos}` : "Delete rule"}
        tone="danger"
        blocked={block}
      />

      <ConfirmSheet
        open={!!confirm}
        onClose={() => setConfirm(undefined)}
        onConfirm={() => setGuestFirewall(gref, `${confirm === "disable" ? "Disable" : "Enable"} firewall of ${name}`, confirm === "enable", options.data?.digest)}
        title={confirm === "disable" ? "Disable the firewall?" : "Enable the firewall?"}
        subject={name}
        subjectDetail={`${who} on ${g.node}`}
        message={
          confirm === "disable"
            ? "None of this guest's rules apply any more and its traffic is no longer filtered. The rules themselves are kept."
            : `This guest's rules start to apply. Incoming traffic that no rule accepts meets the input policy (${policyIn.value}), which can cut off access to the guest.`
        }
        confirmLabel={confirm === "disable" ? `Disable firewall of ${who}` : `Enable firewall of ${who}`}
        tone={confirm === "disable" ? "danger" : "default"}
        blocked={block}
      />
    </div>
  );
}
