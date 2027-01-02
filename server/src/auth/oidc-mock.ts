/**
 * A tiny OpenID Connect provider for tests and local end-to-end runs (never used in
 * production). Discovery, an authorize endpoint that approves at once as `provider.user`,
 * a token endpoint with PKCE, userinfo and a JWKS that can rotate. `provider.tamper` bends
 * the next ID tokens (wrong audience, nonce, expiry...) to test the checks.
 *
 *   node scripts/oidc-mock.ts   (see that file)
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, exportJWK, generateKeyPair, type JWK, type CryptoKey } from "jose";

export interface MockUser {
  sub: string;
  email?: string;
  email_verified?: boolean;
  preferred_username?: string;
  groups?: string[] | string;
}

export interface Tamper {
  aud?: string;
  nonce?: string;
  iss?: string;
  /** Seconds from now (negative: already expired). */
  expIn?: number;
  /** auth_time, seconds from now. */
  authTimeIn?: number;
  /** Leave these claims out of the ID token (userinfo still has them). */
  omit?: string[];
  /** Claims the userinfo endpoint answers differently. */
  userinfo?: Partial<MockUser>;
  /** Sign with a key that is not in the JWKS. */
  foreignKey?: boolean;
}

interface Key {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

interface Grant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string | undefined;
  user: MockUser;
  authTime: number;
}

const now = () => Math.floor(Date.now() / 1000);

async function newKey(): Promise<Key> {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const kid = randomBytes(6).toString("hex");
  return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "ES256", use: "sig" } };
}

export class MockProvider {
  issuer = "";
  clientId = "pocketpve";
  /** Null: a public client (PKCE, no secret). */
  clientSecret: string | null = "mock-secret";
  user: MockUser = { sub: "user-1", email: "alice@example.test", email_verified: true, preferred_username: "alice", groups: ["pve-admins"] };
  tamper: Tamper = {};
  /** Show a "Continue" page instead of redirecting at once, as a real login form would: the
   *  way back is then a navigation started on the provider's site (no Strict cookies). */
  interactive = false;
  /** Requests seen, "METHOD /path" (for asserting the JWKS was fetched again). */
  log: string[] = [];
  private keys: Key[] = [];
  private signing!: Key;
  private grants = new Map<string, Grant>();
  private tokens = new Map<string, MockUser>();
  private server: Server | null = null;

  static async start(port = 0, host = "127.0.0.1"): Promise<MockProvider> {
    const p = new MockProvider();
    p.signing = await newKey();
    p.keys = [p.signing];
    p.server = createServer((req, res) => void p.handle(req, res));
    await new Promise<void>((resolve) => p.server!.listen(port, host, resolve));
    p.issuer = `http://${host}:${(p.server.address() as AddressInfo).port}`;
    return p;
  }

  /** A new signing key. With `keepOld`, the old one stays published (a graceful rotation). */
  async rotate(keepOld = false): Promise<void> {
    this.signing = await newKey();
    this.keys = keepOld ? [...this.keys, this.signing] : [this.signing];
  }

  close(): Promise<void> {
    return new Promise((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  private async idToken(grant: Grant): Promise<string> {
    const t = this.tamper;
    const claims: Record<string, unknown> = {
      ...grant.user,
      nonce: t.nonce ?? grant.nonce,
      auth_time: t.authTimeIn !== undefined ? now() + t.authTimeIn : grant.authTime,
    };
    for (const k of t.omit ?? []) delete claims[k];
    const key = t.foreignKey ? await newKey() : this.signing;
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "JWT" })
      .setIssuer(t.iss ?? this.issuer)
      .setAudience(t.aud ?? grant.clientId)
      .setSubject(grant.user.sub)
      .setIssuedAt(now())
      .setExpirationTime(now() + (t.expIn ?? 300))
      .sign(key.privateKey);
  }

  private async handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.issuer);
    this.log.push(`${req.method} ${url.pathname}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === "/.well-known/openid-configuration") {
        return json(200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          userinfo_endpoint: `${this.issuer}/userinfo`,
          jwks_uri: `${this.issuer}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["ES256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
          scopes_supported: ["openid", "profile", "email", "groups"],
        });
      }
      if (url.pathname === "/jwks") return json(200, { keys: this.keys.map((k) => k.jwk) });
      if (url.pathname === "/authorize") {
        const q = url.searchParams;
        const redirectUri = q.get("redirect_uri") ?? "";
        if (q.get("client_id") !== this.clientId || !redirectUri || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256")
          return json(400, { error: "invalid_request" });
        const code = randomBytes(16).toString("base64url");
        this.grants.set(code, {
          clientId: this.clientId,
          redirectUri,
          challenge: q.get("code_challenge") ?? "",
          nonce: q.get("nonce") ?? undefined,
          user: { ...this.user },
          authTime: now(),
        });
        const back = new URL(redirectUri);
        back.searchParams.set("code", code);
        if (q.get("state")) back.searchParams.set("state", q.get("state")!);
        if (this.interactive) {
          const href = back.href.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          return void res.end(`<!doctype html><title>Mock provider</title><p>Signing in as ${this.user.email ?? this.user.sub}</p><a href="${href}">Continue</a>`);
        }
        res.writeHead(302, { location: back.href });
        return void res.end();
      }
      if (url.pathname === "/token" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const form = new URLSearchParams(body);
        let clientId = form.get("client_id");
        let secret = form.get("client_secret");
        const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        if (basic) {
          const [id, s] = Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent);
          clientId = id ?? null;
          secret = s ?? null;
        }
        if (clientId !== this.clientId || (this.clientSecret !== null && secret !== this.clientSecret)) return json(401, { error: "invalid_client" });
        const grant = this.grants.get(form.get("code") ?? "");
        this.grants.delete(form.get("code") ?? "");
        if (!grant || grant.redirectUri !== form.get("redirect_uri")) return json(400, { error: "invalid_grant" });
        const verifier = form.get("code_verifier") ?? "";
        if (createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" });
        const access = randomBytes(16).toString("base64url");
        this.tokens.set(access, grant.user);
        return json(200, { access_token: access, token_type: "Bearer", expires_in: 300, id_token: await this.idToken(grant) });
      }
      if (url.pathname === "/userinfo") {
        const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
        const user = token ? this.tokens.get(token) : undefined;
        if (!user) return json(401, { error: "invalid_token" });
        return json(200, { ...user, ...this.tamper.userinfo });
      }
      json(404, { error: "not_found" });
    } catch (e) {
      json(500, { error: "server_error", error_description: (e as Error).message });
    }
  }
}
