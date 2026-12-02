-- CreateTable
CREATE TABLE "VlotWebsite" (
    "id" TEXT NOT NULL,
    "klantId" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "naam" TEXT,
    "gscLaatstGelukt" TIMESTAMP(3),
    "gscLaatsteFout" TIMESTAMP(3),
    "gscFoutCode" TEXT,
    "gscFout" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VlotWebsite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VlotKlant" (
    "id" TEXT NOT NULL,
    "gscSyncUren" INTEGER,
    "crawlAan" BOOLEAN,
    "crawlDagen" INTEGER,
    "paginasPerCrawl" INTEGER,
    "crawlsPerMaand" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VlotKlant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VlotStandaard" (
    "id" TEXT NOT NULL DEFAULT 'standaard',
    "gscSyncUren" INTEGER NOT NULL DEFAULT 24,
    "crawlAan" BOOLEAN NOT NULL DEFAULT true,
    "crawlDagen" INTEGER NOT NULL DEFAULT 7,
    "paginasPerCrawl" INTEGER NOT NULL DEFAULT 200,
    "crawlsPerMaand" INTEGER NOT NULL DEFAULT 8,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VlotStandaard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VlotCrawlVerbruik" (
    "klantId" TEXT NOT NULL,
    "maand" TEXT NOT NULL,
    "gebruikt" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "VlotCrawlVerbruik_pkey" PRIMARY KEY ("klantId","maand")
);

-- CreateTable
CREATE TABLE "VlotZoekPagina" (
    "id" TEXT NOT NULL,
    "siteId" TEXT NOT NULL,
    "query" TEXT NOT NULL,
    "page" TEXT NOT NULL,
    "clicks" INTEGER NOT NULL,
    "impressions" INTEGER NOT NULL,
    "ctr" DOUBLE PRECISION NOT NULL,
    "position" DOUBLE PRECISION NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,

    CONSTRAINT "VlotZoekPagina_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VlotWebsite_siteId_key" ON "VlotWebsite"("siteId");

-- CreateIndex
CREATE UNIQUE INDEX "VlotWebsite_userId_key" ON "VlotWebsite"("userId");

-- CreateIndex
CREATE INDEX "VlotWebsite_klantId_idx" ON "VlotWebsite"("klantId");

-- CreateIndex
CREATE INDEX "VlotZoekPagina_siteId_query_idx" ON "VlotZoekPagina"("siteId", "query");

-- AddForeignKey
ALTER TABLE "VlotWebsite" ADD CONSTRAINT "VlotWebsite_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VlotZoekPagina" ADD CONSTRAINT "VlotZoekPagina_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "Site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
