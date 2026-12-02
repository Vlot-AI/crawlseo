import type { PrismaClient } from "@prisma/client";
import { maandVan, volgendeReset } from "./instellingen";

/*
 * Het crawlbudget per klant per maand, voor alle websites van die klant samen.
 * Reserveren is één INSERT ... ON CONFLICT DO UPDATE ... WHERE: Postgres zet een
 * rijlock, dus twee gelijktijdige aanvragen kunnen samen nooit boven de limiet
 * komen. Een aanvraag die niet past, krijgt geen rij terug.
 */

type Db = PrismaClient;

export async function reserveer(db: Db, klantId: string, limiet: number, nu = new Date()): Promise<{ ok: boolean; gebruikt: number }> {
  const maand = maandVan(nu);
  if (limiet <= 0) return { ok: false, gebruikt: await gebruikt(db, klantId, nu) };
  const rijen = await db.$queryRaw<{ gebruikt: number }[]>`
    INSERT INTO "VlotCrawlVerbruik" ("klantId", "maand", "gebruikt") VALUES (${klantId}, ${maand}, 1)
    ON CONFLICT ("klantId", "maand") DO UPDATE SET "gebruikt" = "VlotCrawlVerbruik"."gebruikt" + 1
    WHERE "VlotCrawlVerbruik"."gebruikt" < ${limiet}
    RETURNING "gebruikt"`;
  if (rijen.length === 1) return { ok: true, gebruikt: Number(rijen[0].gebruikt) };
  return { ok: false, gebruikt: await gebruikt(db, klantId, nu) };
}

/** Geeft een reservering terug (de crawl kwam er toch niet). */
export async function geefTerug(db: Db, klantId: string, nu = new Date()): Promise<void> {
  await db.$executeRaw`
    UPDATE "VlotCrawlVerbruik" SET "gebruikt" = "gebruikt" - 1
    WHERE "klantId" = ${klantId} AND "maand" = ${maandVan(nu)} AND "gebruikt" > 0`;
}

export async function gebruikt(db: Db, klantId: string, nu = new Date()): Promise<number> {
  const rij = await db.vlotCrawlVerbruik.findUnique({ where: { klantId_maand: { klantId, maand: maandVan(nu) } } });
  return rij?.gebruikt ?? 0;
}

export async function verbruik(db: Db, klantId: string, limiet: number, nu = new Date()) {
  return { maand: maandVan(nu), gebruikt: await gebruikt(db, klantId, nu), limiet, reset: volgendeReset(nu).toISOString() };
}
