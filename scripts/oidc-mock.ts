// A local OpenID Connect provider for trying OIDC sign-in without a real one (development
// only: it signs anyone in as the configured user, without asking).
//
//   node scripts/oidc-mock.ts [--port=8690] [--client-id=pocketpve] [--secret=mock-secret|--public]
//                             [--sub=user-1] [--email=alice@example.test] [--groups=pve-admins]
//                             [--interactive]   (a "Continue" page, like a real login form)
//
// Then start PocketPVE with, for example:
//   OIDC_ISSUER=http://127.0.0.1:8690 OIDC_CLIENT_ID=pocketpve OIDC_CLIENT_SECRET=mock-secret
//   OIDC_ALLOWED_EMAILS=alice@example.test APP_ALLOWED_HOSTS=localhost
import { MockProvider } from "../server/src/auth/oidc-mock.ts";

const arg = (name: string, fallback: string) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const provider = await MockProvider.start(Number(arg("port", "8690")));
provider.clientId = arg("client-id", "pocketpve");
provider.clientSecret = process.argv.includes("--public") ? null : arg("secret", "mock-secret");
provider.interactive = process.argv.includes("--interactive");
provider.user = {
  sub: arg("sub", "user-1"),
  email: arg("email", "alice@example.test"),
  email_verified: true,
  preferred_username: arg("sub", "user-1") === "user-1" ? "alice" : arg("sub", "user-1"),
  groups: arg("groups", "pve-admins").split(",").filter(Boolean),
};
console.log(`Mock OIDC provider at ${provider.issuer} (client ${provider.clientId}${provider.clientSecret ? "" : ", public"}), signs in ${provider.user.email}`);
process.on("SIGTERM", () => void provider.close().then(() => process.exit(0)));
process.on("SIGINT", () => void provider.close().then(() => process.exit(0)));
