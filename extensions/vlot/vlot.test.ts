import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Vlot Beheer in de fork: rapport, budget, crawlbeleid en planning, en de
// afscherming per website. Echte Prisma-client op PGlite.

const holder = vi.hoisted(() => ({ db: null as PrismaClient | null, sessieUser: undefined as string | undefined }));
vi.mock("@/lib/db", async () => {
  const { lazyDb } = await import("@/lib/testing/pglite");
  return { db: lazyDb(holder) };
});
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: holder.sessieUser } }) }));
vi.mock("next/server", () => ({ after: vi.fn() }));

import { createTestDb, type TestDb } from "@/lib/testing/pglite";
import { setCrawlPolicy } from "@/lib/jobs/policy";
import { CRAWL_JOB } from "@/lib/jobs/handlers";
import { POST as crawlRoute } from "@/app/api/sites/[siteId]/crawl/route";
import { runScheduler } from "@/lib/jobs/scheduler";
import { scheduleConfig } from "@/lib/jobs/config";
import { toegestaneScopes, vlotApi } from "./api";
import { vlotCrawlBeleid } from "./beleid";
import { reserveer } from "./budget";
import { controleer, samenvoegen, volgendeReset, type Instellingen } from "./instellingen";
import { periodes, verandering } from "./rapport";
import { registerVlot } from "./index";
import { binnenCrawlUren } from "./planning";


const TOKEN = "t".repeat(40);
let t: TestDb;
let db: PrismaClient;

const api = (method: string, pad: string, body?: unknown, token = TOKEN) =>
  vlotApi(
    db,
    new Request(`http://crawlseo.test/api/vlot/${pad}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );

const dag = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function zoekwoord(siteId: string, query: string, datum: string, positie: number, vertoningen: number, klikken: number) {
  await db.keyword.create({ data: { siteId, query, date: dag(datum), position: positie, impressions: vertoningen, clicks: klikken, ctr: klikken / vertoningen } });
}

beforeAll(async () => {
  process.env.VLOT_ADMIN_TOKEN = TOKEN;
  process.env.NEXTAUTH_SECRET = "s".repeat(32);
  t = await createTestDb();
  db = holder.db = t.db;
  registerVlot(db);
  // Klant A met twee websites, klant B met één.
  for (const [w, k, d] of [
    ["bakker-a", "klant-a", "bakkera.nl"],
    ["bakker-a-shop", "klant-a", "shop.bakkera.nl"],
    ["schilder-b", "klant-b", "schilderb.nl"],
  ]) {
    const r = await api("PUT", `websites/${w}`, { klantId: k, domein: d, naam: w });
    expect(r.status).toBe(200);
  }
}, 120_000);

afterAll(async () => {
  setCrawlPolicy(null);
  await t?.close();
});

const siteVan = async (w: string) => (await db.vlotWebsite.findUniqueOrThrow({ where: { id: w } })).siteId;

describe("verandering en periodes", () => {
  it("positie 12 naar 8 is 4 plaatsen gestegen", () => {
    expect(verandering(8, 12)).toEqual({ plaatsen: 4, richting: "gestegen", tekst: "4 plaatsen gestegen" });
    expect(verandering(9, 8)?.tekst).toBe("1 plaats gedaald");
    expect(verandering(7.46, 9.94)?.tekst).toBe("2,4 plaatsen gestegen");
    expect(verandering(5, 5)?.richting).toBe("gelijk");
    expect(verandering(5, null)).toBeNull();
  });
  it("28 dagen tegen de 28 ervoor", () => {
    expect(periodes("2026-11-28")).toEqual({
      nu: { startDate: "2026-11-01", endDate: "2026-11-28" },
      vorige: { startDate: "2026-10-04", endDate: "2026-10-31" },
    });
  });
});

describe("instellingen", () => {
  const basis: Instellingen = { gscSyncUren: 24, crawlAan: true, crawlDagen: 7, paginasPerCrawl: 200, crawlsPerMaand: 8 };
  it("klant overschrijft de standaard, null valt terug", () => {
    expect(samenvoegen(basis, { crawlsPerMaand: 2, paginasPerCrawl: null })).toEqual({ ...basis, crawlsPerMaand: 2 });
  });
  it("weigert waarden buiten de grenzen", () => {
    expect(() => controleer({ crawlsPerMaand: -1 }, true)).toThrow();
    expect(() => controleer({ paginasPerCrawl: 1.5 }, true)).toThrow();
    expect(() => controleer({ crawlAan: null }, false)).toThrow();
    expect(controleer({ crawlAan: false, crawlDagen: null }, true)).toEqual({ crawlAan: false, crawlDagen: null });
  });
  it("reset op de eerste van de volgende maand (UTC)", () => {
    expect(volgendeReset(new Date("2026-12-31T23:00:00Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("toegang", () => {
  it("zonder of met verkeerd token bestaat /api/vlot niet", async () => {
    expect((await api("GET", "websites/bakker-a", undefined, "fout".repeat(10))).status).toBe(404);
    delete process.env.VLOT_ADMIN_TOKEN;
    expect((await api("GET", "websites/bakker-a")).status).toBe(404);
    process.env.VLOT_ADMIN_TOKEN = TOKEN;
  });
  it("elke website is een eigen gebruiker en site", async () => {
    const ws = await db.vlotWebsite.findMany();
    expect(new Set(ws.map((w) => w.userId)).size).toBe(3);
    expect(new Set(ws.map((w) => w.siteId)).size).toBe(3);
  });
  it("alleen leesrechten, of de rechten om de website toe te voegen", () => {
    const g = "https://www.googleapis.com/auth/";
    expect(toegestaneScopes(`${g}webmasters.readonly`)).toBe(true);
    expect(toegestaneScopes(`openid ${g}webmasters.readonly`)).toBe(true);
    expect(toegestaneScopes(`${g}webmasters ${g}siteverification.verify_only`)).toBe(true);
    expect(toegestaneScopes(`${g}webmasters.readonly ${g}siteverification.verify_only`)).toBe(false);
    expect(toegestaneScopes(`${g}webmasters ${g}drive`)).toBe(false);
    expect(toegestaneScopes(`${g}siteverification`)).toBe(false);
    expect(toegestaneScopes("")).toBe(false);
  });
  it("koppelen alleen met toegestane rechten", async () => {
    const tokens = { accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 };
    const schrijf = await api("PUT", "websites/bakker-a/google", {
      property: "sc-domain:bakkera.nl",
      tokens: { ...tokens, scope: "https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/drive" },
    });
    expect(schrijf.status).toBe(400);
    const ok = await api("PUT", "websites/bakker-a/google", {
      property: "sc-domain:bakkera.nl",
      tokens: { ...tokens, scope: "openid https://www.googleapis.com/auth/webmasters.readonly" },
    });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.property).toBe("sc-domain:bakkera.nl");
    expect(body.status).toBe("wacht-op-eerste-sync");
    // De sync staat in de wachtrij, niet uitgevoerd
    expect(await db.job.count({ where: { siteId: await siteVan("bakker-a"), type: "gsc-sync", status: "QUEUED" } })).toBe(1);
  });
});

describe("rapport", () => {
  beforeAll(async () => {
    const a = await siteVan("bakker-a");
    const b = await siteVan("schilder-b");
    await zoekwoord(a, "bakker leiden", "2026-10-10", 12, 100, 2);
    await zoekwoord(a, "bakker leiden", "2026-11-20", 8, 200, 10);
    await zoekwoord(a, "taart bestellen", "2026-11-21", 5, 50, 5);
    await zoekwoord(b, "schilder leiden", "2026-11-20", 3, 80, 9);
    await db.vlotZoekPagina.createMany({
      data: [
        { siteId: a, query: "bakker leiden", page: "https://bakkera.nl/", clicks: 8, impressions: 150, ctr: 0.05, position: 7, startDate: "2026-10-31", endDate: "2026-11-27" },
        { siteId: a, query: "bakker leiden", page: "https://bakkera.nl/brood", clicks: 2, impressions: 50, ctr: 0.04, position: 11, startDate: "2026-10-31", endDate: "2026-11-27" },
      ],
    });
    await db.vlotWebsite.update({ where: { id: "bakker-a" }, data: { gscLaatstGelukt: new Date("2026-11-24T06:00:00Z") } });
  });

  it("per zoekopdracht positie, verandering, vertoningen, klikken en CTR", async () => {
    const r = await (await api("GET", "websites/bakker-a/rapport")).json();
    expect(r.status).toBe("ok");
    expect(r.laatstBijgewerkt).toBe("2026-11-24T06:00:00.000Z");
    expect(r.periode).toEqual({ startDate: "2026-10-25", endDate: "2026-11-21" });
    const bakker = r.zoekopdrachten.find((z: { zoekopdracht: string }) => z.zoekopdracht === "bakker leiden");
    expect(bakker).toMatchObject({ positie: 8, vorigePositie: 12, vertoningen: 200, klikken: 10, ctr: 0.05 });
    expect(bakker.verandering.tekst).toBe("4 plaatsen gestegen");
    const taart = r.zoekopdrachten.find((z: { zoekopdracht: string }) => z.zoekopdracht === "taart bestellen");
    expect(taart.vorigePositie).toBeNull();
    expect(taart.verandering).toBeNull();
    expect(r.zoekopdrachten.map((z: { zoekopdracht: string }) => z.zoekopdracht)).not.toContain("schilder leiden");
  });

  it("pagina's per zoekopdracht, alleen van die website", async () => {
    const r = await (await api("GET", `websites/bakker-a/zoekopdracht?q=${encodeURIComponent("bakker leiden")}`)).json();
    expect(r.paginas.map((p: { pagina: string }) => p.pagina)).toEqual(["https://bakkera.nl/", "https://bakkera.nl/brood"]);
    const ander = await (await api("GET", `websites/schilder-b/zoekopdracht?q=${encodeURIComponent("bakker leiden")}`)).json();
    expect(ander.paginas).toEqual([]);
  });

  it("geen koppeling of geen data: geen posities, geen nullen", async () => {
    const shop = await (await api("GET", "websites/bakker-a-shop/rapport")).json();
    expect(shop.status).toBe("niet-gekoppeld");
    expect(shop.zoekopdrachten).toEqual([]);
    expect(shop.periode).toBeNull();
    expect((await api("GET", "websites/bestaat-niet/rapport")).status).toBe(404);
  });

  it("verlopen toestemming wordt gemeld", async () => {
    await db.vlotWebsite.update({
      where: { id: "bakker-a" },
      data: { gscLaatsteFout: new Date("2026-11-25T06:00:00Z"), gscFoutCode: "REAUTH_REQUIRED", gscFout: "expired" },
    });
    expect((await (await api("GET", "websites/bakker-a")).json()).status).toBe("opnieuw-toestemming");
    await db.vlotWebsite.update({ where: { id: "bakker-a" }, data: { gscLaatsteFout: null, gscFoutCode: null, gscFout: null } });
  });

  it("het rapport opvragen start geen sync of crawl", async () => {
    const voor = await db.job.count();
    await api("GET", "websites/bakker-a/rapport");
    await api("GET", "websites/bakker-a/techniek");
    expect(await db.job.count()).toBe(voor);
  });
});

describe("crawlbudget per klant", () => {
  beforeEach(async () => {
    await db.job.deleteMany({ where: { type: CRAWL_JOB } });
    await db.vlotCrawlVerbruik.deleteMany();
  });

  it("twee websites van één klant delen het budget", async () => {
    expect((await api("PUT", "klanten/klant-a", { crawlsPerMaand: 2, paginasPerCrawl: 50 })).status).toBe(200);
    expect((await api("POST", "websites/bakker-a/crawl")).status).toBe(202);
    expect((await api("POST", "websites/bakker-a-shop/crawl")).status).toBe(202);
    // Derde crawl van klant A (andere website, nieuwe job nodig): op
    await db.job.deleteMany({ where: { type: CRAWL_JOB } });
    const op = await api("POST", "websites/bakker-a/crawl");
    expect(op.status).toBe(429);
    expect((await op.json()).fout).toMatch(/budget/);
    // Klant B heeft een eigen budget
    expect((await api("POST", "websites/schilder-b/crawl")).status).toBe(202);
    const k = await (await api("GET", "klanten/klant-a")).json();
    expect(k.verbruik).toMatchObject({ gebruikt: 2, limiet: 2 });
    expect(k.websites.map((w: { id: string }) => w.id)).toEqual(["bakker-a", "bakker-a-shop"]);
    expect(Date.parse(k.verbruik.reset)).toBeGreaterThan(Date.now());
  });

  it("een lopende crawl opnieuw aanvragen kost geen budget", async () => {
    await api("PUT", "klanten/klant-a", { crawlsPerMaand: 5 });
    await api("POST", "websites/bakker-a/crawl");
    await api("POST", "websites/bakker-a/crawl");
    expect((await (await api("GET", "klanten/klant-a")).json()).verbruik.gebruikt).toBe(1);
  });

  it("de crawlknop van CrawlSEO zelf kan het budget niet omzeilen", async () => {
    await api("PUT", "klanten/klant-b", { crawlsPerMaand: 0 });
    const site = await db.site.findUniqueOrThrow({ where: { id: await siteVan("schilder-b") } });
    holder.sessieUser = site.userId;
    const r = await crawlRoute(new Request("http://x/", { method: "POST", body: JSON.stringify({ maxPages: 10 }) }), {
      params: Promise.resolve({ siteId: site.id }),
    });
    expect(r.status).toBe(429);
    await api("PUT", "klanten/klant-b", { crawlsPerMaand: null });
  });

  it("crawls uit of te veel pagina's: geweigerd", async () => {
    const beleid = vlotCrawlBeleid(db);
    const site = { id: await siteVan("schilder-b"), userId: "x" };
    await api("PUT", "klanten/klant-b", { crawlAan: false });
    expect(await beleid(site, { source: "manual", maxPages: 10 })).toMatchObject({ ok: false, status: 403 });
    await api("PUT", "klanten/klant-b", { crawlAan: null, paginasPerCrawl: 20 });
    expect(await beleid(site, { source: "manual", maxPages: 21 })).toMatchObject({ ok: false, status: 403 });
    await api("PUT", "klanten/klant-b", { paginasPerCrawl: null });
  });

  it("limiet 0 reserveert niets", async () => {
    expect(await reserveer(db, "leeg", 0)).toEqual({ ok: false, gebruikt: 0 });
  });
});

describe("crawluren", () => {
  it("standaard 01:00-06:00 Nederlandse tijd, instelbaar", () => {
    expect(binnenCrawlUren(new Date("2026-12-03T01:30:00Z"))).toBe(true); // 02:30 in Amsterdam
    expect(binnenCrawlUren(new Date("2026-12-03T12:00:00Z"))).toBe(false);
    expect(binnenCrawlUren(new Date("2026-12-03T12:00:00Z"), "0-24")).toBe(true);
    expect(binnenCrawlUren(new Date("2026-12-03T22:30:00Z"), "22-4")).toBe(true); // 23:30
  });
});

describe("planning", () => {
  beforeAll(() => {
    process.env.VLOT_CRAWL_UREN = "0-24";
  });
  beforeEach(async () => {
    await db.job.deleteMany();
    await db.vlotCrawlVerbruik.deleteMany();
    await db.schedulerState.deleteMany();
  });

  it("één pass per keer, geplande crawls met de instellingen van de klant", async () => {
    await api("PUT", "klanten/klant-a", { crawlsPerMaand: 1, paginasPerCrawl: 30, crawlDagen: 7 });
    const config = { ...scheduleConfig({}), enabled: true };
    const eerste = await runScheduler(db, { config, force: true });
    expect(eerste.ran).toBe(true);
    const crawlsA = await db.job.findMany({
      where: { type: CRAWL_JOB, siteId: { in: [await siteVan("bakker-a"), await siteVan("bakker-a-shop")] } },
    });
    // Budget 1 voor twee websites: maar één crawl, met 30 pagina's
    expect(crawlsA).toHaveLength(1);
    expect(crawlsA[0].payload).toEqual({ maxPages: 30 });
    // Een tweede proces in dezelfde tien minuten plant niets
    expect((await runScheduler(db, { config })).ran).toBe(false);
  });

  it("de ingebouwde crawlplanning slaat Vlot-sites over", async () => {
    await api("PUT", "klanten/klant-a", { crawlAan: false });
    await api("PUT", "klanten/klant-b", { crawlAan: false });
    await runScheduler(db, { config: { ...scheduleConfig({}), enabled: true, crawlMs: 1 }, force: true });
    expect(await db.job.count({ where: { type: CRAWL_JOB } })).toBe(0);
    await api("PUT", "klanten/klant-a", { crawlAan: null });
    await api("PUT", "klanten/klant-b", { crawlAan: null });
  });

  it("Search Console-sync volgens de klant; 0 = uit", async () => {
    await api("PUT", "klanten/klant-a", { gscSyncUren: 0 });
    await runScheduler(db, { config: { ...scheduleConfig({}), enabled: true }, force: true });
    expect(await db.job.count({ where: { type: "gsc-sync" } })).toBe(0);
    await api("PUT", "klanten/klant-a", { gscSyncUren: 6 });
    await runScheduler(db, { config: { ...scheduleConfig({}), enabled: true }, force: true });
    expect(await db.job.count({ where: { type: "gsc-sync" } })).toBe(1);
  });
});
