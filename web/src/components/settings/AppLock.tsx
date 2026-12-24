/**
 * Settings > Security > App lock, for this device: lock after 1, 5, 15 or 60 minutes in the
 * background or idle, and "Lock now". The server enforces it (lib/applock.ts). Turning it off
 * or making it longer needs a passkey or the password again when the last check is more than
 * five minutes old.
 */
import { KeyRound, Lock, LogIn } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import { LOCK_CHOICES, lockNow, setLockMinutes, verifyWithPassword, verifyWithPasskey } from "../../lib/applock.ts";
import { loadWebAuthn, passkeyError, passkeysSupported, startOidc, type SecurityState } from "../../lib/auth.ts";
import { useSession } from "../../lib/queries.ts";
import { toast } from "../../lib/toast.ts";
import { BottomSheet, Button, Card, Section, Segmented, TextField } from "../ui/index.ts";

type Choice = "0" | `${(typeof LOCK_CHOICES)[number]}`;
const ITEMS: { value: Choice; label: string }[] = [
  { value: "0", label: "Off" },
  { value: "1", label: "1" },
  { value: "5", label: "5" },
  { value: "15", label: "15" },
  { value: "60", label: "60" },
];

export const needsVerify = (e: unknown) => e instanceof ApiError && e.status === 403 && (e.need === "verify" || e.message === "Verify it is you first");

/** Asks for a passkey, the password or the identity provider again; `reason` says why. */
export function VerifySheet({
  open,
  onClose,
  onVerified,
  state,
  reason = "A weaker app lock needs a fresh check, so a borrowed or stolen phone cannot turn it off.",
}: {
  open: boolean;
  onClose: () => void;
  onVerified: () => void;
  state: SecurityState;
  reason?: string;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"password" | "code">("password");
  const [busy, setBusy] = useState<"password" | "passkey" | null>(null);
  const [error, setError] = useState<string>();
  const passkey = passkeysSupported() && state.passkeys.some((p) => p.rpId === state.rpId);
  const canPassword = !state.oidc?.only && state.passwordLogin !== "refused";

  useEffect(() => {
    if (open && passkey) void loadWebAuthn().catch(() => {});
  }, [open, passkey]);

  useEffect(() => {
    if (!open) return;
    setPassword("");
    setCode("");
    setStep("password");
    setError(undefined);
  }, [open]);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!password || busy) return;
    setBusy("password");
    setError(undefined);
    try {
      const res = await verifyWithPassword(password, step === "code" ? code.trim() : undefined);
      if (res.need === "totp") setStep("code");
      else onVerified();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 403 && /^Wrong/.test(err.message) ? `${err.message}.` : errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const withPasskey = async () => {
    setBusy("passkey");
    setError(undefined);
    try {
      await verifyWithPasskey();
      onVerified();
    } catch (e) {
      const text = e instanceof ApiError ? errorMessage(e) : passkeyError(e);
      if (text) setError(text);
    } finally {
      setBusy(null);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      locked={busy !== null}
      title="Verify it is you"
      footer={
        canPassword ? (
          <Button variant="primary" full loading={busy === "password"} disabled={!password || (step === "code" && !code.trim())} onClick={() => void submit()}>
            {step === "code" ? "Verify code" : "Verify password"}
          </Button>
        ) : undefined
      }
    >
      <form className="space-y-4" onSubmit={(e) => void submit(e)}>
        <p className="text-sm leading-relaxed text-fg-2">{reason}</p>
        {passkey && (
          <Button full loading={busy === "passkey"} onClick={() => void withPasskey()} icon={<KeyRound size={18} aria-hidden />}>
            Verify with a passkey
          </Button>
        )}
        {state.oidc && (
          <>
            <Button full onClick={() => startOidc("unlock")} icon={<LogIn size={18} aria-hidden />}>
              Verify with {state.oidc.name}
            </Button>
            <p className="text-13 leading-relaxed text-fg-3">This leaves the page. Come back to Settings and try again within 5 minutes.</p>
          </>
        )}
        {canPassword && step === "password" && (
          <TextField
            label="Password"
            id="lock-verify-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(v) => {
              setPassword(v);
              setError(undefined);
            }}
            error={error}
          />
        )}
        {canPassword && step === "code" && (
          <TextField
            label="Authentication code"
            id="lock-verify-code"
            autoComplete="one-time-code"
            mono
            autoFocus
            value={code}
            onChange={setCode}
            hint="From your authenticator app, or a recovery code."
            error={error}
          />
        )}
        {!canPassword && !passkey && !state.oidc && (
          <p className="text-sm leading-relaxed text-fg-2">Open PocketPVE at an address where your passkey works, then try again.</p>
        )}
        {!canPassword && error && <p tabIndex={-1} className="select-text text-sm text-err">{error}</p>}
      </form>
    </BottomSheet>
  );
}

export function AppLockSettings({ state }: { state: SecurityState }) {
  const me = useSession();
  const minutes = me?.lock?.minutes ?? null;
  const [pending, setPending] = useState<number | null>(null);
  const [verify, setVerify] = useState(false);

  const apply = async (next: number) => {
    setPending(next);
    try {
      await setLockMinutes(next);
      toast(next ? `App lock: after ${next === 60 ? "1 hour" : `${next} min`}` : "App lock turned off", { tone: "ok" });
      setPending(null);
    } catch (e) {
      if (needsVerify(e)) setVerify(true);
      else {
        toast("Could not change the app lock", { tone: "error", detail: errorMessage(e) });
        setPending(null);
      }
    }
  };

  return (
    <Section title="App lock">
      <Card>
        <div className="space-y-3">
          <p className="text-13 font-medium text-fg-2">
            Lock this device after (minutes)
          </p>
          <Segmented<Choice>
            label="Lock this device after, in minutes"
            className="w-full"
            items={ITEMS}
            value={String(pending ?? minutes ?? 0) as Choice}
            onChange={(v) => void apply(Number(v))}
          />
          <p className="text-13 leading-relaxed text-fg-2">
            {minutes
              ? `This device locks after ${minutes === 60 ? "an hour" : `${minutes} min`} in the background or without a touch. The server refuses every request from it until you unlock with a passkey, the password or your identity provider.`
              : "Lock this device after some time in the background or without a touch. Only this phone or browser; others keep their own setting."}
          </p>
          {minutes !== null && (
            <Button full onClick={() => void lockNow()} icon={<Lock size={18} aria-hidden />}>
              Lock now
            </Button>
          )}
        </div>
      </Card>
      <VerifySheet
        open={verify}
        state={state}
        onClose={() => {
          setVerify(false);
          setPending(null);
        }}
        onVerified={() => {
          setVerify(false);
          if (pending !== null) void apply(pending);
        }}
      />
    </Section>
  );
}
