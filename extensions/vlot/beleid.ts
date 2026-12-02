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

/**
 * requestCrawl met teruggave: werd het geen nieuwe crawl (er liep er al een,
 * gelijktijdig gestart), dan gaat de reservering terug.
 */
export async function vraagCrawl(db: Db, site: { id: string; userId: string }, opts: Parameters<typeof requestCrawl>[2]): Promise<CrawlRequest> {
  const ctx: { klantId?: string; gereserveerd: boolean } = { gereserveerd: false };
  const uitkomst = await aanvraag.run(ctx, () => requestCrawl(db, site, opts));
  if (uitkomst.status === "active" && ctx.gereserveerd && ctx.klantId) await geefTerug(db, ctx.klantId);
  return uitkomst;
}
