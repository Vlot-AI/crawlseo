// End-to-end over HTTP tegen een draaiende CrawlSEO-fork, zoals Vlot Beheer hem aanroept.
// ALLEEN tegen een lege testdatabase: het script maakt de tabellen eerst leeg.
//
//   VLOT_ADMIN_TOKEN=… E2E_URL=http://localhost:3900 E2E_DATABASE=crawlseo_vlot_e2e node extensions/vlot/e2e.mjs
//
// Start de app met WORKER_MODE=worker en zonder worker, zodat jobs blijven wachten.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const TOKEN = process.env.VLOT_ADMIN_TOKEN ?? '';
const BASIS = `${process.env.E2E_URL ?? 'http://localhost:3900'}/api/vlot`;
const DBNAAM = process.env.E2E_DATABASE ?? '';
if (!TOKEN || !/_e2e$|_test$/.test(DBNAAM)) {
  console.error('Zet VLOT_ADMIN_TOKEN en E2E_DATABASE (een testdatabase, eindigend op _e2e of _test).');
  process.exit(1);
}
const DB = ['-h', process.env.E2E_DBHOST ?? 'localhost', '-d', DBNAAM, '-v', 'ON_ERROR_STOP=1', '-qAt', '-c'];
const sql = (q) => execFileSync('psql', [...DB, q], { encoding: 'utf8' }).trim();

async function api(method, pad, body, token = TOKEN) {
  const r = await fetch(`${BASIS}/${pad}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
}
const stap = (t) => console.log(`✓ ${t}`);

// Schone start
sql(`TRUNCATE "Job", "Keyword", "Page", "VlotZoekPagina", "VlotWebsite", "VlotKlant", "VlotStandaard", "VlotCrawlVerbruik", "Site", "User" CASCADE`);

// 1. Alleen met het beheertoken
assert.equal((await api('GET', 'standaard', undefined, null)).status, 404);
assert.equal((await api('GET', 'standaard', undefined, 'x'.repeat(64))).status, 404);
stap('zonder of met verkeerd token: 404');

// 2. Twee klanten, klant A met twee websites
for (const [w, k, d] of [['bakker-a', 'klant-a', 'bakkera.nl'], ['bakker-a-shop', 'klant-a', 'shop.bakkera.nl'], ['schilder-b', 'klant-b', 'schilderb.nl']]) {
  const r = await api('PUT', `websites/${w}`, { klantId: k, domein: d, naam: w });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'niet-gekoppeld');
}
stap('klant A (bakker-a, bakker-a-shop) en klant B (schilder-b) aangemeld');

// 3. Search Console koppelen: alleen-lezen
const tokens = { accessToken: 'nep-access', refreshToken: 'nep-refresh', expiresAt: Date.now() + 3_600_000 };
assert.equal((await api('PUT', 'websites/bakker-a/google', { property: 'sc-domain:bakkera.nl', tokens: { ...tokens, scope: 'https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/drive' } })).status, 400);
for (const [w, p] of [['bakker-a', 'sc-domain:bakkera.nl'], ['schilder-b', 'https://schilderb.nl/']]) {
  const r = await api('PUT', `websites/${w}/google`, { property: p, tokens: { ...tokens, scope: 'https://www.googleapis.com/auth/webmasters.readonly' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.status, 'wacht-op-eerste-sync');
}
const opgeslagen = sql(`SELECT "googleTokens"::text FROM "User" u JOIN "VlotWebsite" w ON w."userId" = u.id WHERE w.id = 'bakker-a'`);
assert.ok(!opgeslagen.includes('nep-refresh'), 'tokens versleuteld opgeslagen');
stap('koppelen met andere Google-rechten geweigerd; alleen-lezen gekoppeld, tokens versleuteld');

// 4. Gesimuleerde sync (geen echte Google-data): zoekwoorden in beide periodes
const site = (w) => sql(`SELECT "siteId" FROM "VlotWebsite" WHERE id = '${w}'`);
const A = site('bakker-a'), B = site('schilder-b');
const kw = (s, q, d, pos, imp, cl) =>
  `INSERT INTO "Keyword" (id, "siteId", query, date, clicks, impressions, ctr, position) VALUES (gen_random_uuid()::text, '${s}', '${q}', '${d}', ${cl}, ${imp}, ${cl / imp}, ${pos});`;
sql(
  [
    kw(A, 'bakker leiden', '2026-10-10', 12, 100, 2),
    kw(A, 'bakker leiden', '2026-11-20', 8, 200, 10),
    kw(A, 'taart bestellen', '2026-11-21', 5, 50, 5),
    kw(B, 'schilder leiden', '2026-10-15', 4, 90, 6),
    kw(B, 'schilder leiden', '2026-11-20', 6, 80, 9),
    `INSERT INTO "VlotZoekPagina" (id, "siteId", query, page, clicks, impressions, ctr, position, "startDate", "endDate") VALUES
      ('zp1', '${A}', 'bakker leiden', 'https://bakkera.nl/', 8, 150, 0.053, 7.1, '2026-10-25', '2026-11-21'),
      ('zp2', '${A}', 'bakker leiden', 'https://bakkera.nl/brood', 2, 50, 0.04, 10.9, '2026-10-25', '2026-11-21');`,
    `UPDATE "VlotWebsite" SET "gscLaatstGelukt" = now() WHERE id IN ('bakker-a', 'schilder-b');`,
  ].join('\n'),
);

// 5. Rapport per website, en lezen start niets
const jobsVoor = sql(`SELECT count(*) FROM "Job"`);
const ra = await api('GET', 'websites/bakker-a/rapport');
assert.equal(ra.status, 200);
assert.equal(ra.data.status, 'ok');
assert.deepEqual(ra.data.periode, { startDate: '2026-10-25', endDate: '2026-11-21' });
const bakker = ra.data.zoekopdrachten.find((z) => z.zoekopdracht === 'bakker leiden');
assert.equal(bakker.verandering.tekst, '4 plaatsen gestegen');
assert.deepEqual([bakker.positie, bakker.vorigePositie, bakker.vertoningen, bakker.klikken], [8, 12, 200, 10]);
assert.ok(!ra.data.zoekopdrachten.some((z) => z.zoekopdracht === 'schilder leiden'));
const rb = await api('GET', 'websites/schilder-b/rapport');
assert.deepEqual(rb.data.zoekopdrachten.map((z) => z.zoekopdracht), ['schilder leiden']);
assert.equal(rb.data.zoekopdrachten[0].verandering.tekst, '2 plaatsen gedaald');
const shop = await api('GET', 'websites/bakker-a-shop/rapport');
assert.equal(shop.data.status, 'niet-gekoppeld');
assert.deepEqual(shop.data.zoekopdrachten, []);
assert.equal(sql(`SELECT count(*) FROM "Job"`), jobsVoor, 'rapport opvragen maakt geen jobs');
stap("rapport: '4 plaatsen gestegen', alleen eigen zoekopdrachten, geen nullen zonder koppeling, start niets");

// 6. Pagina's per zoekopdracht en andere website-ID's
const pa = await api('GET', `websites/bakker-a/zoekopdracht?q=${encodeURIComponent('bakker leiden')}`);
assert.deepEqual(pa.data.paginas.map((p) => p.pagina), ['https://bakkera.nl/', 'https://bakkera.nl/brood']);
const pb = await api('GET', `websites/schilder-b/zoekopdracht?q=${encodeURIComponent('bakker leiden')}`);
assert.deepEqual(pb.data.paginas, []);
assert.equal((await api('GET', 'websites/bestaat-niet/rapport')).status, 404);
const pad = await api('GET', `websites/${encodeURIComponent('../klanten/klant-a')}/rapport`);
assert.ok([400, 404].includes(pad.status) && !pad.data.zoekopdrachten, 'geen gegevens via een pad-truc');
stap("pagina's per zoekopdracht alleen van de eigen website; onbekende ID: 404");

// 7. Gedeeld crawlbudget, gelijktijdige aanvragen
assert.equal((await api('PUT', 'klanten/klant-a', { crawlsPerMaand: 3, paginasPerCrawl: 25 })).status, 200);
let geslaagd = 0;
for (let ronde = 0; ronde < 3; ronde++) {
  const r = await Promise.all(Array.from({ length: 12 }, (_, i) => api('POST', `websites/${i % 2 ? 'bakker-a' : 'bakker-a-shop'}/crawl`)));
  geslaagd += r.filter((x) => x.status === 202 && x.data.status === 'queued').length;
  assert.ok(r.every((x) => [202, 429].includes(x.status)), JSON.stringify(r.map((x) => x.status)));
  // De crawls "lopen af", zodat een volgende ronde nieuwe crawls kan vragen
  sql(`UPDATE "Job" SET status = 'SUCCEEDED', "activeKey" = NULL, "finishedAt" = now() WHERE type = 'crawl' AND status = 'QUEUED'`);
}
const ka = await api('GET', 'klanten/klant-a');
assert.equal(geslaagd, 3);
assert.equal(ka.data.verbruik.gebruikt, 3);
assert.equal(Number(sql(`SELECT count(*) FROM "Job" j JOIN "VlotWebsite" w ON w."siteId" = j."siteId" WHERE w."klantId" = 'klant-a' AND j.type = 'crawl'`)), 3);
assert.equal(sql(`SELECT DISTINCT payload->>'maxPages' FROM "Job" WHERE type = 'crawl'`), '25');
const op = await api('POST', 'websites/bakker-a/crawl');
assert.equal(op.status, 429);
assert.equal((await api('POST', 'websites/schilder-b/crawl')).status, 202, 'klant B heeft een eigen budget');
stap(`gedeeld budget klant A: 3 van 36 gelijktijdige aanvragen gelukt, 25 pagina's, klant B los`);

// 8. Instellingen werken zonder herstart
await api('PUT', 'klanten/klant-b', { crawlAan: false });
sql(`UPDATE "Job" SET status = 'SUCCEEDED', "activeKey" = NULL WHERE type = 'crawl'`);
assert.equal((await api('POST', 'websites/schilder-b/crawl')).status, 403);
await api('PUT', 'klanten/klant-b', { crawlAan: null });
assert.equal((await api('PUT', 'standaard', { crawlsPerMaand: -5 })).status, 400);
stap('crawls uit: direct geweigerd, zonder herstart; ongeldige standaard geweigerd');

// 9. Verbeterkansen voor het team
const t = await api('GET', 'websites/bakker-a/techniek');
assert.equal(t.status, 200);
assert.ok(Array.isArray(t.data.crawls.crawls) && Array.isArray(t.data.paginas.pages) && Array.isArray(t.data.kansen.feed));
stap('techniek en verbeterkansen leesbaar');

// 10. Website afmelden: alles van die website weg, de andere blijven
const userB = sql(`SELECT "userId" FROM "VlotWebsite" WHERE id = 'schilder-b'`);
assert.ok(Number(sql(`SELECT count(*) FROM "Job" WHERE "siteId" = '${B}' AND status = 'QUEUED'`)) > 0, 'er wacht nog een job');
const weg = await api('DELETE', 'websites/schilder-b');
assert.equal(weg.status, 200, JSON.stringify(weg.data));
assert.equal((await api('GET', 'websites/schilder-b')).status, 404);
assert.equal((await api('DELETE', 'websites/schilder-b')).status, 404);
for (const [tabel, kolom, waarde] of [['User', 'id', userB], ['Site', 'id', B], ['VlotWebsite', 'id', 'schilder-b'], ['Keyword', '"siteId"', B], ['Job', '"siteId"', B]]) {
  assert.equal(sql(`SELECT count(*) FROM "${tabel}" WHERE ${kolom} = '${waarde}'`), '0', `${tabel} van schilder-b`);
}
assert.deepEqual((await api('GET', 'klanten/klant-b')).data.websites, []);
assert.equal((await api('GET', 'websites/bakker-a/rapport')).data.status, 'ok');
stap('website afgemeld: gebruiker, site, zoekwoorden, jobs en Google-tokens weg; andere websites blijven');

console.log('\nEnd-to-end in orde.');
