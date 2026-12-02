import { randomBytes } from "crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";

// Twee processen die tegelijk budget reserveren, op een echte Postgres-server
// (PGlite heeft één verbinding en laat geen echte gelijktijdigheid zien).
// Draait als TEST_DATABASE_URL naar een gemigreerde database wijst.

vi.mock("@/lib/db", () => ({ db: {} }));
import { reserveer } from "./budget";

const url = process.env.TEST_DATABASE_URL;
const klant = `pg-klant-${randomBytes(4).toString("hex")}`;
const client = () => new PrismaClient({ datasourceUrl: `${url}${url?.includes("?") ? "&" : "?"}connection_limit=5` });

describe.skipIf(!url)("crawlbudget onder gelijktijdigheid", () => {
  const a = url ? client() : null;
  const b = url ? client() : null;
  afterAll(async () => {
    await a?.vlotCrawlVerbruik.deleteMany({ where: { klantId: klant } });
    await a?.$disconnect();
    await b?.$disconnect();
  });

  it("40 gelijktijdige aanvragen met limiet 3: precies 3 lukken", async () => {
    const pogingen = Array.from({ length: 40 }, (_, i) => reserveer((i % 2 ? a : b)!, klant, 3));
    const uit = await Promise.all(pogingen);
    expect(uit.filter((r) => r.ok)).toHaveLength(3);
    const rij = await a!.vlotCrawlVerbruik.findFirstOrThrow({ where: { klantId: klant } });
    expect(rij.gebruikt).toBe(3);
  });
});
