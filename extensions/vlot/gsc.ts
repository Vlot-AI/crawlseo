import type { PrismaClient } from "@prisma/client";
import { getDateRange } from "@/lib/date-utils";
import { getAccessToken, ReauthRequiredError } from "@/lib/google/google-auth";
import { JobError, type JobHandler } from "@/lib/jobs/types";
import { runGSCSync } from "@/lib/workers/gsc-sync";

/*
 * De Search Console-sync voor websites van Vlot: de gewone sync van CrawlSEO,
 * plus
 * - de eerste keer 60 dagen in plaats van 28, zodat de vorige periode van 28
 *   dagen meteen te vergelijken is (daarna 35: ruim één periode plus de
 *   dagen die Google nog bijwerkt);
 * - zoekopdracht x pagina over de laatste 28 dagen (VlotZoekPagina), voor
 *   "welke pagina's kregen vertoningen voor deze zoekopdracht";
 * - wanneer het voor het laatst lukte, of waarom niet (VlotWebsite).
 * Andere sites gaan door de gewone handler.
 */

type Db = PrismaClient;

export const PERIODE_DAGEN = 28;
const GSC_API = "https://www.googleapis.com/webmasters/v3";
const MAX_RIJEN = 25_000;

export function vlotGscHandler(db: Db, origineel: JobHandler): JobHandler {
  return {
    ...origineel,
    async run(ctx) {
      const website = await db.vlotWebsite.findUnique({ where: { siteId: ctx.job.siteId } });
      if (!website) return origineel.run(ctx);
      const site = await db.site.findUnique({ where: { id: ctx.job.siteId }, select: { id: true, userId: true, gscProperty: true } });
      try {
        if (!site?.gscProperty) {
          throw new JobError("Geen Search Console-property gekoppeld", { code: "NOT_CONNECTED", permanent: true });
        }
        const dagen = website.gscLaatstGelukt ? PERIODE_DAGEN + 7 : PERIODE_DAGEN * 2 + 4;
        const resultaat = await runGSCSync(site.userId, site.id, site.gscProperty, dagen);
        const paginas = await zoekPaginas(db, site.userId, site.id, site.gscProperty);
        await db.vlotWebsite.update({
          where: { id: website.id },
          data: { gscLaatstGelukt: new Date(), gscFoutCode: null, gscFout: null },
        });
        return { keywordsInserted: resultaat.keywordsInserted, pagesInserted: resultaat.pagesInserted, zoekPaginas: paginas, dagen };
      } catch (err) {
        const fout =
          err instanceof ReauthRequiredError
            ? new JobError(err.message, { code: "REAUTH_REQUIRED", permanent: true })
            : err;
        await db.vlotWebsite.update({
          where: { id: website.id },
          data: {
            gscLaatsteFout: new Date(),
            gscFoutCode: fout instanceof JobError ? (fout.code ?? "FOUT") : "FOUT",
            gscFout: (fout instanceof Error ? fout.message : String(fout)).slice(0, 500),
          },
        });
        throw fout;
      }
    },
  };
}

type Rij = { keys: string[]; clicks: number; impressions: number; ctr: number; position: number };

/** Zoekopdracht x pagina over de laatste 28 dagen; vervangt de vorige set van deze site in één keer. */
export async function zoekPaginas(db: Db, userId: string, siteId: string, property: string): Promise<number> {
  const { start, end } = getDateRange(PERIODE_DAGEN);
  const token = await getAccessToken(userId);
  const rijen: Rij[] = [];
  for (let startRow = 0; rijen.length < MAX_RIJEN; startRow += 25_000) {
    const r = await fetch(`${GSC_API}/sites/${encodeURIComponent(property)}/searchAnalytics/query`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ startDate: start, endDate: end, dimensions: ["query", "page"], rowLimit: 25_000, startRow }),
    });
    if (!r.ok) throw new Error(`Search Console gaf ${r.status} op zoekopdracht x pagina`);
    const data = (await r.json()) as { rows?: Rij[] };
    if (!data.rows?.length) break;
    rijen.push(...data.rows);
    if (data.rows.length < 25_000) break;
  }
  const data = rijen.slice(0, MAX_RIJEN).map((r) => ({
    siteId,
    query: r.keys[0],
    page: r.keys[1],
    clicks: r.clicks,
    impressions: r.impressions,
    ctr: r.ctr,
    position: r.position,
    startDate: start,
    endDate: end,
  }));
  await db.$transaction([db.vlotZoekPagina.deleteMany({ where: { siteId } }), db.vlotZoekPagina.createMany({ data })]);
  return data.length;
}
