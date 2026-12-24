/** Edit a guest's startup order and delays. Loaded on first use. */
import { useState } from "react";
import type { ReactNode } from "react";
import { errorMessage, pve } from "../../lib/api.ts";
import { guestApi } from "../../lib/guest-queries.ts";
import type { GuestConfig, GuestRef } from "../../lib/guest-queries.ts";
import { useOnOpen } from "../../lib/hooks.ts";
import { runTask } from "../../lib/tasks.ts";
import { BottomSheet, Button, TextField } from "../ui/index.ts";
import { STALE_CONFIG, isStaleConfig } from "./netconfig.ts";
import { Notice } from "./shared.tsx";
import { startupErrors, startupForm, startupValue } from "./startup.ts";
import type { StartupForm } from "./startup.ts";

const FIELDS: { key: keyof StartupForm; label: string; hint: string }[] = [
  { key: "order", label: "Order", hint: "Lower numbers start first and shut down last. Guests without one start after those that have one." },
  { key: "up", label: "Up delay (seconds)", hint: "Wait after starting this guest before the next one." },
  { key: "down", label: "Down delay (seconds)", hint: "How long to wait for it to shut down. Proxmox waits 180 when empty." },
];

export default function StartupSheet({
  open,
  onClose,
  gref,
  cfg,
  name,
  subtitle,
  block,
}: {
  open: boolean;
  onClose: () => void;
  gref: GuestRef;
  cfg: GuestConfig;
  name: string;
  subtitle: ReactNode;
  block: string | undefined;
}) {
  // Read once on opening: the digest belongs to these values.
  const [start, setStart] = useState(cfg);
  const [form, setForm] = useState(() => startupForm(cfg.startup));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  useOnOpen(open, () => {
    setStart(cfg);
    setForm(startupForm(cfg.startup));
    setBusy(false);
    setMessage(undefined);
  });
  const errors = startupErrors(form);
  const value = startupValue(start.startup, form);
  const dirty = value !== String(start.startup ?? "");
  const onboot = Number(start.onboot ?? 0) === 1;

  const save = async () => {
    setBusy(true);
    setMessage(undefined);
    const digest = typeof start.digest === "string" ? { digest: start.digest } : {};
    try {
      await runTask(`${name}: startup order saved`, () => pve.put(guestApi(gref, "config"), { ...(value ? { startup: value } : { delete: "startup" }), ...digest }), { rethrow: true });
      onClose();
    } catch (e) {
      const text = errorMessage(e);
      setMessage(isStaleConfig(text) ? STALE_CONFIG : text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy}
      title="Startup order"
      subtitle={subtitle}
      footer={
        <div className="flex gap-3">
          <Button full onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" full loading={busy} disabled={!!block || !dirty || Object.keys(errors).length > 0} onClick={() => void save()}>
            {dirty ? "Save" : "No changes"}
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {block && <Notice tone="blocked">{block}</Notice>}
        {!onboot && (
          <Notice tone="warn">Start at boot is off, so the order and up delay do nothing when the host boots. The order and down delay still count when the host shuts down.</Notice>
        )}
        {FIELDS.map((f) => (
          <TextField
            key={f.key}
            label={f.label}
            hint={f.hint}
            value={form[f.key]}
            onChange={(v) => {
              setForm((x) => ({ ...x, [f.key]: v }));
              setMessage(undefined);
            }}
            error={errors[f.key]}
            inputMode="numeric"
            autoComplete="off"
            placeholder="not set"
            disabled={!!block}
          />
        ))}
        {message && (
          <Notice tone="warn" copyable>
            {message}
          </Notice>
        )}
      </div>
    </BottomSheet>
  );
}
