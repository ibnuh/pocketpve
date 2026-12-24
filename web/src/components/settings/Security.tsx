/**
 * Settings > Security: passkeys (add, rename, remove) and the optional authenticator-app
 * codes (TOTP) with their recovery codes. Adding or removing a factor, or turning codes off,
 * asks for the password again (OIDC_ONLY: a fresh passkey or OIDC check instead). Where the
 * password alone no longer signs in, the server can also ask for the verify step first.
 * A passkey works only on the address (host name) it was made on.
 */
import { Copy, KeyRound, LogIn, LogOut, Pencil, Plus, ShieldCheck, ShieldOff, Smartphone, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { renderSVG } from "uqr";
import { ApiError, errorMessage } from "../../lib/api.ts";
import {
  addPasskey,
  defaultPasskeyName,
  disableTotp,
  enableTotp,
  newRecoveryCodes,
  passkeyError,
  loadWebAuthn,
  passkeysSupported,
  removePasskey,
  renamePasskey,
  securityKey,
  signOutOthers,
  startTotp,
  useSecurity,
  type Passkey,
  type SecurityState,
} from "../../lib/auth.ts";
import { formatRelative } from "../../lib/format.ts";
import { toast } from "../../lib/toast.ts";
import { copyText } from "../guest/shared.tsx";
import { AppLockSettings, VerifySheet, needsVerify } from "./AppLock.tsx";
import {
  After,
  BottomSheet,
  Button,
  Card,
  ConfirmSheet,
  ErrorState,
  Gap,
  IconButton,
  KeyValue,
  ListRow,
  Section,
  Skeleton,
  StatusBadge,
  TextField,
} from "../ui/index.ts";

const Note = ({ tone = "plain", children }: { tone?: "warn" | "plain"; children: ReactNode }) => (
  <p className={tone === "warn" ? "rounded-control bg-warn-soft px-3 py-2.5 text-sm leading-relaxed text-warn" : "text-sm leading-relaxed text-fg-2"}>{children}</p>
);

function passwordError(e: unknown): string {
  if (e instanceof ApiError && e.status === 403 && e.message === "Wrong password") return "Wrong password.";
  if (e instanceof ApiError && e.status === 429) return "Too many failed attempts. Wait a few minutes and try again.";
  return errorMessage(e);
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const formatDate = (ms: number | null) => (ms ? dateFormat.format(ms) : "-");

/** The password field every sensitive action starts with. */
function PasswordField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string | undefined }) {
  return (
    <TextField
      label="Password"
      id="security-password"
      type="password"
      autoComplete="current-password"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      value={value}
      onChange={onChange}
      error={error}
    />
  );
}

/** The verify step for a change to how one signs in: `ask` opens it when the server wants
 *  it, and `retry` runs once it passed. */
function useVerifyStep(state: SecurityState, retry: () => void) {
  const [open, setOpen] = useState(false);
  return {
    ask: (e: unknown) => {
      const wanted = needsVerify(e);
      if (wanted) setOpen(true);
      return wanted;
    },
    sheet: (
      <VerifySheet
        open={open}
        state={state}
        reason="Changing how you sign in needs a fresh check, so a borrowed or stolen phone cannot do it."
        onClose={() => setOpen(false)}
        onVerified={() => {
          setOpen(false);
          retry();
        }}
      />
    ),
  };
}

/** Asks for the password, then runs `action` with it; keeps the sheet open on a wrong one. */
function PasswordSheet({
  open,
  onClose,
  title,
  message,
  confirmLabel,
  danger,
  action,
  state,
}: {
  state: SecurityState;
  open: boolean;
  onClose: () => void;
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  action: (password: string) => Promise<void>;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  /** OIDC_ONLY: there is no password; the server asks for the verify step instead. */
  const noPassword = !!state.oidc?.only;
  useEffect(() => {
    if (open) {
      setPassword("");
      setError(undefined);
    }
  }, [open]);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if ((!password && !noPassword) || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await action(password);
    } catch (err) {
      if (!verify.ask(err)) setError(passwordError(err));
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
        title={title}
        footer={
          <Button variant={danger ? "danger" : "primary"} full loading={busy} disabled={!password && !noPassword} onClick={() => void submit()}>
            {confirmLabel}
          </Button>
        }
      >
        <form className="space-y-4" onSubmit={(e) => void submit(e)}>
          <Note>{message}</Note>
          {noPassword ? error && <p tabIndex={-1} className="select-text text-sm text-err">{error}</p> : <PasswordField value={password} onChange={setPassword} error={error} />}
        </form>
      </BottomSheet>
      {verify.sheet}
    </>
  );
}

/** Shows recovery codes once, with copy; the sheet stays until the user says they saved them. */
function RecoveryCodesSheet({ codes, onClose }: { codes: string[] | null; onClose: () => void }) {
  return (
    <BottomSheet
      open={codes !== null}
      onClose={onClose}
      locked
      title="Save your recovery codes"
      subtitle="Each works once, instead of a code from the app"
      footer={
        <Button variant="primary" full onClick={onClose}>
          I have saved them
        </Button>
      }
    >
      <div className="space-y-4">
        <Note>
          Keep them somewhere safe, away from this phone (a password manager, or on paper). They are shown only now: the
          server keeps only a hash of each.
        </Note>
        <ol tabIndex={-1} className="grid select-text grid-cols-2 gap-2 rounded-card bg-surface-2 p-3 font-mono text-15" data-testid="recovery-codes">
          {codes?.map((c) => (
            <li key={c} className="num text-center">
              {c}
            </li>
          ))}
        </ol>
        <Button full icon={<Copy size={16} aria-hidden />} onClick={() => void copyText(codes?.join("\n") ?? "", "Recovery codes")}>
          Copy all
        </Button>
      </div>
    </BottomSheet>
  );
}

// ---- Passkeys ----------------------------------------------------------------------------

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
  /** OIDC_ONLY: the server asked for a fresh check before removing this passkey. */
  const [verify, setVerify] = useState<Passkey | null>(null);
  // Kept while the sheets animate out.
  const lastConfirm = useRef<Passkey | null>(null);
  if (confirm) lastConfirm.current = confirm;
  const shown = confirm ?? lastConfirm.current;
  const oidcOnly = !!state.oidc?.only;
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
        {oidcOnly ? (
          <>
            <ConfirmSheet
              open={confirm !== null}
              onClose={() => setConfirm(null)}
              title="Remove this passkey?"
              subject={shown?.name}
              subjectDetail={shown?.origin}
              message={REMOVE_MESSAGE}
              confirmLabel="Remove passkey"
              onConfirm={async () => {
                if (!confirm) return;
                try {
                  await removePasskey(confirm.id);
                  removed();
                } catch (err) {
                  // Without a password the server wants a recent passkey or OIDC check.
                  if (needsVerify(err)) setVerify(confirm);
                  else toast("Could not remove the passkey", { tone: "error", detail: errorMessage(err) });
                }
              }}
            />
            <VerifySheet
              open={verify !== null}
              onClose={() => setVerify(null)}
              state={state}
              reason="Removing a passkey needs a fresh check that it is you, so a borrowed or stolen phone cannot take away your way in."
              onVerified={() => {
                const p = verify;
                setVerify(null);
                if (!p) return;
                removePasskey(p.id).then(removed, (err: unknown) =>
                  toast("Could not remove the passkey", { tone: "error", detail: errorMessage(err) }),
                );
              }}
            />
          </>
        ) : (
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
        )}
    </>
  );
}

function Passkeys({ state, refresh }: { state: SecurityState; refresh: () => void }) {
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

// ---- Authenticator app (TOTP) ----------------------------------------------------------

function qrDataUrl(text: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderSVG(text, { border: 2, pixelSize: 8 }))}`;
}

/** Enrolment: password, then scan and confirm a code, then the recovery codes. */
function TotpSetupSheet({ open, onClose, onEnabled, state }: { open: boolean; onClose: () => void; onEnabled: (codes: string[]) => void; state: SecurityState }) {
  const noPassword = !!state.oidc?.only;
  const [stage, setStage] = useState<"password" | "scan">("password");
  const [password, setPassword] = useState("");
  const [secret, setSecret] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) {
      setStage("password");
      setPassword("");
      setSecret(null);
      setCode("");
      setError(undefined);
    }
  }, [open]);

  const begin = async (e?: FormEvent) => {
    e?.preventDefault();
    if ((!password && !noPassword) || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      setSecret(await startTotp(password));
      setPassword("");
      setStage("scan");
    } catch (err) {
      if (!verify.ask(err)) setError(passwordError(err));
    } finally {
      setBusy(false);
    }
  };

  const finish = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!code.trim() || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const { recoveryCodes } = await enableTotp(code.trim());
      onEnabled(recoveryCodes);
    } catch (err) {
      setError(err instanceof ApiError && err.status === 429 ? passwordError(err) : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const grouped = secret?.secret.replace(/(.{4})/g, "$1 ").trim();
  const verify = useVerifyStep(state, () => void begin());

  return (
    <>
      <BottomSheet
        open={open}
        onClose={onClose}
        locked={busy}
        title="Set up an authenticator app"
        subtitle={stage === "password" ? "Step 1 of 2" : "Step 2 of 2"}
        footer={
          stage === "password" ? (
            <Button variant="primary" full loading={busy} disabled={!password && !noPassword} onClick={() => void begin()}>
              Continue
            </Button>
          ) : (
            <Button variant="primary" full loading={busy} disabled={!code.trim()} onClick={() => void finish()}>
              Turn on
            </Button>
          )
        }
      >
        {stage === "password" ? (
          <form className="space-y-4" onSubmit={(e) => void begin(e)}>
            <Note>
              After this, signing in with the password also needs a 6-digit code from an app such as 1Password, Bitwarden,
              Google Authenticator or Aegis. Passkey sign-in does not need the code.
            </Note>
            {noPassword ? error && <p tabIndex={-1} className="select-text text-sm text-err">{error}</p> : <PasswordField value={password} onChange={setPassword} error={error} />}
          </form>
        ) : (
          <form className="space-y-4" onSubmit={(e) => void finish(e)}>
            <Note>Scan the code with your authenticator app, or enter the key by hand. Then type the code it shows.</Note>
            {secret && (
              <div className="flex flex-col items-center gap-3">
                {/* White behind the code in every theme: scanners need the contrast. */}
                <img src={qrDataUrl(secret.uri)} alt="QR code for the authenticator app" width={200} height={200} className="rounded-control bg-white p-1" />
                <button
                  type="button"
                  className="pressable min-h-touch rounded-control bg-surface-2 px-3 py-2 font-mono text-13 break-all"
                  onClick={() => void copyText(secret.secret, "Key")}
                  aria-label="Copy the key"
                  data-testid="totp-secret"
                >
                  {grouped}
                </button>
              </div>
            )}
            <TextField
              label="Code from the app"
              id="totp-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              mono
              maxLength={8}
              value={code}
              onChange={setCode}
              error={error}
            />
          </form>
        )}
      </BottomSheet>
      {verify.sheet}
    </>
  );
}

function Totp({ state, refresh }: { state: SecurityState; refresh: () => void }) {
  const [sheet, setSheet] = useState<"setup" | "disable" | "codes" | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const { totp } = state;

  return (
    <Section title="Authenticator app">
      <Card pad="none">
        {totp.enabled ? (
          <ListRow
            leading={<ShieldCheck size={18} className="text-ok" aria-hidden />}
            title="Codes are on"
            subtitle={
              <span className="whitespace-normal">
                Since {formatDate(totp.enabledAt)}<Gap />{totp.recoveryCodesLeft} recovery code{totp.recoveryCodesLeft === 1 ? "" : "s"} left
              </span>
            }
            align="start"
          />
        ) : (
          <ListRow
            leading={<Smartphone size={18} className="text-fg-3" aria-hidden />}
            title="Codes are off"
            subtitle={<span className="whitespace-normal">Ask for a code from an authenticator app whenever someone signs in with the password.</span>}
            align="start"
          />
        )}
        <div className="space-y-3 p-3">
          {totp.enabled && totp.recoveryCodesLeft <= 2 && (
            <Note tone="warn">Only {totp.recoveryCodesLeft} recovery code{totp.recoveryCodesLeft === 1 ? "" : "s"} left. Make new ones.</Note>
          )}
          {totp.enabled ? (
            <div className="flex flex-wrap gap-2">
              <Button className="min-w-40 flex-1" onClick={() => setSheet("codes")}>
                New recovery codes
              </Button>
              <Button variant="danger-soft" className="min-w-40 flex-1" onClick={() => setSheet("disable")} icon={<ShieldOff size={16} aria-hidden />}>
                Turn off
              </Button>
            </div>
          ) : (
            <Button full onClick={() => setSheet("setup")} icon={<Smartphone size={18} aria-hidden />}>
              Set up authenticator app
            </Button>
          )}
        </div>
      </Card>

      <TotpSetupSheet
        state={state}
        open={sheet === "setup"}
        onClose={() => setSheet(null)}
        onEnabled={(c) => {
          setSheet(null);
          setCodes(c);
          refresh();
        }}
      />
      <PasswordSheet
        state={state}
        open={sheet === "disable"}
        onClose={() => setSheet(null)}
        title="Turn off codes?"
        message="Signing in with the password will no longer ask for a code, and the recovery codes stop working. Signed-in sessions stay signed in."
        confirmLabel="Turn off codes"
        danger
        action={async (password) => {
          await disableTotp(password);
          setSheet(null);
          toast("Authenticator codes turned off", { tone: "ok" });
          refresh();
        }}
      />
      <PasswordSheet
        state={state}
        open={sheet === "codes"}
        onClose={() => setSheet(null)}
        title="New recovery codes"
        message="You get 10 new codes, and the old ones stop working."
        confirmLabel="Make new codes"
        action={async (password) => {
          const r = await newRecoveryCodes(password);
          setSheet(null);
          setCodes(r.recoveryCodes);
          refresh();
        }}
      />
      <RecoveryCodesSheet codes={codes} onClose={() => setCodes(null)} />
    </Section>
  );
}

// ---- Section -----------------------------------------------------------------------------

const METHOD: Record<SecurityState["method"], string> = {
  password: "password",
  "password+2fa": "password and code",
  passkey: "passkey",
  oidc: "OIDC",
};

/** OIDC sign-in as configured on the server (OIDC_*): read only here. */
function OidcCard({ oidc }: { oidc: NonNullable<SecurityState["oidc"]> }) {
  const rules = [
    oidc.rules.subjects && `${oidc.rules.subjects} subject${oidc.rules.subjects === 1 ? "" : "s"}`,
    oidc.rules.emails && `${oidc.rules.emails} e-mail address${oidc.rules.emails === 1 ? "" : "es"}`,
    oidc.rules.groups.length && `group${oidc.rules.groups.length === 1 ? "" : "s"} ${oidc.rules.groups.join(", ")} (claim “${oidc.rules.groupsClaim}”)`,
  ].filter(Boolean);
  return (
    <Card pad="none">
      <ListRow
        leading={<LogIn size={18} className="text-ok" aria-hidden />}
        title={`Sign in with ${oidc.name}`}
        subtitle={<span className="whitespace-normal">OpenID Connect{oidc.only ? ", the only way in besides passkeys (OIDC_ONLY)" : ""}</span>}
        trailing={<StatusBadge tone="ok" label="on" />}
        align="start"
      />
      <KeyValue
        items={[
          { label: "Issuer", value: oidc.issuer, mono: true, wrap: true },
          { label: "Client", value: `${oidc.clientId}${oidc.publicClient ? " (public, PKCE)" : ""}`, mono: true, wrap: true },
          { label: "Redirect URI", value: oidc.redirectUri, mono: true, wrap: true },
          { label: "Allowed", value: rules.join("; "), wrap: true },
        ]}
      />
    </Card>
  );
}

function Policy({ state }: { state: SecurityState }) {
  const badge = state.oidc?.only ? (
    <StatusBadge tone="ok" label="no password (OIDC_ONLY)" />
  ) : state.passwordLogin === "password" ? (
    <StatusBadge tone="warn" label="password, no code" />
  ) : state.passwordLogin === "password+totp" ? (
    <StatusBadge tone="ok" label="password + code" />
  ) : (
    <StatusBadge tone="ok" label="passkey only" />
  );
  const otherOnly = state.passkeys.length > 0 && !state.passkeys.some((p) => p.rpId === state.rpId);
  return (
    <div className="space-y-3">
      <Card>
        <div className="flex items-center justify-between gap-3">
          <span className="text-15">Sign-in</span>
          {badge}
        </div>
        <p className="mt-1 text-13 text-fg-2">
          This session signed in with {METHOD[state.method]}
          {state.user ? ` as ${state.user}` : ""}.
        </p>
      </Card>
      {state.oidc && <OidcCard oidc={state.oidc} />}
      {state.require2fa && state.passwordLogin === "password" && (
        <Note tone="warn">
          AUTH_REQUIRE_2FA is on: as soon as you add a passkey or turn on codes, the password alone stops signing in.
        </Note>
      )}
      {state.passwordLogin === "refused" && otherOnly && (
        <Note tone="warn">
          Password sign-in is off (AUTH_REQUIRE_2FA) and none of your passkeys works on this address. Add one here, or turn on
          authenticator codes, before this session ends.
        </Note>
      )}
    </div>
  );
}

// ---- Other devices -----------------------------------------------------------------------

function OtherDevices({ state }: { state: SecurityState }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button full variant="danger-soft" onClick={() => setOpen(true)} icon={<LogOut size={16} aria-hidden />}>
        Sign out other devices
      </Button>
      <PasswordSheet
        state={state}
        open={open}
        onClose={() => setOpen(false)}
        title="Sign out other devices?"
        message={`Every other phone and browser has to sign in again, and turn notifications on again. ${state.oidc ? `Passkeys added with ${state.oidc.name} work again after a sign-in with it. ` : ""}Agent tokens are not affected.`}
        confirmLabel="Sign out other devices"
        danger
        action={async (password) => {
          await signOutOthers(password);
          setOpen(false);
          toast("Other devices signed out", { tone: "ok" });
        }}
      />
    </>
  );
}

/** `children` follow these sections and wait for them: their length is not known before. */
export function SecuritySettings({ children }: { children?: React.ReactNode }) {
  const q = useSecurity();
  const qc = useQueryClient();
  const refresh = () => void qc.invalidateQueries({ queryKey: securityKey });

  return (
    <>
        <Section title="Security">
          {!q.data && q.isError ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} retrying={q.isFetching} />
          ) : !q.data ? (
            <Skeleton className="h-24 w-full" />
          ) : (
            <div className="space-y-3">
              <Policy state={q.data} />
              <OtherDevices state={q.data} />
            </div>
          )}
        </Section>
        {q.data && <Passkeys state={q.data} refresh={refresh} />}
        {q.data && <Totp state={q.data} refresh={refresh} />}
        {q.data && <AppLockSettings state={q.data} />}
        <After ready={!q.isPending}>{children}</After>
    </>
  );
}
