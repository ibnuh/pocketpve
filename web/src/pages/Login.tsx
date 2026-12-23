import { ArrowLeft, Eye, EyeOff, KeyRound, LockKeyhole, LogIn } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ApiError } from "../lib/api.ts";
import {
  cancelPasskeyRequest,
  loginWithPasskey,
  loginWithPassword,
  passkeyAutofillSupported,
  passkeyError,
  passkeysSupported,
  startOidc,
  startPasskeyAutofill,
  takeOidcError,
} from "../lib/auth.ts";
import { qk, queryClient, useMe } from "../lib/queries.ts";
import { toast } from "../lib/toast.ts";
import { Button, Card, IconButton, TextField } from "../components/ui/index.ts";

function loginError(e: unknown, step: "password" | "code"): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return step === "code" ? "That code is not right." : "Wrong password.";
    if (e.status === 429) return "Too many failed attempts. Wait a few minutes and try again.";
    if (e.unreachable) return "Cannot reach the PocketPVE server. Check your connection.";
    return e.message;
  }
  return "Sign in failed.";
}

/** A passkey autofill request is restarted before its server challenge (2 minutes) runs out. */
const AUTOFILL_REFRESH_MS = 100_000;

export default function Login() {
  const me = useMe().data;
  const login = me && !me.authenticated ? me.login : undefined;
  // Older servers do not say: the password is offered.
  const canPassword = login?.password ?? true;
  const oidc = login?.oidc ?? null;
  const [oidcBusy, setOidcBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"password" | "code">("password");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [error, setError] = useState<{ text: string; locked: boolean } | undefined>();
  // Bumped to start a fresh autofill request (after a failure, a dialog, or on a timer).
  const [autofillRun, setAutofillRun] = useState(0);
  const mounted = useRef(true);
  const canPasskey = !import.meta.env.VITE_DEMO && passkeysSupported();

  // Back from the identity provider with an error: say why.
  useEffect(() => {
    const text = takeOidcError();
    if (text) setError({ text, locked: false });
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const signedIn = async () => {
    await queryClient.invalidateQueries({ queryKey: qk.me });
  };

  // Conditional UI: passkeys offered among the password field's autofill suggestions.
  useEffect(() => {
    if (step !== "password" || passkeyBusy || !canPasskey || !canPassword) return;
    let live = true;
    void passkeyAutofillSupported().then(async (ok) => {
      if (!ok || !live) return;
      // No request could start (server down, IP address): stay quiet, the timer retries.
      const chosen = await startPasskeyAutofill();
      if (!chosen || !live) return;
      chosen.done.then(signedIn).catch((e: unknown) => {
        if (!live) return;
        // Only after a passkey was picked: say why it failed and offer autofill again.
        const text = passkeyError(e);
        if (text) {
          setError({ text, locked: e instanceof ApiError && e.status === 429 });
          setAutofillRun((n) => n + 1);
        }
      });
    });
    const timer = setTimeout(() => setAutofillRun((n) => n + 1), AUTOFILL_REFRESH_MS);
    return () => {
      live = false;
      clearTimeout(timer);
      cancelPasskeyRequest();
    };
  }, [step, passkeyBusy, canPasskey, canPassword, autofillRun]);

  const passkey = async () => {
    if (passkeyBusy) return;
    setPasskeyBusy(true);
    setError(undefined);
    try {
      await loginWithPasskey(false);
      await signedIn();
    } catch (e) {
      const text = passkeyError(e);
      if (text && mounted.current) setError({ text, locked: e instanceof ApiError && e.status === 429 });
    } finally {
      if (mounted.current) setPasskeyBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy || (step === "code" && !code.trim())) return;
    setBusy(true);
    setError(undefined);
    let next = step;
    try {
      const res = await loginWithPassword(password, step === "code" ? code.trim() : undefined);
      if (res.need === "totp") {
        next = "code";
        setStep("code");
      } else {
        if (res.recoveryCodesLeft !== undefined)
          toast("Recovery code used", {
            tone: res.recoveryCodesLeft > 2 ? "info" : "error",
            detail: `${res.recoveryCodesLeft} left. Make new ones in Settings > Security.`,
            durationMs: 10_000,
          });
        setPassword("");
        setCode("");
        await signedIn();
      }
    } catch (err) {
      setError({ text: loginError(err, step), locked: err instanceof ApiError && err.status === 429 });
    } finally {
      setBusy(false);
    }
    // Back to the field so the next attempt can be typed straight away (no-op after success).
    requestAnimationFrame(() => (document.getElementById(next === "code" ? "code" : "password") as HTMLInputElement | null)?.select());
  };

  const back = () => {
    setStep("password");
    setCode("");
    setError(undefined);
  };

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[420px] flex-col justify-center px-4 pb-[max(var(--sab),24px)] pt-[max(var(--sat),24px)] sm:px-6">
      <div className="mb-6 flex flex-col items-center text-center">
        <div className="relative mb-4 flex items-center justify-center">
          <span aria-hidden className="pointer-events-none absolute -inset-4 rounded-full bg-accent/20 blur-2xl" />
          <img
            src={`${import.meta.env.BASE_URL}icons/icon.svg`}
            alt=""
            width={72}
            height={72}
            className="relative rounded-[18px] border border-line-strong shadow-card"
          />
        </div>
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">PocketPVE</h1>
        <p className="mt-1 text-sm text-fg-2">Sign in to manage your Proxmox host</p>
      </div>

      <Card elevated pad="lg">
        {import.meta.env.VITE_DEMO && (
          <p className="mb-4 rounded-control border border-accent/25 bg-accent-soft px-3 py-2 text-center text-13 text-fg-2">
            Demo: any password signs you back in. Passkeys and single sign-on are not available here.
          </p>
        )}

        {canPassword && (
          <form onSubmit={(e) => void submit(e)} className="space-y-4" noValidate>
            {/* Lets password managers file the credential under a stable account name. */}
            <input
              type="text"
              name="username"
              autoComplete="username"
              value="pocketpve"
              readOnly
              hidden
              aria-hidden
              tabIndex={-1}
            />
            {step === "password" ? (
              <TextField
                label="Password"
                id="password"
                name="password"
                type={show ? "text" : "password"}
                // "webauthn" lets the browser offer passkeys in this field's suggestions.
                autoComplete={canPasskey ? "current-password webauthn" : "current-password"}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                required
                autoFocus
                value={password}
                onChange={(v) => {
                  setPassword(v);
                  if (error && !error.locked) setError(undefined);
                }}
                error={error?.text}
                trailing={
                  <IconButton
                    label={show ? "Hide password" : "Show password"}
                    aria-pressed={show}
                    icon={show ? <EyeOff size={20} /> : <Eye size={20} />}
                    onClick={() => setShow((s) => !s)}
                  />
                }
              />
            ) : (
              <TextField
                label="Authentication code"
                id="code"
                name="code"
                autoComplete="one-time-code"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                required
                autoFocus
                mono
                value={code}
                onChange={(v) => {
                  setCode(v);
                  if (error && !error.locked) setError(undefined);
                }}
                hint="The 6-digit code from your authenticator app, or one of your recovery codes."
                error={error?.text}
              />
            )}
            <Button
              type="submit"
              variant="primary"
              size="lg"
              full
              loading={busy}
              disabled={step === "password" ? !password : !code.trim()}
              icon={<LockKeyhole size={18} aria-hidden />}
            >
              {step === "password" ? "Sign in" : "Verify"}
            </Button>
            {step === "code" && (
              <Button variant="ghost" full onClick={back} icon={<ArrowLeft size={18} aria-hidden />}>
                Back
              </Button>
            )}
          </form>
        )}

        {step === "password" && (canPasskey || oidc) && (
          <>
            {canPassword && (
              <div className="my-5 flex items-center gap-3 text-xs text-fg-3" aria-hidden>
                <span className="h-px flex-1 bg-line" />
                or
                <span className="h-px flex-1 bg-line" />
              </div>
            )}
            <div className="space-y-3">
              {oidc && (
                <Button
                  variant={canPassword ? "secondary" : "primary"}
                  size="lg"
                  full
                  loading={oidcBusy}
                  onClick={() => {
                    setOidcBusy(true);
                    startOidc();
                  }}
                  icon={<LogIn size={18} aria-hidden />}
                >
                  Sign in with {oidc.name}
                </Button>
              )}
              {canPasskey && (
                <Button size="lg" full loading={passkeyBusy} onClick={() => void passkey()} icon={<KeyRound size={18} aria-hidden />}>
                  Sign in with a passkey
                </Button>
              )}
            </div>
            {!canPassword && error && (
              <p role="alert" tabIndex={-1} className="mt-3 select-text text-center text-sm text-err">
                {error.text}
              </p>
            )}
          </>
        )}
      </Card>

      <p className="mt-6 text-center text-xs leading-relaxed text-fg-3">
        {canPassword ? "The password is the APP_PASSWORD set on the server. " : ""}Your Proxmox API token never leaves it.
      </p>
    </main>
  );
}
