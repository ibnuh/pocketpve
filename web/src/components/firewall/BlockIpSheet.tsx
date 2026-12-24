/** "Block this IP" on one guest: a DROP rule at the top for the address, or an entry in
 *  the guest's `blocked` IP set (created with its DROP rule when missing). Warns
 *  when the block would not apply. */
import { Ban } from "lucide-react";
import { useState } from "react";
import { BLOCK_SET, blockComment, blockMessage, blockTargetError } from "../../lib/firewall-edit.ts";
import { blockIp, useClusterFirewallOptions, useFirewallOptions } from "../../lib/firewall-queries.ts";
import type { BlockMethod } from "../../lib/firewall-queries.ts";
import { blockWarnings, nicLabel } from "../../lib/firewall.ts";
import { useGuestConfigNow } from "../../lib/guest-queries.ts";
import type { GuestRef } from "../../lib/guest-queries.ts";
import { useOnOpen } from "../../lib/hooks.ts";
import { toast } from "../../lib/toast.ts";
import { BottomSheet, Button, Meta, Segmented, TextField } from "../ui/index.ts";
import { Notice } from "../guest/shared.tsx";

export interface BlockTarget {
  g: GuestRef;
  /** "web-01" */
  name: string;
  /** "CT 9000" */
  who: string;
}

export function BlockIpSheet({
  open,
  onClose,
  target,
  ip,
  block,
}: {
  open: boolean;
  onClose: () => void;
  target: BlockTarget | undefined;
  /** Prefilled address (from a log line); empty to type one. */
  ip?: string | undefined;
  block: string | undefined;
}) {
  const [value, setValue] = useState(ip ?? "");
  const [method, setMethod] = useState<BlockMethod>("rule");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  useOnOpen(open, () => {
    setValue(ip ?? "");
    setTried(false);
    setBusy(false);
  });

  const guestOptions = useFirewallOptions(target ? { kind: "guest", g: target.g } : undefined);
  const clusterOptions = useClusterFirewallOptions();
  const config = useGuestConfigNow(target?.g);
  // Without a target the guest options hook answers with the datacenter's.
  const warnings = target ? blockWarnings(guestOptions, clusterOptions, config) : undefined;

  const error = blockTargetError(value);
  const cidr = value.trim();

  const submit = async () => {
    setTried(true);
    if (error || !target) return;
    setBusy(true);
    try {
      const res = await blockIp(target.g, `Block ${cidr} on ${target.name}`, cidr, method, blockComment(new Date()));
      const note = res && blockMessage(res, cidr, method);
      if (note) toast(note.title, { tone: "info", ...(note.detail ? { detail: note.detail } : {}) });
      if (res) onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title="Block an IP"
      subtitle={target ? <Meta items={[target.name, target.who]} /> : undefined}
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" full loading={busy} disabled={!!block || !target} icon={<Ban size={16} aria-hidden />} onClick={() => void submit()}>
            Block
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {block && <Notice tone="blocked">{block}</Notice>}
        <TextField
          label="IP address or CIDR"
          value={value}
          onChange={setValue}
          error={tried || cidr ? (cidr ? error : tried ? error : undefined) : undefined}
          mono
          placeholder="203.0.113.7"
          inputMode="text"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onEnter={() => void submit()}
        />
        <div className="space-y-2">
          <div className="text-13 font-medium text-fg-2">How</div>
          <Segmented<BlockMethod>
            className="w-full"
            label="How to block"
            items={[
              { value: "rule", label: "DROP rule" },
              { value: "ipset", label: `IP set ${BLOCK_SET}` },
            ]}
            value={method}
            onChange={setMethod}
          />
          <p className="text-13 text-fg-2">
            {method === "rule" ? (
              <>Adds an enabled rule at the top: incoming, DROP, from this address. An existing rule that blocks it is kept.</>
            ) : (
              <>
                Adds the address to this guest&apos;s IP set <span className="font-mono">{BLOCK_SET}</span>. The set, and one DROP rule at the top for{" "}
                <span className="font-mono">+{BLOCK_SET}</span>, are created when missing. Keeps the rule list short.
              </>
            )}
          </p>
        </div>
        {warnings?.checking && <p className="text-13 text-fg-3">Checking whether the block will apply…</p>}
        {warnings?.guestOff && (
          <Notice tone="warn">This guest&apos;s firewall is off: the block is saved but takes effect only once the firewall is enabled.</Notice>
        )}
        {warnings?.datacenterOff && (
          <Notice tone="warn">
            The datacenter firewall is off: the block is saved but takes effect only once it is switched on in the Proxmox web interface.
          </Notice>
        )}
        {!!warnings?.unfiltered.length && (
          <Notice tone="warn">
            {warnings.unfiltered.map(nicLabel).join(", ")} {warnings.unfiltered.length === 1 ? "does" : "do"} not set{" "}
            <span className="font-mono">firewall=1</span>: the block does not apply to traffic on{" "}
            {warnings.unfiltered.length === 1 ? "this network device" : "these network devices"}.
          </Notice>
        )}
        {!!warnings?.unread.length && <Notice tone="warn">Could not read {warnings.unread.join(", ")}: the block may have no effect.</Notice>}
      </div>
    </BottomSheet>
  );
}
