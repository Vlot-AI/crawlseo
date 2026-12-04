import type { PrismaClient } from "@prisma/client";
import * as read from "@/lib/api-v1/handlers";
import { openGoogleTokens } from "@/lib/google/token-store";
import { getTopKeywords } from "@/lib/seo-metrics";
import { PERIODE_DAGEN } from "./gsc";

/*
 * Wat de klant ziet onder "Vindbaarheid": per zoekopdracht de gemiddelde
 * positie, de verandering tegenover de vorige 28 dagen, vertoningen, klikken
 * en CTR. Alleen opgeslagen gegevens (via de leesfuncties van /api/v1); er
 * wordt nooit een sync of crawl gestart. Geen gegevens = geen rijen, nooit
 * nullen of geschatte posities.
 */

type Db = PrismaClient;

export type Status = "ok" | "niet-gekoppeld" | "opnieuw-toestemming" | "wacht-op-eerste-sync" | "geen-data" | "fout";

export type Verandering = { plaatsen: number; richting: "gestegen" | "gedaald" | "gelijk"; tekst: string };

const een = (n: number) => Math.round(n * 10) / 10;
const nl = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(".", ","));

/** Positie 12 → 8 = "4 plaatsen gestegen" (een lagere positie is beter). */
export function verandering(nu: number, vorig: number | null | undefined): Verandering | null {
  if (vorig === null || vorig === undefined || !Number.isFinite(vorig) || !Number.isFinite(nu)) return null;
  const plaatsen = een(een(vorig) - een(nu));
  if (Math.abs(plaatsen) < 0.1) return { plaatsen: 0, richting: "gelijk", tekst: "gelijk gebleven" };
  const aantal = Math.abs(plaatsen);
  const woord = aantal === 1 ? "plaats" : "plaatsen";
  return plaatsen > 0
    ? { plaatsen: aantal, richting: "gestegen", tekst: `${nl(aantal)} ${woord} gestegen` }
    : { plaatsen: aantal, richting: "gedaald", tekst: `${nl(aantal)} ${woord} gedaald` };
}

const dag = (d: Date) => d.toISOString().slice(0, 10);
const plus = (s: string, dagen: number) => dag(new Date(Date.parse(`${s}T00:00:00Z`) + dagen * 86_400_000));

/** De twee periodes van 28 dagen, eindigend op de laatste dag waarvan Google gegevens gaf. */
export function periodes(laatsteDag: string) {
  const nu = { startDate: plus(laatsteDag, -(PERIODE_DAGEN - 1)), endDate: laatsteDag };
  const vorige = { startDate: plus(nu.startDate, -PERIODE_DAGEN), endDate: plus(nu.startDate, -1) };
  return { nu, vorige };
}

export async function status(db: Db, websiteId: string) {
  const w = await db.vlotWebsite.findUnique({ where: { id: websiteId } });
  if (!w) return null;
  const [site, user] = await Promise.all([
    db.site.findUnique({ where: { id: w.siteId }, select: { id: true, domain: true, gscProperty: true } }),
    db.user.findUnique({ where: { id: w.userId }, select: { googleTokens: true } }),
  ]);
  // Niet te ontsleutelen (NEXTAUTH_SECRET gewijzigd, of de sleutel staat niet meer in TOKEN_ENCRYPTION_KEYS): opnieuw koppelen, net als getAccessToken (REAUTH_REQUIRED).
  let tokens: ReturnType<typeof openGoogleTokens> = null;
  let onleesbaar = false;
  try {
    tokens = openGoogleTokens(user?.googleTokens);
  } catch {
    onleesbaar = true;
  }
  const foutIsNieuwer = Boolean(w.gscLaatsteFout && (!w.gscLaatstGelukt || w.gscLaatsteFout > w.gscLaatstGelukt));
  let s: Status;
  if (!site?.gscProperty) s = "niet-gekoppeld";
  else if (onleesbaar) s = "opnieuw-toestemming";
  else if (!tokens?.refreshToken) s = "niet-gekoppeld";
  else if (foutIsNieuwer && w.gscFoutCode === "REAUTH_REQUIRED") s = "opnieuw-toestemming";
  else if (!w.gscLaatstGelukt) s = foutIsNieuwer ? "fout" : "wacht-op-eerste-sync";
  else s = foutIsNieuwer ? "fout" : "ok";
  return {
    website: w.id,
    klantId: w.klantId,
    naam: w.naam,
    domein: site?.domain ?? null,
    property: site?.gscProperty ?? null,
    status: s,
    laatstBijgewerkt: w.gscLaatstGelukt?.toISOString() ?? null,
    laatsteFout: foutIsNieuwer ? { wanneer: w.gscLaatsteFout!.toISOString(), code: w.gscFoutCode, melding: w.gscFout } : null,
    site,
  };
}

export async function rapport(db: Db, websiteId: string, limiet = 500) {
  const st = await status(db, websiteId);
  if (!st || !st.site) return null;
  const { site, ...rest } = st;
  const laatste = await db.keyword.findFirst({ where: { siteId: site.id }, orderBy: { date: "desc" }, select: { date: true } });
  if (!laatste) {
    return { ...rest, status: st.status === "ok" ? ("geen-data" as Status) : st.status, periode: null, vorigePeriode: null, zoekopdrachten: [] };
  }
  const p = periodes(dag(laatste.date));
  const params = (r: { startDate: string; endDate: string }, n: number) =>
    new URLSearchParams({ startDate: r.startDate, endDate: r.endDate, limit: String(n) });
  const nu = await read.keywords(site, params(p.nu, limiet));
  // De vorige periode voor precies deze zoekopdrachten, niet de top van toen: een zoekopdracht
  // die toen buiten de top viel (bijvoorbeeld 0 klikken), is anders ten onrechte "nieuw".
  const zoekwoorden = nu.keywords.map((k) => k.query);
  const vorig = zoekwoorden.length ? await getTopKeywords(site.id, p.vorige, zoekwoorden.length, zoekwoorden) : [];
  const vorige = new Map(vorig.map((k) => [k.query, k]));
  const zoekopdrachten = nu.keywords
    .filter((k) => k.impressions > 0)
    .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks)
    .map((k) => {
      const v = vorige.get(k.query);
      return {
        zoekopdracht: k.query,
        positie: een(k.position),
        vorigePositie: v && v.impressions > 0 ? een(v.position) : null,
        verandering: v && v.impressions > 0 ? verandering(k.position, v.position) : null,
        vertoningen: k.impressions,
        klikken: k.clicks,
        ctr: k.ctr,
        vorige: v ? { vertoningen: v.impressions, klikken: v.clicks, ctr: v.ctr } : null,
      };
    });
  return {
    ...rest,
    status: zoekopdrachten.length ? rest.status : rest.status === "ok" ? ("geen-data" as Status) : rest.status,
    periode: p.nu,
    vorigePeriode: p.vorige,
    zoekopdrachten,
  };
}

/** De pagina's die voor één zoekopdracht vertoningen kregen (laatste 28 dagen). */
export async function paginasVoor(db: Db, websiteId: string, zoekopdracht: string) {
  const w = await db.vlotWebsite.findUnique({ where: { id: websiteId }, select: { siteId: true } });
  if (!w) return null;
  const rijen = await db.vlotZoekPagina.findMany({
    where: { siteId: w.siteId, query: zoekopdracht, impressions: { gt: 0 } },
    orderBy: [{ impressions: "desc" }, { clicks: "desc" }],
    take: 100,
  });
  return {
    zoekopdracht,
    periode: rijen[0] ? { startDate: rijen[0].startDate, endDate: rijen[0].endDate } : null,
    paginas: rijen.map((r) => ({ pagina: r.page, positie: een(r.position), vertoningen: r.impressions, klikken: r.clicks, ctr: r.ctr })),
  };
}
