/** Settings > Security > Passkeys: add, rename, remove. A passkey works only on the address it was made on. */
import { KeyRound, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { addPasskey, defaultPasskeyName, loadWebAuthn, passkeyError, passkeysSupported, removePasskey, renamePasskey, type Passkey, type SecurityState } from "../../lib/auth.ts";
import { formatRelative } from "../../lib/format.ts";
import { useLast } from "../../lib/hooks.ts";
import { toast } from "../../lib/toast.ts";
import { Note, PasswordField, PasswordSheet, formatDate, passwordError, useVerifyStep } from "./security-parts.tsx";
import { BottomSheet, Button, Card, Gap, IconButton, ListRow, Section, StatusBadge, TextField } from "../ui/index.ts";

const REMOVE_MESSAGE =
  "It stops working for sign-in here. Sessions already signed in stay signed in: use Sign out other devices to end them. Also delete it from your phone or password manager.";

function AddPasskeySheet({ open, onClose, onAdded, state }: { open: boolean; onClose: () => void; onAdded: () => void; state: SecurityState }) {
  const noPassword = !!state.oidc?.only;
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<{ password?: string; other?: string }>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setName(defaultPasskeyName());
      setPassword("");
      setError({});
    }
  }, [open]);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if ((!password && !noPassword) || busy) return;
    setBusy(true);
    setError({});
    try {
      await addPasskey(password, name.trim() || "Passkey");
      toast("Passkey added", { tone: "ok" });
      onAdded();
      onClose();
    } catch (err) {
      if (verify.ask(err)) return;
      if (err instanceof ApiError && ((err.status === 403 && err.message === "Wrong password") || err.status === 429)) setError({ password: passwordError(err) });
      else {
        const text = passkeyError(err);
        if (text) setError({ other: text });
      }
    } finally {
      setBusy(false);
    }
  };

  const verify = useVerifyStep(state, () => void submit());

  return (
    <>
      <BottomSheet
        open={open}
        onClose={onClose}
        locked={busy}
        title="Add a passkey"
        subtitle={`For ${window.location.host}`}
        footer={
          <Button variant="primary" full loading={busy} disabled={!password && !noPassword} onClick={() => void submit()} icon={<KeyRound size={18} aria-hidden />}>
            Create passkey
          </Button>
        }
      >
        <form className="space-y-4" onSubmit={(e) => void submit(e)}>
          <Note>
            Your phone or password manager keeps the passkey and unlocks it with your face, fingerprint or screen lock. It
            works only on this address ({window.location.host}); add one on each address you use.
          </Note>
          <TextField label="Name" id="passkey-name" value={name} onChange={setName} maxLength={64} />
          {!noPassword && <PasswordField value={password} onChange={setPassword} error={error.password} />}
          {/* With two fields, Enter (the phone keyboard's "Go") needs a submit button. */}
          <button type="submit" hidden />
          {error.other && <p tabIndex={-1} className="select-text rounded-control bg-err-soft px-3 py-2.5 text-sm leading-relaxed">{error.other}</p>}
        </form>
      </BottomSheet>
      {verify.sheet}
    </>
  );
}

function PasskeySheet({
  passkey,
  onClose,
  onChanged,
  state,
}: {
  passkey: Passkey | null;
  onClose: () => void;
  onChanged: () => void;
  state: SecurityState;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Passkey | null>(null);
  // Kept while the sheets animate out.
  const shown = useLast(confirm);
  useEffect(() => {
    if (passkey) setName(passkey.name);
  }, [passkey]);

  const removed = () => {
    toast("Passkey removed", { tone: "ok" });
    onChanged();
  };

  const save = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!passkey || !name.trim() || busy) return;
    setBusy(true);
    try {
      await renamePasskey(passkey.id, name.trim());
      onChanged();
      onClose();
    } catch (err) {
      toast("Could not rename the passkey", { tone: "error", detail: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
        <BottomSheet
          open={passkey !== null}
          onClose={onClose}
          title="Passkey"
          subtitle={passkey?.origin}
          footer={
            <div className="flex gap-2">
              <Button
                variant="danger-soft"
                full
                icon={<Trash2 size={16} aria-hidden />}
                onClick={() => {
                  setConfirm(passkey);
                  onClose();
                }}
              >
                Remove
              </Button>
              <Button variant="primary" full loading={busy} disabled={!name.trim() || name.trim() === passkey?.name} onClick={() => void save()}>
                Save name
              </Button>
            </div>
          }
        >
          <form onSubmit={(e) => void save(e)}>
            <TextField label="Name" id="passkey-rename" value={name} onChange={setName} maxLength={64} />
          </form>
        </BottomSheet>
        <PasswordSheet
          state={state}
          open={confirm !== null}
          onClose={() => setConfirm(null)}
          title="Remove this passkey?"
          message={
            <>
              <span className="font-medium text-fg">{shown?.name}</span> ({shown?.origin}). {REMOVE_MESSAGE}
            </>
          }
          confirmLabel="Remove passkey"
          danger
          action={async (password) => {
            if (!confirm) return;
            await removePasskey(confirm.id, password);
            setConfirm(null);
            removed();
          }}
        />
    </>
  );
}

export function Passkeys({ state, refresh }: { state: SecurityState; refresh: () => void }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Passkey | null>(null);
  const supported = passkeysSupported();
  const here = state.rpId;
  useEffect(() => {
    if (adding && supported) void loadWebAuthn().catch(() => {});
  }, [adding, supported]);
  const sorted = useMemo(
    () => [...state.passkeys].sort((a, b) => Number(b.rpId === here) - Number(a.rpId === here) || b.createdAt - a.createdAt),
    [state.passkeys, here],
  );

  return (
    <Section title="Passkeys">
      <Card pad="none">
        {sorted.length === 0 && (
          <ListRow
            leading={<KeyRound size={18} className="text-fg-3" aria-hidden />}
            title="No passkeys"
            subtitle={<span className="whitespace-normal">Sign in with your face, fingerprint or screen lock instead of typing the password.</span>}
            align="start"
          />
        )}
        {sorted.map((p) => (
          <ListRow
            key={p.id}
            leading={<KeyRound size={18} className={p.rpId === here ? "text-accent" : "text-fg-3"} aria-hidden />}
            title={p.name}
            subtitle={
              <span className="flex flex-col items-start">
                <span tabIndex={-1} className="max-w-full select-text truncate font-mono text-xs">{p.origin}</span>
                <span className="whitespace-normal">
                  Added {formatDate(p.createdAt)}<Gap />{p.lastUsedAt ? `used ${formatRelative(p.lastUsedAt)}` : "never used"}
                </span>
                {p.rpId !== here && <StatusBadge tone="off" label="other address" className="mt-1" />}
              </span>
            }
            action={<IconButton label={`Edit ${p.name}`} icon={<Pencil size={18} />} onClick={() => setEditing(p)} />}
            align="start"
          />
        ))}
        <div className="p-3">
          {supported ? (
            <Button full onClick={() => setAdding(true)} icon={<Plus size={18} aria-hidden />}>
              Add a passkey
            </Button>
          ) : (
            <Note tone="warn">
              Passkeys need a secure address: HTTPS with a host name (not an IP address), or localhost. Open PocketPVE that way to add one.
            </Note>
          )}
        </div>
      </Card>
      <AddPasskeySheet open={adding} onClose={() => setAdding(false)} onAdded={refresh} state={state} />
      <PasskeySheet passkey={editing} onClose={() => setEditing(null)} onChanged={refresh} state={state} />
    </Section>
  );
}
