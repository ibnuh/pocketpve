import { useEffect, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ApiError, errorMessage } from "../../lib/api.ts";
import type { SecurityState } from "../../lib/auth.ts";
import { VerifySheet, needsVerify } from "./AppLock.tsx";
import { BottomSheet, Button, TextField } from "../ui/index.ts";

/** What the Security sections share: notes, dates, and the sheets that ask for the password
 *  (or, with OIDC_ONLY, a fresh check) before a change to how one signs in. */
export const Note = ({ tone = "plain", children }: { tone?: "warn" | "plain"; children: ReactNode }) => (
  <p className={tone === "warn" ? "rounded-control bg-warn-soft px-3 py-2.5 text-sm leading-relaxed text-warn" : "text-sm leading-relaxed text-fg-2"}>{children}</p>
);

export function passwordError(e: unknown): string {
  if (e instanceof ApiError && e.status === 403 && e.message === "Wrong password") return "Wrong password.";
  if (e instanceof ApiError && e.status === 429) return "Too many failed attempts. Wait a few minutes and try again.";
  return errorMessage(e);
}

export const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
export const formatDate = (ms: number | null) => (ms ? dateFormat.format(ms) : "-");

/** The password field every sensitive action starts with. */
export function PasswordField({ value, onChange, error }: { value: string; onChange: (v: string) => void; error?: string | undefined }) {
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
export function useVerifyStep(state: SecurityState, retry: () => void) {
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
export function PasswordSheet({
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
