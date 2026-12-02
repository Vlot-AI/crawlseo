# CrawlSEO voor Vlot.AI

Fork van [crawlseo/crawlseo](https://github.com/crawlseo/crawlseo) (MIT, copyright crawlseo; zie
[LICENSE](LICENSE)). Gestart op upstream-commit `4d8d7ea2b9e7789078e1d415d50aea38eab7bf9b`
("feat(mcp): inspect one URL through /api/v1 and the MCP (#112)"). `upstream` wijst naar de
originele repository; bijwerken met `git fetch upstream && git merge upstream/main`.

## Wat de fork toevoegt

Alles staat in `extensions/vlot/` (het uitbreidingspunt dat upstream voor forks heeft), plus:

| Bestand | Wijziging |
| --- | --- |
| `extensions/index.ts` | roept `registerVlot(db)` aan |
| `app/api/vlot/[...path]/route.ts` | de beheer-API voor Vlot Beheer |
| `prisma/schema.prisma` + migratie `20261203000000_vlot` | vijf `Vlot*`-tabellen; `Site` kreeg twee relatievelden |
| `lib/account.test.ts` | de drie Vlot-tabellen zonder gebruikersgegevens op de uitzonderingslijst |

- **Eén CrawlSEO-gebruiker per website.** Vlot Beheer meldt elke klantwebsite aan als eigen gebruiker
  met één site. De leesfuncties van `/api/v1` zien per gebruiker alleen die site, dus een website
  kan nooit de gegevens van een andere lezen. Klanten (meerdere websites) bestaan alleen in
  `VlotWebsite.klantId`.
- **Search Console** wordt in Vlot Beheer gekoppeld (OAuth, alleen-lezen). Het portaal stuurt de
  tokens en de gekozen property naar `PUT /api/vlot/websites/{id}/google`; scopes met schrijfrechten
  worden geweigerd. Beide gebruiken dezelfde `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`.
- **Sync**: de gewone sync, de eerste keer 60 dagen (zodat de vorige 28 dagen te vergelijken zijn),
  plus zoekopdracht x pagina (`VlotZoekPagina`) en de stand (`VlotWebsite.gscLaatstGelukt`, fout,
  `REAUTH_REQUIRED`).
- **Crawlbudget per klant** (`VlotCrawlVerbruik`): het crawlbeleid (`setCrawlPolicy`) geldt voor
  élke crawl in CrawlSEO (planner, crawlknop in de app, `/api/vlot`). Reserveren is één
  `INSERT ... ON CONFLICT DO UPDATE ... WHERE gebruikt < limiet`: gelijktijdige aanvragen kunnen
  samen niet boven de limiet komen (getest op Postgres, `budget.pg.test.ts`). Een geweigerde of
  dubbele aanvraag kost niets; een mislukte crawl telt wel.
- **Instellingen** (`VlotStandaard`, `VlotKlant`): Search Console-interval, crawls aan/uit, interval,
  pagina's per crawl, crawls per maand. Per keer uit de database gelezen: geen herstart nodig.

## Planners

Er draait in CrawlSEO één planner: `runScheduler` (`lib/jobs/scheduler.ts`). Die wordt aangeroepen door
- de job-loop in de app (`WORKER_MODE=inline`, standaard) of de worker (`WORKER_MODE=worker`),
  elke paar minuten;
- `/api/cron/tick` op een serverless host (Vercel Cron), alleen korte jobs.

Alle aanroepers delen één ronde per 10 minuten (`takePass`: één `UPDATE` met de tijd in de `WHERE`),
en per site en jobtype kan maar één job wachten of lopen (`Job.activeKey`, uniek). Een geplande meting
wordt dus één keer uitgevoerd, ook met meerdere processen.

Voor Vlot-sites slaat de ingebouwde crawlplanning ze over (`crawlPlanning`); de taak `vlot-crawls`
vraagt geplande crawls aan met het aantal pagina's van de klant, via hetzelfde crawlbeleid. De
Search Console-planning gebruikt het interval van de klant (`gscPlanning`, 0 = uit). Er is geen
andere interne planner die een crawl kan starten zonder het beleid.

## Variabelen (naast die van CrawlSEO)

| Variabele | |
| --- | --- |
| `VLOT_ADMIN_TOKEN` | minstens 32 tekens; zelfde waarde als `CRAWLSEO_ADMIN_TOKEN` in Vlot Beheer. Zonder: `/api/vlot` bestaat niet |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | dezelfde OAuth-client als Vlot Beheer (Search Console API aan) |

Hosting: crawls zijn lange jobs en hebben de worker nodig (Docker, bijvoorbeeld op de VPS), niet
alleen Vercel.

## Testen

```bash
npx vitest run extensions/vlot
TEST_DATABASE_URL=postgresql://…/crawlseo_test npx vitest run extensions/vlot/budget.pg.test.ts
```
