/**
 * TOTP (RFC 6238: HMAC-SHA1, 6 digits, 30 s steps) and one-time recovery codes. The secret has
 * to be usable to check a code, so it is stored as is; recovery codes are stored as scrypt
 * hashes only.
 */
import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const TOTP_STEP_S = 30;
export const TOTP_DIGITS = 6;
/** Codes from one step before or after are accepted too, for clock drift and slow typing. */
export const TOTP_WINDOW = 1;
export const RECOVERY_CODES = 10;

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** Decodes base32 (case, spaces and padding ignored); null when it holds another character. */
export function base32Decode(text: string): Buffer | null {
  const clean = text.toUpperCase().replace(/[\s=]/g, "");
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) return null;
    value = ((value << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A new 160-bit secret, base32 encoded (the length RFC 4226 recommends). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** RFC 4226 HOTP value for one counter. */
export function hotp(key: Uint8Array, counter: number, digits = TOTP_DIGITS): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(bin).padStart(digits, "0");
}

export const totpCounter = (nowMs: number) => Math.floor(nowMs / 1000 / TOTP_STEP_S);

export function totpCode(secret: string, nowMs = Date.now(), digits = TOTP_DIGITS): string {
  const key = base32Decode(secret);
  if (!key) throw new Error("TOTP secret is not base32");
  return hotp(key, totpCounter(nowMs), digits);
}

/**
 * Checks a code and returns the time step it matched, or null. A step at or before
 * `lastCounter` is refused: each code works once, even within its 30 seconds.
 */
export function verifyTotp(secret: string, code: string, lastCounter: number | null, nowMs = Date.now()): number | null {
  const key = base32Decode(secret);
  const given = code.replace(/\s/g, "");
  if (!key || !new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(given)) return null;
  const now = totpCounter(nowMs);
  let hit: number | null = null;
  // Every candidate is computed and compared, so the time taken does not tell which matched.
  for (let c = now - TOTP_WINDOW; c <= now + TOTP_WINDOW; c++) {
    const ok = timingSafeEqual(Buffer.from(hotp(key, c)), Buffer.from(given));
    if (ok && hit === null && (lastCounter === null || c > lastCounter)) hit = c;
  }
  return hit;
}

/** The `otpauth://` URI authenticator apps read from the QR code. */
export function otpauthUri(secret: string, account: string, issuer = "PocketPVE"): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const q = new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_STEP_S) });
  return `otpauth://totp/${label}?${q.toString()}`;
}

/** Recovery codes look like `k7mq-2xvd-p9ra` (60 bits from an alphabet without 0/o/1/l/i). */
const RC_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function generateRecoveryCode(): string {
  let raw = "";
  // Bytes of 248 and up are skipped (248 = 8 * 31), so every symbol is equally likely.
  while (raw.length < 12) for (const b of randomBytes(16)) if (b < 248 && raw.length < 12) raw += RC_ALPHABET[b % 31];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

/** Lower case, without spaces and dashes: what a user may type for a recovery code. */
export function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[\s-]/g, "");
}

export const looksLikeTotp = (code: string) => /^\d{6}$/.test(code.replace(/\s/g, ""));

const SCRYPT = { N: 1 << 14, r: 8, p: 1 };

/** scrypt of the normalized code with the store's salt, base64url. One hash per attempt. */
export function hashRecoveryCode(code: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) =>
    scrypt(normalizeRecoveryCode(code), Buffer.from(salt, "base64url"), 32, SCRYPT, (err, key) =>
      err ? reject(err) : resolve(key.toString("base64url")),
    ),
  );
}

/** Index of the matching hash, or -1. Compares against every entry in constant time. */
export function matchHash(hash: string, hashes: readonly string[]): number {
  const given = Buffer.from(hash, "base64url");
  let hit = -1;
  hashes.forEach((h, i) => {
    const b = Buffer.from(h, "base64url");
    if (b.length === given.length && timingSafeEqual(b, given) && hit < 0) hit = i;
  });
  return hit;
}
