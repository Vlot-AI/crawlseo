import { randomBytes } from "crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { encryptStoredGoogleTokens, reportLines } from "./encrypt-stored-tokens";
import { isSealed, openGoogleTokens, sealGoogleTokens, usesCurrentKey } from "./token-store";

// The migration behind scripts/encrypt-google-tokens.ts, on PGlite.

let t: TestDb;
let db: PrismaClient;

beforeAll(async () => {
  process.env.NEXTAUTH_SECRET = "test-secret-for-vitest-only";
  t = await createTestDb();
  db = t.db;

  // Legacy: plain tokens on the user and on the Account row.
  await db.user.create({
    data: { id: "legacy", email: "legacy@quilltab.app", googleTokens: { accessToken: "ya29.a", refreshToken: "1//r", scope: "openid" } },
  });
  await db.account.create({
    data: { userId: "legacy", type: "oidc", provider: "google", providerAccountId: "g-legacy", access_token: "ya29.a", refresh_token: "1//r" },
  });
  // Already encrypted.
  await db.user.create({
    data: { id: "sealed", email: "sealed@quilltab.app", googleTokens: sealGoogleTokens({ accessToken: "ya29.s", refreshToken: "1//s" }) },
  });
  // The Account row holds the only copy: googleTokens is empty.
  await db.user.create({ data: { id: "only-account", email: "only@quilltab.app" } });
  await db.account.create({
    data: { userId: "only-account", type: "oidc", provider: "google", providerAccountId: "g-only", refresh_token: "1//only" },
  });
}, 120_000);

afterAll(async () => {
  await t?.close();
});

const tokensOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).googleTokens;
const accountOf = (providerAccountId: string) =>
  db.account.findFirstOrThrow({ where: { providerAccountId } });

describe("encryptStoredGoogleTokens", () => {
  it("dry run reports and writes nothing", async () => {
    const report = await encryptStoredGoogleTokens(db, { apply: false });

    expect(report).toEqual({
      users: 2,
      plainUsers: 1,
      accountsWithTokens: 2,
      accountsCleared: 1,
      accountsKept: 1,
      unreadableUsers: 0,
      keyId: null,
      olderKeyUsers: 0,
      applied: false,
    });
    expect(isSealed(await tokensOf("legacy"))).toBe(false);
    expect((await accountOf("g-legacy")).refresh_token).toBe("1//r");
  });

  it("--apply encrypts and clears the duplicate Account tokens", async () => {
    const report = await encryptStoredGoogleTokens(db, { apply: true });
    expect(report).toMatchObject({ plainUsers: 1, accountsCleared: 1, accountsKept: 1, applied: true });

    const legacy = await tokensOf("legacy");
    expect(isSealed(legacy)).toBe(true);
    expect(openGoogleTokens(legacy)).toEqual({ accessToken: "ya29.a", refreshToken: "1//r", scope: "openid" });
    expect(await accountOf("g-legacy")).toMatchObject({ access_token: null, refresh_token: null });
    // The only copy is kept.
    expect((await accountOf("g-only")).refresh_token).toBe("1//only");
  });

  it("leaves a row it cannot decrypt alone and keeps its Account copy", async () => {
    await db.user.create({
      data: { id: "rotated", email: "rotated@quilltab.app", googleTokens: { accessToken: "enc:v1:a:b:c", refreshToken: "enc:v1:a:b:c" } },
    });
    await db.account.create({
      data: { userId: "rotated", type: "oidc", provider: "google", providerAccountId: "g-rotated", refresh_token: "1//rot" },
    });

    const report = await encryptStoredGoogleTokens(db, { apply: true });
    expect(report).toMatchObject({ unreadableUsers: 1, accountsCleared: 0, accountsKept: 2 });
    expect((await accountOf("g-rotated")).refresh_token).toBe("1//rot");

    await db.user.delete({ where: { id: "rotated" } });
  });

  it("a second run is a no-op", async () => {
    const before = await tokensOf("legacy");
    const report = await encryptStoredGoogleTokens(db, { apply: true });

    expect(report).toMatchObject({ plainUsers: 0, accountsCleared: 0, accountsKept: 1 });
    expect(await tokensOf("legacy")).toEqual(before);
  });
});

describe("report", () => {
  it("says a dry run is one and prints counts only", () => {
    const lines = reportLines({
      users: 2,
      plainUsers: 1,
      accountsWithTokens: 2,
      accountsCleared: 1,
      accountsKept: 1,
      unreadableUsers: 0,
      keyId: null,
      olderKeyUsers: 0,
      applied: false,
    });
    expect(lines[0]).toMatch(/^Dry run, nothing written/);
    expect(lines).toContain("  plain text, would be encrypted: 1");
    expect(lines.join("\n")).not.toMatch(/older key/);
  });

  it("names the key it re-encrypts with, not the key itself", () => {
    const lines = reportLines({
      users: 3,
      plainUsers: 0,
      accountsWithTokens: 0,
      accountsCleared: 0,
      accountsKept: 0,
      unreadableUsers: 0,
      keyId: "k2",
      olderKeyUsers: 2,
      applied: true,
    });
    expect(lines).toContain('  encrypted with an older key, re-encrypted with key "k2": 2');
  });
});

describe("re-encrypting with TOKEN_ENCRYPTION_KEYS", () => {
  const k1 = `k1:${randomBytes(32).toString("hex")}`;
  const k2 = `k2:${randomBytes(32).toString("hex")}`;
  const ids = ["v1-user", "k1-user"];

  afterAll(async () => {
    delete process.env.TOKEN_ENCRYPTION_KEYS;
    await db.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("moves v1 and older kids to the newest kid; a second run changes nothing", async () => {
    delete process.env.TOKEN_ENCRYPTION_KEYS;
    await db.user.create({ data: { id: "v1-user", email: "v1@quilltab.app", googleTokens: sealGoogleTokens({ accessToken: "ya29.v1", refreshToken: "1//v1" }) } });
    process.env.TOKEN_ENCRYPTION_KEYS = k1;
    await db.user.create({ data: { id: "k1-user", email: "k1@quilltab.app", googleTokens: sealGoogleTokens({ accessToken: "ya29.k1", refreshToken: "1//k1" }) } });
    process.env.TOKEN_ENCRYPTION_KEYS = `${k1},${k2}`;

    const dry = await encryptStoredGoogleTokens(db, { apply: false });
    // legacy and sealed (from the first describe) are v1 too.
    expect(dry).toMatchObject({ keyId: "k2", olderKeyUsers: 4, plainUsers: 0, unreadableUsers: 0, applied: false });
    expect(usesCurrentKey(await tokensOf("k1-user"))).toBe(false);

    const applied = await encryptStoredGoogleTokens(db, { apply: true });
    expect(applied).toMatchObject({ keyId: "k2", olderKeyUsers: 4, applied: true });
    for (const id of ids) {
      const stored = (await tokensOf(id)) as Record<string, string>;
      expect(stored.refreshToken.startsWith("enc:v2:k2:")).toBe(true);
      expect(usesCurrentKey(stored)).toBe(true);
    }

    // k1 and NEXTAUTH_SECRET are no longer needed for these rows.
    process.env.TOKEN_ENCRYPTION_KEYS = k2;
    const secret = process.env.NEXTAUTH_SECRET;
    process.env.NEXTAUTH_SECRET = "another-secret";
    try {
      expect(openGoogleTokens(await tokensOf("v1-user"))).toMatchObject({ accessToken: "ya29.v1", refreshToken: "1//v1" });
      expect(openGoogleTokens(await tokensOf("k1-user"))).toMatchObject({ accessToken: "ya29.k1", refreshToken: "1//k1" });
      expect(await encryptStoredGoogleTokens(db, { apply: true })).toMatchObject({ olderKeyUsers: 0, plainUsers: 0, unreadableUsers: 0 });
    } finally {
      process.env.NEXTAUTH_SECRET = secret;
    }
  });

  it("without TOKEN_ENCRYPTION_KEYS, v2 rows cannot be read and are left alone", async () => {
    delete process.env.TOKEN_ENCRYPTION_KEYS;
    const before = await tokensOf("k1-user");
    const report = await encryptStoredGoogleTokens(db, { apply: true });
    expect(report).toMatchObject({ keyId: null, olderKeyUsers: 0, unreadableUsers: ids.length + 2 });
    expect(await tokensOf("k1-user")).toEqual(before);
  });
});
