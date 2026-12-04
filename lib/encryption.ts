import { createCipheriv, createDecipheriv, randomBytes, createHash } from "crypto";

/*
 * AES-256-GCM for secrets stored in the database (API keys, webhook settings,
 * Google tokens). Two formats:
 *
 * - v1 "iv:ciphertext:tag": the key is the SHA-256 of NEXTAUTH_SECRET (or
 *   AUTH_SECRET). lib/google/token-store.ts stores it as "enc:v1:" + v1.
 * - v2 "enc:v2:<kid>:iv:ciphertext:tag": the key named <kid> in
 *   TOKEN_ENCRYPTION_KEYS, so the session secret can change without making
 *   the stored secrets unreadable.
 *
 * TOKEN_ENCRYPTION_KEYS="<kid>:<key>,<kid>:<key>": each key is 32 random bytes
 * as 64 hex characters or as base64 (`openssl rand -hex 32`). The last entry
 * encrypts, every entry decrypts. To rotate: append a new entry, re-encrypt
 * (scripts/encrypt-google-tokens.ts), then drop the old entry. That script
 * only covers the Google tokens: API keys and webhook settings move to the new
 * key when they are saved again, and become unreadable once their key is gone.
 *
 * Without TOKEN_ENCRYPTION_KEYS everything is written as v1, as before. v1
 * values stay readable for as long as NEXTAUTH_SECRET is unchanged.
 */

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

export const V1_PREFIX = "enc:v1:";
export const V2_PREFIX = "enc:v2:";

const KID = /^[A-Za-z0-9_-]{1,32}$/;

function legacyKey(): Buffer {
  // Same precedence as Auth.js in lib/auth.ts: NEXTAUTH_SECRET, then
  // AUTH_SECRET. Changing the value makes every v1 value unreadable.
  const secret = process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error("NEXTAUTH_SECRET (or AUTH_SECRET) is required for encryption");
  }
  return createHash("sha256").update(secret).digest();
}

type KeyRing = { current: string; keys: Map<string, Buffer> };

function parseKey(kid: string, value: string): Buffer {
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) {
    const key = Buffer.from(value, "base64");
    if (key.length === 32) return key;
  }
  throw new Error(`TOKEN_ENCRYPTION_KEYS: key "${kid}" must be 32 bytes, as 64 hex characters or base64`);
}

/**
 * TOKEN_ENCRYPTION_KEYS, read on every call like NEXTAUTH_SECRET; null when it
 * is not set. Errors name the kid, never the key.
 */
function keyRing(): KeyRing | null {
  const raw = process.env.TOKEN_ENCRYPTION_KEYS?.trim();
  if (!raw) return null;
  const keys = new Map<string, Buffer>();
  let current = "";
  for (const entry of raw.split(",")) {
    if (!entry.trim()) continue;
    const at = entry.indexOf(":");
    const kid = at === -1 ? "" : entry.slice(0, at).trim();
    if (!KID.test(kid)) {
      throw new Error("TOKEN_ENCRYPTION_KEYS: every entry is <kid>:<key>, the kid 1 to 32 letters, digits, - or _");
    }
    if (keys.has(kid)) throw new Error(`TOKEN_ENCRYPTION_KEYS: key "${kid}" is listed twice`);
    keys.set(kid, parseKey(kid, entry.slice(at + 1).trim()));
    current = kid;
  }
  return current ? { current, keys } : null;
}

/** The kid new values are encrypted with; null without TOKEN_ENCRYPTION_KEYS (v1). */
export function currentKeyId(): string | null {
  return keyRing()?.current ?? null;
}

/** True for the prefixed forms: "enc:v1:..." (token store) and "enc:v2:...". */
export function isEncrypted(value: string): boolean {
  return value.startsWith(V1_PREFIX) || value.startsWith(V2_PREFIX);
}

/** The kid of a v2 value; null for v1. */
export function keyIdOf(encoded: string): string | null {
  if (!encoded.startsWith(V2_PREFIX)) return null;
  const rest = encoded.slice(V2_PREFIX.length);
  return rest.slice(0, Math.max(0, rest.indexOf(":")));
}

/** iv:ciphertext:tag, each base64 */
function seal(key: Buffer, plaintext: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    iv.toString("base64"),
    encrypted.toString("base64"),
    tag.toString("base64"),
  ].join(":");
}

function open(key: Buffer, encoded: string): string {
  const [ivB64, ciphertextB64, tagB64] = encoded.split(":");

  const iv = Buffer.from(ivB64, "base64");
  const ciphertext = Buffer.from(ciphertextB64, "base64");
  const tag = Buffer.from(tagB64, "base64");

  // A full-length tag only: GCM would otherwise accept a truncated one.
  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_LENGTH });
  decipher.setAuthTag(tag);

  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
}

/**
 * Encrypt plaintext: v2 with the last key of TOKEN_ENCRYPTION_KEYS, or v1
 * (base64 iv:ciphertext:tag) when that is not set.
 */
export function encrypt(plaintext: string): string {
  const ring = keyRing();
  if (!ring) return seal(legacyKey(), plaintext);
  return `${V2_PREFIX}${ring.current}:${seal(ring.keys.get(ring.current)!, plaintext)}`;
}

/** Decrypt a v2 value, a v1 value, or a v1 value with the "enc:v1:" prefix. */
export function decrypt(encoded: string): string {
  if (encoded.startsWith(V2_PREFIX)) {
    const kid = keyIdOf(encoded) ?? "";
    const key = keyRing()?.keys.get(kid);
    if (!key) throw new Error(`Encryption key "${kid.slice(0, 32)}" is not in TOKEN_ENCRYPTION_KEYS`);
    return open(key, encoded.slice(V2_PREFIX.length + kid.length + 1));
  }
  const body = encoded.startsWith(V1_PREFIX) ? encoded.slice(V1_PREFIX.length) : encoded;
  return open(legacyKey(), body);
}
