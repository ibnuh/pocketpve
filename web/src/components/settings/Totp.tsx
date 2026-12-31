/** Settings > Security > Authenticator app: enrol, turn off, and the recovery codes. */
import { Copy, ShieldCheck, ShieldOff, Smartphone } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { renderSVG } from "uqr";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { disableTotp, enableTotp, newRecoveryCodes, startTotp, totpOffMessage, type SecurityState } from "../../lib/auth.ts";
import { toast } from "../../lib/toast.ts";
import { copyText } from "../guest/shared.tsx";
import { Note, PasswordField, PasswordSheet, formatDate, passwordError, useVerifyStep } from "./security-parts.tsx";
import { BottomSheet, Button, Card, Gap, ListRow, Section, TextField } from "../ui/index.ts";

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

export function Totp({ state, refresh }: { state: SecurityState; refresh: () => void }) {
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
        message={totpOffMessage(state)}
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
