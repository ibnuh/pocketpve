/**
 * Settings > Security: how this server is signed in to, other devices, passkeys (Passkeys.tsx),
 * authenticator codes (Totp.tsx) and the app lock (AppLock.tsx). Adding or removing a factor,
 * or turning codes off, asks for the password again (OIDC_ONLY: a fresh passkey or OIDC check
 * instead). Where the password alone no longer signs in, the server can also ask for the verify
 * step first.
 */
import { LogIn, LogOut } from "lucide-react";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { securityKey, signOutOthers, useSecurity, type SecurityState } from "../../lib/auth.ts";
import { toast } from "../../lib/toast.ts";
import { AppLockSettings } from "./AppLock.tsx";
import { Passkeys } from "./Passkeys.tsx";
import { Note, PasswordSheet } from "./security-parts.tsx";
import { Totp } from "./Totp.tsx";
import { After, Button, Card, ErrorState, KeyValue, ListRow, Section, Skeleton, StatusBadge } from "../ui/index.ts";
import { COLUMNS } from "./layout.ts";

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
    <div className={COLUMNS}>
      <div>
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
      </div>
      <After ready={!q.isPending}>{children}</After>
    </div>
  );
}
