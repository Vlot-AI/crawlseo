import type { PrismaClient } from "@prisma/client";

/*
 * Monitoring-instellingen per klant van Vlot Beheer. VlotStandaard geldt voor
 * iedere klant; een waarde in VlotKlant overschrijft hem voor die klant. Alles
 * wordt per keer uit de database gelezen: een wijziging in het beheerportaal
 * werkt zonder herstart.
 */

type Db = PrismaClient;

export type Instellingen = {
  /** Uren tussen Search Console-syncs; 0 = uit. */
  gscSyncUren: number;
  crawlAan: boolean;
  /** Dagen tussen geplande crawls; 0 = alleen handmatig. */
  crawlDagen: number;
  paginasPerCrawl: number;
  /** Crawls per kalendermaand voor alle websites van de klant samen. */
  crawlsPerMaand: number;
};

export type Overschrijving = { [K in keyof Instellingen]: Instellingen[K] | null };

export const VELDEN: (keyof Instellingen)[] = ["gscSyncUren", "crawlAan", "crawlDagen", "paginasPerCrawl", "crawlsPerMaand"];

/** Grenzen, zodat een typefout in het portaal geen onbeperkte crawls geeft. */
export const GRENZEN = {
  gscSyncUren: [0, 24 * 30],
  crawlDagen: [0, 365],
  paginasPerCrawl: [1, 10_000],
  crawlsPerMaand: [0, 1_000],
} as const;

export async function standaard(db: Db): Promise<Instellingen> {
  const rij = await db.vlotStandaard.upsert({ where: { id: "standaard" }, create: { id: "standaard" }, update: {} });
  return {
    gscSyncUren: rij.gscSyncUren,
    crawlAan: rij.crawlAan,
    crawlDagen: rij.crawlDagen,
    paginasPerCrawl: rij.paginasPerCrawl,
    crawlsPerMaand: rij.crawlsPerMaand,
  };
}

export function samenvoegen(basis: Instellingen, eigen: Partial<Overschrijving> | null | undefined): Instellingen {
  const uit = { ...basis } as Record<keyof Instellingen, unknown>;
  for (const v of VELDEN) {
    const w = eigen?.[v];
    if (w !== null && w !== undefined) uit[v] = w;
  }
  return uit as Instellingen;
}

export async function instellingenVan(db: Db, klantId: string): Promise<{ geldend: Instellingen; eigen: Overschrijving; standaard: Instellingen }> {
  const [basis, rij] = await Promise.all([standaard(db), db.vlotKlant.findUnique({ where: { id: klantId } })]);
  const eigen = Object.fromEntries(VELDEN.map((v) => [v, rij?.[v] ?? null])) as Overschrijving;
  return { geldend: samenvoegen(basis, eigen), eigen, standaard: basis };
}

/** Controleert en normaliseert invoer uit het portaal. null = terug naar de standaard (alleen bij klanten). */
export function controleer(invoer: Record<string, unknown>, nullToegestaan: boolean): Partial<Overschrijving> {
  const uit: Partial<Overschrijving> = {};
  for (const v of VELDEN) {
    if (!(v in invoer)) continue;
    const w = invoer[v];
    if (w === null) {
      if (!nullToegestaan) throw new Error(`${v} mag niet leeg zijn`);
      (uit as Record<string, unknown>)[v] = null;
      continue;
    }
    if (v === "crawlAan") {
      if (typeof w !== "boolean") throw new Error("crawlAan moet waar of onwaar zijn");
      uit.crawlAan = w;
      continue;
    }
    const [min, max] = GRENZEN[v];
    if (typeof w !== "number" || !Number.isInteger(w) || w < min || w > max) throw new Error(`${v} moet een heel getal van ${min} t/m ${max} zijn`);
    (uit as Record<string, unknown>)[v] = w;
  }
  return uit;
}

/** "2026-12": de maand (UTC) waarin het budget telt. */
export const maandVan = (nu: Date) => nu.toISOString().slice(0, 7);

/** Eerste dag van de volgende maand, 00:00 UTC: dan begint het budget opnieuw. */
export function volgendeReset(nu: Date): Date {
  return new Date(Date.UTC(nu.getUTCFullYear(), nu.getUTCMonth() + 1, 1));
}
