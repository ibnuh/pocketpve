/**
 * The app lock screen: shown instead of the whole app (nothing behind it stays mounted, so
 * consoles close and no data is on screen) while the server says this session is locked.
 * Unlock with a passkey (user verification), the password (and code), or OIDC.
 */
import { ArrowLeft, KeyRound, Lock, LockKeyhole, LogIn, LogOut } from "lucide-react";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { forgetPush } from "../lib/alerts.ts";
import { ApiError, errorMessage } from "../lib/api.ts";
import { canUsePasskey, unlockWithPasskey, unlockWithPassword } from "../lib/applock.ts";
import { loadWebAuthn, logout, noPasswordHint, onPageRestored, passkeyError, startOidc, takeOidcError, unlockError } from "../lib/auth.ts";
import type { LockedMe } from "../lib/pve-types.ts";
import { clearSession, useMe } from "../lib/queries.ts";
import { Button, TextField } from "./ui/index.ts";

export function LockScreen({ me }: { me: LockedMe }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"password" | "code">("password");
  const [busy, setBusy] = useState<"password" | "passkey" | "oidc" | "out" | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [outError, setOutError] = useState<string>();
  const passkey = canUsePasskey(me);
  const { password: canPassword, oidc } = me.unlock;
  const hint = noPasswordHint("unlock", { ...me.unlock, passkey });
  // "Lock now" without an answer from the server: how to unlock is not known yet.
  const { isError: unreachable, refetch } = useMe();
  useEffect(() => {
    if (!unreachable) return;
    const timer = setInterval(() => document.visibilityState === "visible" && void refetch({ cancelRefetch: false }), 3000);
    return () => clearInterval(timer);
  }, [unreachable, refetch]);

  // Fetch the passkey library now, so tapping "Unlock with passkey" does not wait for it.
  useEffect(() => {
    if (passkey) void loadWebAuthn().catch(() => {});
  }, [passkey]);

  useEffect(() => {
    const text = takeOidcError();
    if (text) setError(text);
  }, []);

  // Back from the identity provider with the browser's Back button.
  useEffect(() => onPageRestored(() => setBusy((b) => (b === "oidc" ? null : b))), []);

  const withPasskey = async () => {
    setBusy("passkey");
    setError(undefined);
    try {
      await unlockWithPasskey();
    } catch (e) {
      const text = e instanceof ApiError ? unlockError(e, "password") : passkeyError(e);
      if (text) setError(text);
    } finally {
      setBusy(null);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy || (step === "code" && !code.trim())) return;
    setBusy("password");
    setError(undefined);
    try {
      const res = await unlockWithPassword(password, step === "code" ? code.trim() : undefined);
      if (res.need === "totp") setStep("code");
    } catch (err) {
      setError(unlockError(err, step));
    } finally {
      setBusy(null);
    }
  };

  const signOut = async () => {
    setBusy("out");
    setOutError(undefined);
    try {
      await logout();
    } catch (e) {
      setOutError(`Could not sign out. ${errorMessage(e)}`);
      setBusy(null);
      return;
    }
    void forgetPush().catch(() => {});
    clearSession();
  };

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[400px] flex-col justify-center px-6 pb-[max(var(--sab),24px)] pt-[max(var(--sat),24px)]">
      <div className="mb-8 flex flex-col items-center text-center">
        <div className="mb-4 flex size-[72px] items-center justify-center rounded-[18px] border border-line bg-surface">
          <Lock size={30} className="text-accent" aria-hidden />
        </div>
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">PocketPVE is locked</h1>
        <p className="mt-1 text-sm text-fg-2">
          {me.lock.minutes ? `Locked after ${me.lock.minutes} min away or idle. ` : ""}Verify it is you to go on.
        </p>
      </div>

      {unreachable && (
        <p role="status" className="mb-4 rounded-control bg-warn-soft px-3 py-2.5 text-center text-sm leading-relaxed">
          Cannot reach the PocketPVE server. Trying again…
        </p>
      )}

      {hint && <p className="mb-4 text-center text-sm leading-relaxed">{hint}</p>}

      <div className="space-y-3">
        {passkey && (
          <Button variant="primary" size="lg" full loading={busy === "passkey"} onClick={() => void withPasskey()} icon={<KeyRound size={18} aria-hidden />}>
            Unlock with a passkey
          </Button>
        )}
        {oidc && (
          <Button
            size="lg"
            full
            variant={passkey ? "secondary" : "primary"}
            loading={busy === "oidc"}
            onClick={() => {
              setBusy("oidc");
              startOidc("unlock");
            }}
            icon={<LogIn size={18} aria-hidden />}
          >
            Unlock with {oidc.name}
          </Button>
        )}
      </div>

      {canPassword && (
        <>
          {(passkey || oidc) && (
            <div className="my-5 flex items-center gap-3 text-xs text-fg-3" aria-hidden>
              <span className="h-px flex-1 bg-line" />
              or
              <span className="h-px flex-1 bg-line" />
            </div>
          )}
          <form onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
            <input type="text" name="username" autoComplete="username" value="pocketpve" readOnly hidden aria-hidden tabIndex={-1} />
            {step === "password" ? (
              <TextField
                label="Password"
                id="unlock-password"
                type="password"
                autoComplete="current-password"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                value={password}
                onChange={(v) => {
                  setPassword(v);
                  setError(undefined);
                }}
                error={error}
              />
            ) : (
              <TextField
                label="Authentication code"
                id="unlock-code"
                autoComplete="one-time-code"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                autoFocus
                mono
                value={code}
                onChange={(v) => {
                  setCode(v);
                  setError(undefined);
                }}
                hint="The 6-digit code from your authenticator app, or a recovery code."
                error={error}
              />
            )}
            <Button
              type="submit"
              variant={passkey || oidc ? "secondary" : "primary"}
              size="lg"
              full
              loading={busy === "password"}
              disabled={step === "password" ? !password : !code.trim()}
              icon={<LockKeyhole size={18} aria-hidden />}
            >
              {step === "password" ? "Unlock with password" : "Verify"}
            </Button>
            {step === "code" && (
              <Button
                variant="ghost"
                full
                onClick={() => {
                  setStep("password");
                  setCode("");
                  setError(undefined);
                }}
                icon={<ArrowLeft size={18} aria-hidden />}
              >
                Back
              </Button>
            )}
          </form>
        </>
      )}

      {!canPassword && error && (
        <p role="alert" tabIndex={-1} className="mt-3 select-text text-center text-sm text-err">
          {error}
        </p>
      )}

      <Button variant="ghost" full className="mt-6" loading={busy === "out"} onClick={() => void signOut()} icon={<LogOut size={18} aria-hidden />}>
        Sign out
      </Button>
      {outError && (
        <p role="alert" tabIndex={-1} className="mt-2 select-text text-center text-sm text-err">
          {outError}
        </p>
      )}
    </main>
  );
}
