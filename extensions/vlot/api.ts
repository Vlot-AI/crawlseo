import { timingSafeEqual } from "crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import * as read from "@/lib/api-v1/handlers";
import { ApiError } from "@/lib/api-v1/params";
import { ACTIVE_CRAWL_STATUSES, stopCrawls } from "@/lib/crawler/lifecycle";
import { sealGoogleTokens } from "@/lib/google/token-store";
import { GSC_SYNC_JOB } from "@/lib/jobs/handlers";
import { requestSiteJob } from "@/lib/jobs/site-jobs";
import { vraagCrawl } from "./beleid";
import { verbruik } from "./budget";
import { controleer, instellingenVan, standaard } from "./instellingen";
import { paginasVoor, rapport, status } from "./rapport";

/*
 * /api/vlot: de koppeling met Vlot Beheer (het beheerportaal), alleen met
 * Authorization: Bearer $VLOT_ADMIN_TOKEN. Zonder dat token bestaat de route
 * niet (404). Elke website van Vlot is een eigen CrawlSEO-gebruiker met één
 * site, dus de leesfuncties van /api/v1 zien per website alleen die website.
 *
 * PUT    /api/vlot/websites/{id}                  { klantId, domein, naam }  aanmelden of bijwerken
 * GET    /api/vlot/websites/{id}                  status van de koppeling
 * DELETE /api/vlot/websites/{id}                  afmelden: website, alle gegevens en Google-tokens weg
 * PUT    /api/vlot/websites/{id}/google           { tokens, property }      Search Console koppelen (alleen-lezen, of na automatisch toevoegen)
 * DELETE /api/vlot/websites/{id}/google           koppeling verwijderen
 * GET    /api/vlot/websites/{id}/rapport          zoekopdrachten, laatste 28 dagen tegen de 28 ervoor
 * GET    /api/vlot/websites/{id}/zoekopdracht?q=  pagina's met vertoningen voor die zoekopdracht
 * GET    /api/vlot/websites/{id}/techniek         crawls, problemen van de laatste crawl, verbeterkansen
 * POST   /api/vlot/websites/{id}/crawl            handmatige crawl, binnen het budget van de klant
 * GET    /api/vlot/klanten/{klantId}              instellingen, verbruik, websites
 * PUT    /api/vlot/klanten/{klantId}              overschrijvingen (null = standaard)
 * GET    /api/vlot/standaard   PUT /api/vlot/standaard
 */

type Db = PrismaClient;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const ALLEEN_LEZEN = "https://www.googleapis.com/auth/webmasters.readonly";
const SCHRIJVEN = "https://www.googleapis.com/auth/webmasters";
const VERIFIEREN = "https://www.googleapis.com/auth/siteverification.verify_only";
const OPENID = new Set(["openid", "email", "profile", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"]);

/**
 * Toegestane Google-rechten: alleen-lezen (gewone koppeling), of de rechten waarmee het portaal de
 * website zelf aan Search Console toevoegt en verifieert (webmasters + siteverification.verify_only).
 * Niets anders. CrawlSEO gebruikt de tokens hoe dan ook alleen om te lezen.
 */
export function toegestaneScopes(scope: unknown): boolean {
  const s = String(scope ?? "").split(/\s+/).filter(Boolean);
  const leest = s.includes(ALLEEN_LEZEN) || s.includes(SCHRIJVEN);
  const bekend = s.every((x) => x === ALLEEN_LEZEN || x === SCHRIJVEN || x === VERIFIEREN || OPENID.has(x));
  const verifieertAlleenMet = !s.includes(VERIFIEREN) || s.includes(SCHRIJVEN);
  return leest && bekend && verifieertAlleenMet;
}

function geautoriseerd(req: Request): boolean {
  const token = process.env.VLOT_ADMIN_TOKEN?.trim();
  if (!token || token.length < 32) return false;
  const gegeven = Buffer.from(req.headers.get("authorization") ?? "");
  const verwacht = Buffer.from(`Bearer ${token}`);
  return gegeven.length === verwacht.length && timingSafeEqual(gegeven, verwacht);
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    if (b && typeof b === "object" && !Array.isArray(b)) return b as Record<string, unknown>;
  } catch {
    /* leeg of geen JSON */
  }
  throw new ApiError(400, "Ongeldige invoer");
}

function id(s: string | undefined, wat: string): string {
  if (!s || !ID.test(s)) throw new ApiError(400, `Ongeldige ${wat}`);
  return s;
}

async function website(db: Db, websiteId: string) {
  const w = await db.vlotWebsite.findUnique({ where: { id: websiteId } });
  if (!w) throw new ApiError(404, "Website niet gevonden");
  // De site kan net weg zijn (een gelijktijdige afmelding): dan ook 404, geen 500.
  const site = await db.site.findUnique({ where: { id: w.siteId }, select: { id: true, userId: true, domain: true, gscProperty: true } });
  if (!site) throw new ApiError(404, "Website niet gevonden");
  return { w, site };
}

/** Website aanmelden of bijwerken: eigen gebruiker en site, klant erbij. */
async function zetWebsite(db: Db, websiteId: string, b: Record<string, unknown>) {
  const klantId = id(typeof b.klantId === "string" ? b.klantId : undefined, "klant");
  const domein = typeof b.domein === "string" ? b.domein.trim().toLowerCase() : "";
  if (!HOST.test(domein)) throw new ApiError(400, "Ongeldig domein");
  const naam = typeof b.naam === "string" ? b.naam.slice(0, 200) : null;
  const bestaand = await db.vlotWebsite.findUnique({ where: { id: websiteId } });
  if (bestaand) {
    await db.$transaction([
      db.vlotWebsite.update({ where: { id: websiteId }, data: { klantId, naam } }),
      db.site.update({ where: { id: bestaand.siteId }, data: { domain: domein } }),
    ]);
  } else {
    await db.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email: `${websiteId.toLowerCase()}@website.vlot.invalid`, name: naam } });
      const site = await tx.site.create({ data: { userId: user.id, domain: domein } });
      await tx.vlotWebsite.create({ data: { id: websiteId, klantId, naam, siteId: site.id, userId: user.id } });
    });
  }
  return status(db, websiteId).then((s) => s && { ...s, site: undefined });
}

async function koppelGoogle(db: Db, websiteId: string, b: Record<string, unknown>) {
  const { w, site } = await website(db, websiteId);
  const property = typeof b.property === "string" ? b.property.trim() : "";
  if (!/^sc-domain:[a-z0-9.-]+$/.test(property) && !/^https?:\/\/[^\s/]+\/\S*$/.test(property)) throw new ApiError(400, "Ongeldige property");
  const t = (b.tokens ?? {}) as Record<string, unknown>;
  if (typeof t.refreshToken !== "string" || typeof t.accessToken !== "string") throw new ApiError(400, "Tokens ontbreken");
  if (!toegestaneScopes(t.scope)) throw new ApiError(400, "Alleen leestoegang tot Search Console (of de rechten om de website toe te voegen) is toegestaan");
  const nieuweProperty = site.gscProperty !== property;
  await db.$transaction([
    db.user.update({
      where: { id: w.userId },
      data: {
        googleTokens: sealGoogleTokens({
          accessToken: t.accessToken,
          refreshToken: t.refreshToken,
          expiresAt: typeof t.expiresAt === "number" ? t.expiresAt : Date.now(),
          tokenType: "Bearer",
          scope: String(t.scope ?? ALLEEN_LEZEN),
        }),
      },
    }),
    db.site.update({ where: { id: site.id }, data: { gscProperty: property } }),
    // Andere property: oude cijfers weg, de eerste sync haalt weer beide periodes op.
    ...(nieuweProperty
      ? [
          db.keyword.deleteMany({ where: { siteId: site.id } }),
          db.page.deleteMany({ where: { siteId: site.id } }),
          db.vlotZoekPagina.deleteMany({ where: { siteId: site.id } }),
        ]
      : []),
    db.vlotWebsite.update({
      where: { id: websiteId },
      data: { gscFoutCode: null, gscFout: null, gscLaatsteFout: null, ...(nieuweProperty && { gscLaatstGelukt: null }) },
    }),
  ]);
  const { job } = await requestSiteJob(db, { type: GSC_SYNC_JOB, siteId: site.id, source: "manual" });
  return { ...(await status(db, websiteId)), site: undefined, job: { id: job.id, status: job.status } };
}

async function ontkoppelGoogle(db: Db, websiteId: string) {
  const { w, site } = await website(db, websiteId);
  await db.$transaction([
    db.user.update({ where: { id: w.userId }, data: { googleTokens: Prisma.DbNull } }),
    db.site.update({ where: { id: site.id }, data: { gscProperty: null } }),
  ]);
  return { ...(await status(db, websiteId)), site: undefined };
}

/**
 * Website afmelden. Eerst de wachtende en lopende jobs van de site stoppen (een worker houdt dan
 * bij zijn volgende heartbeat op) en de crawls afbreken die in dit proces lopen; dan de gebruiker
 * verwijderen. Via onDelete: Cascade gaan de site, VlotWebsite, crawls, zoekwoorden, pagina's,
 * VlotZoekPagina, jobs en de Google-tokens (op de gebruiker) mee. Google wordt niet gevraagd de
 * toestemming in te trekken: de tokens komen van het portaal. Klantinstellingen en het
 * crawlverbruik van de klant blijven staan.
 */
async function verwijderWebsite(db: Db, websiteId: string) {
  const { w, site } = await website(db, websiteId);
  const reden = "Gestopt: de website is afgemeld";
  await db.job.updateMany({
    where: { siteId: site.id, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "FAILED", activeKey: null, finishedAt: new Date(), heartbeatAt: null, lastError: reden },
  });
  const actief = await db.crawl.findMany({ where: { siteId: site.id, status: { in: ACTIVE_CRAWL_STATUSES } }, select: { id: true } });
  stopCrawls(actief.map((c) => c.id), reden);
  // deleteMany: een tweede, gelijktijdige aanvraag krijgt 404 in plaats van een fout.
  const { count } = await db.user.deleteMany({ where: { id: w.userId } });
  if (count === 0) throw new ApiError(404, "Website niet gevonden");
  return { id: websiteId, verwijderd: true };
}

async function techniek(db: Db, websiteId: string) {
  const { site } = await website(db, websiteId);
  const leesSite = { id: site.id, domain: site.domain, gscProperty: site.gscProperty };
  // Pagina's van de laatste 28 dagen (zelfde leesfunctie als /api/v1/sites/{id}/pages): voor "veel vertoningen, weinig klikken".
  const [crawls, kansen, paginas] = await Promise.all([
    read.crawls(leesSite, new URLSearchParams({ limit: "10" })),
    read.opportunities(leesSite),
    read.pages(leesSite, new URLSearchParams({ days: "28", limit: "200" })),
  ]);
  const problemen = await read.crawlIssues(leesSite, "latest", new URLSearchParams({ limit: "200" })).catch((e) => {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  });
  return { crawls, problemen, kansen, paginas };
}

async function crawl(db: Db, websiteId: string) {
  const { w, site } = await website(db, websiteId);
  const { geldend } = await instellingenVan(db, w.klantId);
  const r = await vraagCrawl(db, { id: site.id, userId: site.userId }, { maxPages: geldend.paginasPerCrawl, source: "manual" });
  if (r.status === "refused") throw new ApiError(r.httpStatus, r.reason);
  return { status: r.status, job: { id: r.job.id, status: r.job.status }, ...(r.status === "queued" && { maxPages: r.maxPages }) };
}

async function klant(db: Db, klantId: string) {
  const [inst, websites] = await Promise.all([
    instellingenVan(db, klantId),
    db.vlotWebsite.findMany({ where: { klantId }, select: { id: true, naam: true }, orderBy: { id: "asc" } }),
  ]);
  return { klantId, ...inst, verbruik: await verbruik(db, klantId, inst.geldend.crawlsPerMaand), websites };
}

export async function vlotApi(db: Db, req: Request): Promise<Response> {
  if (!geautoriseerd(req)) return json({ fout: "Niet gevonden" }, 404);
  try {
    const pad = new URL(req.url).pathname.replace(/^\/api\/vlot\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const [wat, sleutel, onderdeel] = pad;
    const m = req.method;
    if (wat === "standaard" && pad.length === 1) {
      if (m === "GET") return json(await standaard(db));
      if (m === "PUT") {
        const data = controleer(await body(req), false);
        await standaard(db);
        await db.vlotStandaard.update({ where: { id: "standaard" }, data: data as never });
        return json(await standaard(db));
      }
    }
    if (wat === "klanten" && pad.length === 2) {
      const k = id(sleutel, "klant");
      if (m === "GET") return json(await klant(db, k));
      if (m === "PUT") {
        const data = controleer(await body(req), true);
        await db.vlotKlant.upsert({ where: { id: k }, create: { id: k, ...(data as object) }, update: data as never });
        return json(await klant(db, k));
      }
    }
    if (wat === "websites" && pad.length >= 2) {
      const w = id(sleutel, "website");
      if (pad.length === 2 && m === "PUT") return json(await zetWebsite(db, w, await body(req)));
      if (pad.length === 2 && m === "GET") {
        const s = await status(db, w);
        if (!s) throw new ApiError(404, "Website niet gevonden");
        return json({ ...s, site: undefined });
      }
      if (pad.length === 2 && m === "DELETE") return json(await verwijderWebsite(db, w));
      if (pad.length === 3) {
        if (onderdeel === "google" && m === "PUT") return json(await koppelGoogle(db, w, await body(req)));
        if (onderdeel === "google" && m === "DELETE") return json(await ontkoppelGoogle(db, w));
        if (onderdeel === "rapport" && m === "GET") {
          const r = await rapport(db, w);
          if (!r) throw new ApiError(404, "Website niet gevonden");
          return json(r);
        }
        if (onderdeel === "zoekopdracht" && m === "GET") {
          const q = new URL(req.url).searchParams.get("q") ?? "";
          if (!q || q.length > 500) throw new ApiError(400, "Geef een zoekopdracht");
          const r = await paginasVoor(db, w, q);
          if (!r) throw new ApiError(404, "Website niet gevonden");
          return json(r);
        }
        if (onderdeel === "techniek" && m === "GET") return json(await techniek(db, w));
        if (onderdeel === "crawl" && m === "POST") return json(await crawl(db, w), 202);
      }
    }
    return json({ fout: "Niet gevonden" }, 404);
  } catch (e) {
    if (e instanceof ApiError) return json({ fout: e.message }, e.status);
    if (e instanceof Error && /moet|mag niet/.test(e.message)) return json({ fout: e.message }, 400);
    if (e instanceof Error && e.message.startsWith("Er loopt al een crawlaanvraag")) return json({ fout: e.message }, 409);
    console.error("[vlot] api:", e);
    return json({ fout: "Interne fout" }, 500);
  }
}
