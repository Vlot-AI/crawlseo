import { AsyncLocalStorage } from "async_hooks";
import type { PrismaClient } from "@prisma/client";
import { CRAWL_JOB } from "@/lib/jobs/handlers";
import type { CrawlPolicy } from "@/lib/jobs/policy";
import { requestCrawl, type CrawlRequest } from "@/lib/jobs/site-jobs";
import { geefTerug, reserveer } from "./budget";
import { instellingenVan } from "./instellingen";

/*
 * Het crawlbeleid voor websites van Vlot Beheer. Elke crawl in CrawlSEO gaat
 * door requestCrawl en dus door dit beleid: de planner, de crawlknop in de app,
 * het beheerportaal (/api/vlot) en wat er later nog bijkomt. Hier wordt het
 * maandbudget van de klant gereserveerd, in de database (budget.ts).
 *
 * Sites die niet van Vlot zijn, volgen het standaardbeleid (alles mag).
 */

type Db = PrismaClient;

/** Per aanvraag: of het beleid budget reserveerde, zodat de aanroeper het kan teruggeven. */
const aanvraag = new AsyncLocalStorage<{ klantId?: string; gereserveerd: boolean }>();

export function vlotCrawlBeleid(db: Db): CrawlPolicy {
  return async (site, ctx) => {
    const website = await db.vlotWebsite.findUnique({ where: { siteId: site.id }, select: { klantId: true } });
    if (!website) return { ok: true };
    const { geldend } = await instellingenVan(db, website.klantId);
    if (!geldend.crawlAan) return { ok: false, status: 403, reason: "Technische crawls staan uit voor deze klant." };
    if (ctx.maxPages > geldend.paginasPerCrawl) {
      return { ok: false, status: 403, reason: `Maximaal ${geldend.paginasPerCrawl} pagina's per crawl voor deze klant.` };
    }
    // Loopt er al een crawl voor deze site, dan wordt dit geen nieuwe crawl: niets reserveren.
    const actief = await db.job.count({ where: { siteId: site.id, type: CRAWL_JOB, status: { in: ["QUEUED", "RUNNING"] } } });
    if (actief > 0) return { ok: true };
    const r = await reserveer(db, website.klantId, geldend.crawlsPerMaand);
    if (!r.ok) {
      return { ok: false, status: 429, reason: `Het crawlbudget van deze klant is op (${r.gebruikt} van ${geldend.crawlsPerMaand} deze maand).` };
    }
    const lopend = aanvraag.getStore();
    if (lopend) Object.assign(lopend, { klantId: website.klantId, gereserveerd: true });
    return { ok: true };
  };
}

const SLOT_MS = 30_000;
const WACHT_MS = 10_000;
const slaap = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Eén crawlaanvraag per klant tegelijk, over alle processen heen: een kort
 * slot in SchedulerState (één UPDATE met de tijd in de WHERE, zoals de
 * planner). Zonder slot kunnen twee aanvragen voor dezelfde site allebei
 * budget reserveren voordat één van beide de job maakt; de limiet blijft dan
 * gelden, maar een geldige aanvraag voor een andere site van de klant kan ten
 * onrechte "budget op" krijgen. Een slot van een gestopt proces verloopt na 30 s.
 */
export async function metKlantSlot<T>(db: Db, klantId: string, werk: () => Promise<T>): Promise<T> {
  const key = `vlot-slot:${klantId}`;
  await db.schedulerState.createMany({ data: [{ key, at: new Date(0) }], skipDuplicates: true });
  const tot = Date.now() + WACHT_MS;
  for (;;) {
    const nu = new Date();
    const { count } = await db.schedulerState.updateMany({ where: { key, at: { lt: nu } }, data: { at: new Date(nu.getTime() + SLOT_MS) } });
    if (count === 1) {
      try {
        return await werk();
      } finally {
        await db.schedulerState.updateMany({ where: { key }, data: { at: new Date(0) } });
      }
    }
    if (Date.now() > tot) throw new Error("Er loopt al een crawlaanvraag voor deze klant; probeer het zo opnieuw.");
    await slaap(40 + Math.random() * 80);
  }
}

/**
 * requestCrawl voor Vlot: één aanvraag per klant tegelijk, en werd het geen
 * nieuwe crawl (er liep er al een), dan gaat een reservering terug.
 */
export async function vraagCrawl(db: Db, site: { id: string; userId: string }, opts: Parameters<typeof requestCrawl>[2]): Promise<CrawlRequest> {
  const website = await db.vlotWebsite.findUnique({ where: { siteId: site.id }, select: { klantId: true } });
  const doe = async () => {
    const ctx: { klantId?: string; gereserveerd: boolean } = { gereserveerd: false };
    const uitkomst = await aanvraag.run(ctx, () => requestCrawl(db, site, opts));
    if (uitkomst.status === "active" && ctx.gereserveerd && ctx.klantId) await geefTerug(db, ctx.klantId);
    return uitkomst;
  };
  return website ? metKlantSlot(db, website.klantId, doe) : doe();
}
