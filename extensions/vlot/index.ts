import type { PrismaClient } from "@prisma/client";
import { getJobHandler, GSC_SYNC_JOB, registerJobHandler } from "@/lib/jobs/handlers";
import { setCrawlPolicy } from "@/lib/jobs/policy";
import { registerSchedule, registerSchedulerTask } from "@/lib/jobs/scheduler";
import { vlotCrawlBeleid } from "./beleid";
import { vlotGscHandler } from "./gsc";
import { crawlPlanning, gscPlanning, vlotCrawlTaak } from "./planning";

/** Alles van Vlot Beheer in deze fork; aangeroepen vanuit extensions/index.ts. */
export function registerVlot(db: PrismaClient): void {
  setCrawlPolicy(vlotCrawlBeleid(db));
  const gsc = getJobHandler(GSC_SYNC_JOB);
  if (gsc) registerJobHandler(vlotGscHandler(db, gsc));
  registerSchedule(gscPlanning(db));
  registerSchedule(crawlPlanning(db));
  registerSchedulerTask("vlot-crawls", vlotCrawlTaak(db));
}
