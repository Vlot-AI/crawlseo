import type { PrismaClient } from "@prisma/client";
import { CRAWL_JOB, GSC_SYNC_JOB } from "@/lib/jobs/handlers";
import { DAY, scheduleConfig } from "@/lib/jobs/config";

const HOUR = 60 * 60_000;
import { type CustomSchedule, type DueRule, firstRunOffsetMs, type SchedulerTask, slackMs } from "@/lib/jobs/scheduler";
import { vraagCrawl } from "./beleid";
import { instellingenVan } from "./instellingen";

/*
 * Wanneer CrawlSEO iets doet voor websites van Vlot:
 * - Search Console-sync: om de zoveel uur als de klant heeft ingesteld (gscSyncUren).
 * - Crawls: de ingebouwde crawlplanning slaat Vlot-sites over (die zou het
 *   paginalimiet van de klant niet kennen). Een eigen planningstaak vraagt ze
 *   aan met het aantal pagina's van de klant, via het crawlbeleid.
 * Andere sites houden de gewone planning: SCHEDULE_* en het crawlschema dat
 *   de gebruiker zelf kiest in Instellingen > Schedule.
 *
 * Alle procesen (app, worker, Vercel-cron) delen één planningsronde per 10
 * minuten (takePass in lib/jobs/scheduler.ts), en per site en jobtype kan er
 * maar één job wachtend of lopend zijn (Job.activeKey): één geplande meting
 * wordt één keer uitgevoerd.
 */

type Db = PrismaClient;

function opTijd(intervalMs: number, laatst: Date | null, nu: Date): boolean {
  if (intervalMs <= 0) return false;
  if (!laatst) return true;
  return nu.getTime() - laatst.getTime() >= intervalMs - slackMs(intervalMs);
}

export function gscPlanning(db: Db): CustomSchedule {
  const isDue: DueRule = async (site, { now, lastQueuedAt }) => {
    if (!site.gscProperty) return false;
    const website = await db.vlotWebsite.findUnique({ where: { siteId: site.id }, select: { klantId: true } });
    if (!website) return opTijd(scheduleConfig().gscSyncMs, lastQueuedAt, now);
    const { geldend } = await instellingenVan(db, website.klantId);
    return opTijd(geldend.gscSyncUren * HOUR, lastQueuedAt, now);
  };
  return { type: GSC_SYNC_JOB, isDue };
}

/**
 * De ingebouwde crawlplanning, maar nooit voor Vlot-sites. Een geregistreerde planning vervangt
 * de ingebouwde helemaal, dus voor andere sites staat hier dezelfde regel als in
 * lib/jobs/scheduler.ts: het interval uit Instellingen > Schedule (UserSettings.crawlScheduleDays:
 * null = SCHEDULE_CRAWL_DAYS, 0 = uit) en een gespreide eerste crawl.
 */
export function crawlPlanning(db: Db): CustomSchedule {
  const isDue: DueRule = async (site, { now, lastQueuedAt, firstSeenAt }) => {
    if (await db.vlotWebsite.findUnique({ where: { siteId: site.id }, select: { id: true } })) return false;
    // Uit op de server: geen gebruikersinstelling zet het weer aan.
    const serverMs = scheduleConfig().crawlMs;
    if (serverMs <= 0) return false;
    const instelling = await db.userSettings.findUnique({ where: { userId: site.userId }, select: { crawlScheduleDays: true } });
    const dagen = instelling?.crawlScheduleDays;
    const intervalMs = dagen === null || dagen === undefined || !Number.isFinite(dagen) || dagen < 0 ? serverMs : dagen * DAY;
    if (intervalMs <= 0) return false;
    if (lastQueuedAt) return opTijd(intervalMs, lastQueuedAt, now);
    // Eerste geplande crawl: op een vaste plek in het eerste interval, en niet eerder dan een
    // interval na de laatste crawl van vóór de wachtrij.
    let wanneer = Math.max(firstSeenAt.getTime(), site.createdAt.getTime()) + firstRunOffsetMs(site.id, CRAWL_JOB, intervalMs);
    const vorige = await db.crawl.aggregate({ where: { siteId: site.id }, _max: { startedAt: true } });
    if (vorige._max.startedAt) wanneer = Math.max(wanneer, vorige._max.startedAt.getTime() + intervalMs - slackMs(intervalMs));
    return now.getTime() >= wanneer;
  };
  return { type: CRAWL_JOB, isDue };
}

/**
 * Uren (Europe/Amsterdam) waarin geplande crawls mogen starten: VLOT_CRAWL_UREN="1-6" (standaard),
 * "0-24" = altijd. De VPS heeft weinig processorkernen; overdag bouwt ook de salespipeline.
 */
export function binnenCrawlUren(nu: Date, instelling = process.env.VLOT_CRAWL_UREN): boolean {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec((instelling ?? "1-6").trim());
  const [van, tot] = m ? [Number(m[1]), Number(m[2])] : [1, 6];
  const uur = Number(new Intl.DateTimeFormat("nl-NL", { hour: "numeric", hourCycle: "h23", timeZone: "Europe/Amsterdam" }).format(nu));
  return van <= tot ? uur >= van && uur < tot : uur >= van || uur < tot;
}

/** Geplande crawls van Vlot-websites, met de instellingen van hun klant, alleen binnen de crawluren. */
export function vlotCrawlTaak(db: Db): SchedulerTask {
  return async (_db, { now }) => {
    if (!scheduleConfig().enabled || !binnenCrawlUren(now)) return;
    const websites = await db.vlotWebsite.findMany({ select: { siteId: true, userId: true, klantId: true } });
    for (const w of websites) {
      const { geldend } = await instellingenVan(db, w.klantId);
      if (!geldend.crawlAan || geldend.crawlDagen <= 0) continue;
      const laatste = await db.job.findFirst({ where: { siteId: w.siteId, type: CRAWL_JOB }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
      if (!opTijd(geldend.crawlDagen * DAY, laatste?.createdAt ?? null, now)) continue;
      const r = await vraagCrawl(db, { id: w.siteId, userId: w.userId }, { maxPages: geldend.paginasPerCrawl, source: "schedule" });
      if (r.status === "refused") console.log(`[vlot] geplande crawl voor ${w.siteId} geweigerd: ${r.reason}`);
    }
  };
}
