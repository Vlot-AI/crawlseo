import { createCipheriv, createHash, randomBytes } from "crypto";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { currentKeyId, decrypt, encrypt, isEncrypted, keyIdOf } from "./encryption";

// The module derives its AES key from NEXTAUTH_SECRET via SHA-256.
// Set a test-only value so tests don't depend on a real secret.
beforeAll(() => {
  process.env.NEXTAUTH_SECRET = "test-secret-for-vitest-only";
});

describe("encrypt / decrypt", () => {
  it("roundtrips plaintext correctly", () => {
    const plaintext = "AIzaSyB-my-pagespeed-key-1234";
    expect(decrypt(encrypt(plaintext))).toBe(plaintext);
  });

  it("roundtrips empty string", () => {
    expect(decrypt(encrypt(""))).toBe("");
  });

  it("roundtrips unicode", () => {
    const plaintext = "pässwörd-日本語-🔑";
    expect(decrypt(encrypt(plaintext))).toBe(plaintext);
  });

  it("produces different ciphertext for different plaintext", () => {
    const a = encrypt("secret-a");
    const b = encrypt("secret-b");
    expect(a).not.toBe(b);
  });

  it("produces different ciphertext for the same plaintext (unique IV)", () => {
    const a = encrypt("same-value");
    const b = encrypt("same-value");
    expect(a).not.toBe(b);
    // Both must still decrypt to the original
    expect(decrypt(a)).toBe("same-value");
    expect(decrypt(b)).toBe("same-value");
  });

  it("output format is iv:ciphertext:tag (three colon-separated base64 segments)", () => {
    const encrypted = encrypt("test");
    const parts = encrypted.split(":");
    expect(parts).toHaveLength(3);
    // Each part should be valid base64
    for (const part of parts) {
      expect(() => Buffer.from(part, "base64")).not.toThrow();
      expect(part.length).toBeGreaterThan(0);
    }
  });
});

describe("decrypt error handling", () => {
  it("throws on tampered ciphertext", () => {
    const encrypted = encrypt("real-secret");
    const parts = encrypted.split(":");
    // Flip a character in the ciphertext portion
    parts[1] = parts[1] === "AAAA" ? "BBBB" : "AAAA";
    expect(() => decrypt(parts.join(":"))).toThrow();
  });

  it("throws on malformed input (missing segments)", () => {
    expect(() => decrypt("just-one-segment")).toThrow();
  });
});

describe("key derivation", () => {
  function withEnv(env: Record<string, string | undefined>, run: () => void) {
    const saved = {
      NEXTAUTH_SECRET: process.env.NEXTAUTH_SECRET,
      AUTH_SECRET: process.env.AUTH_SECRET,
    };
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    try {
      run();
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  it("throws when neither secret is set", () => {
    withEnv({ NEXTAUTH_SECRET: undefined, AUTH_SECRET: undefined }, () => {
      expect(() => encrypt("test")).toThrow("NEXTAUTH_SECRET (or AUTH_SECRET) is required");
    });
  });

  it("works with only AUTH_SECRET, the Auth.js v5 name", () => {
    withEnv({ NEXTAUTH_SECRET: undefined, AUTH_SECRET: "auth-secret-only" }, () => {
      expect(decrypt(encrypt("test"))).toBe("test");
    });
  });

  it("prefers NEXTAUTH_SECRET when both are set, as Auth.js does here", () => {
    let sealed = "";
    withEnv({ NEXTAUTH_SECRET: "next", AUTH_SECRET: undefined }, () => {
      sealed = encrypt("test");
    });
    withEnv({ NEXTAUTH_SECRET: "next", AUTH_SECRET: "other" }, () => {
      expect(decrypt(sealed)).toBe("test");
    });
  });
});

describe("TOKEN_ENCRYPTION_KEYS (v2)", () => {
  const hex = () => randomBytes(32).toString("hex");
  const [a, b] = [hex(), hex()];

  afterEach(() => {
    delete process.env.TOKEN_ENCRYPTION_KEYS;
    process.env.NEXTAUTH_SECRET = "test-secret-for-vitest-only";
  });

  /** A v1 value as the code before v2 wrote it: SHA-256 of the secret, iv:ciphertext:tag. */
  function oldV1(plaintext: string, secret: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).digest(), iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return [iv, ciphertext, cipher.getAuthTag()].map((x) => x.toString("base64")).join(":");
  }

  it("not set (or empty): v1 exactly as before, readable by the old format", () => {
    for (const value of [undefined, "", "  ", ","]) {
      if (value === undefined) delete process.env.TOKEN_ENCRYPTION_KEYS;
      else process.env.TOKEN_ENCRYPTION_KEYS = value;
      const sealed = encrypt("v1-value");
      expect(sealed.split(":")).toHaveLength(3);
      expect(isEncrypted(sealed)).toBe(false);
      expect(currentKeyId()).toBeNull();
      expect(decrypt(sealed)).toBe("v1-value");
    }
    expect(decrypt(oldV1("written-before", "test-secret-for-vitest-only"))).toBe("written-before");
    expect(decrypt(`enc:v1:${oldV1("token-store", "test-secret-for-vitest-only")}`)).toBe("token-store");
  });

  it("set: writes enc:v2:<kid> with the last key, and needs no NEXTAUTH_SECRET to read it", () => {
    process.env.TOKEN_ENCRYPTION_KEYS = `k1:${a}, k2:${b}`;
    const sealed = encrypt("v2-value");
    expect(sealed.startsWith("enc:v2:k2:")).toBe(true);
    expect(isEncrypted(sealed)).toBe(true);
    expect(keyIdOf(sealed)).toBe("k2");
    expect(currentKeyId()).toBe("k2");
    process.env.NEXTAUTH_SECRET = "a-new-session-secret";
    expect(decrypt(sealed)).toBe("v2-value");
    delete process.env.NEXTAUTH_SECRET;
    expect(decrypt(sealed)).toBe("v2-value");
  });

  it("set: v1 values stay readable with the same NEXTAUTH_SECRET", () => {
    const v1 = encrypt("still-v1");
    process.env.TOKEN_ENCRYPTION_KEYS = `k1:${a}`;
    expect(decrypt(v1)).toBe("still-v1");
    expect(decrypt(oldV1("older", "test-secret-for-vitest-only"))).toBe("older");
    process.env.NEXTAUTH_SECRET = "changed";
    expect(() => decrypt(v1)).toThrow();
  });

  it("rotation: add a key, the old one still reads; drop it, its values no longer do", () => {
    process.env.TOKEN_ENCRYPTION_KEYS = `k1:${a}`;
    const old = encrypt("old");
    process.env.TOKEN_ENCRYPTION_KEYS = `k1:${a},k2:${b}`;
    const fresh = encrypt("fresh");
    expect(keyIdOf(old)).toBe("k1");
    expect(keyIdOf(fresh)).toBe("k2");
    expect(decrypt(old)).toBe("old");
    expect(decrypt(fresh)).toBe("fresh");
    process.env.TOKEN_ENCRYPTION_KEYS = `k2:${b}`;
    expect(decrypt(fresh)).toBe("fresh");
    expect(() => decrypt(old)).toThrow('Encryption key "k1" is not in TOKEN_ENCRYPTION_KEYS');
  });

  it("unknown kid, no keys at all, or another key under the same kid: throws", () => {
    process.env.TOKEN_ENCRYPTION_KEYS = `k1:${a}`;
    const sealed = encrypt("x");
    process.env.TOKEN_ENCRYPTION_KEYS = `k9:${a}`;
    expect(() => decrypt(sealed)).toThrow(/"k1" is not in TOKEN_ENCRYPTION_KEYS/);
    delete process.env.TOKEN_ENCRYPTION_KEYS;
    expect(() => decrypt(sealed)).toThrow(/"k1" is not in TOKEN_ENCRYPTION_KEYS/);
    process.env.TOKEN_ENCRYPTION_KEYS = `k1:${b}`;
    expect(() => decrypt(sealed)).toThrow();
  });

  it("accepts base64 keys", () => {
    process.env.TOKEN_ENCRYPTION_KEYS = `b64:${randomBytes(32).toString("base64")}`;
    expect(decrypt(encrypt("base64-key"))).toBe("base64-key");
  });

  it("rejects a malformed variable without printing a key", () => {
    const bad = (value: string) => {
      process.env.TOKEN_ENCRYPTION_KEYS = value;
      let message = "";
      try {
        encrypt("x");
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/^TOKEN_ENCRYPTION_KEYS: /);
      expect(message).not.toContain(a);
      expect(message).not.toContain("short-key");
    };
    bad(`k1:short-key`);
    bad(a);
    bad(`:${a}`);
    bad(`k1:${a},k1:${b}`);
    bad(`k:1:${a}`);
    bad(`${"k".repeat(33)}:${a}`);
  });

  it("rejects a truncated authentication tag", () => {
    process.env.TOKEN_ENCRYPTION_KEYS = `k1:${a}`;
    const parts = encrypt("tagged").split(":");
    parts[parts.length - 1] = Buffer.from(parts[parts.length - 1], "base64").subarray(0, 4).toString("base64");
    expect(() => decrypt(parts.join(":"))).toThrow();
  });
});
