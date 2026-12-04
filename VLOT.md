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
  dubbele aanvraag kost niets; een mislukte crawl telt wel. Aanvragen van één klant gaan na elkaar
  (een kort slot in `SchedulerState`), zodat een dubbelklik geen budget van een andere website
  van de klant vasthoudt.
- **Instellingen** (`VlotStandaard`, `VlotKlant`): Search Console-interval, crawls aan/uit, interval,
  pagina's per crawl, crawls per maand. Per keer uit de database gelezen: geen herstart nodig.
- **Afmelden**: `DELETE /api/vlot/websites/{id}` stopt de wachtende en lopende jobs van de website
  en verwijdert de gebruiker; site, crawls, zoekwoorden, pagina's, `VlotZoekPagina` en de
  Google-tokens gaan mee (cascade). De instellingen en het crawlverbruik van de klant blijven.
  Onbekende website: 404.

## Planners

Er draait in CrawlSEO één planner: `runScheduler` (`lib/jobs/scheduler.ts`). Die wordt aangeroepen door
- de job-loop in de app (`WORKER_MODE=inline`, standaard) of de worker (`WORKER_MODE=worker`),
  elke paar minuten;
- `/api/cron/tick` op een serverless host (Vercel Cron), alleen korte jobs.

Alle aanroepers delen één ronde per 10 minuten (`takePass`: één `UPDATE` met de tijd in de `WHERE`),
en per site en jobtype kan maar één job wachten of lopen (`Job.activeKey`, uniek). Een geplande meting
wordt dus één keer uitgevoerd, ook met meerdere processen.

Voor Vlot-sites slaat de ingebouwde crawlplanning ze over (`crawlPlanning`); de taak `vlot-crawls`
vraagt geplande crawls aan met het aantal pagina's van de klant, via hetzelfde crawlbeleid. Andere
sites volgen in `crawlPlanning` dezelfde regel als de ingebouwde planning: het crawlschema uit
Instellingen > Schedule (0 = uit) en een gespreide eerste crawl. De
Search Console-planning gebruikt het interval van de klant (`gscPlanning`, 0 = uit). Er is geen
andere interne planner die een crawl kan starten zonder het beleid.

## Variabelen (naast die van CrawlSEO)

| Variabele | |
| --- | --- |
| `VLOT_ADMIN_TOKEN` | minstens 32 tekens; zelfde waarde als `CRAWLSEO_ADMIN_TOKEN` in Vlot Beheer. Zonder: `/api/vlot` bestaat niet |
| `VLOT_CRAWL_UREN` | uren (Europe/Amsterdam) waarin geplande crawls starten, standaard `1-6`; `0-24` = altijd. Handmatige crawls altijd |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | dezelfde OAuth-client als Vlot Beheer (Search Console API aan) |
| `TOKEN_ENCRYPTION_KEYS` | optioneel: eigen sleutels voor de opgeslagen Google-tokens en API-sleutels, los van `NEXTAUTH_SECRET` (zie hieronder) |

Hosting: crawls zijn lange jobs en hebben de worker nodig (Docker, bijvoorbeeld op de VPS), niet
alleen Vercel.

## Sleutel voor de Google-tokens

Zonder `TOKEN_ENCRYPTION_KEYS` versleutelt CrawlSEO de Google-tokens (en API-sleutels en
webhookinstellingen) zoals upstream: met een sleutel afgeleid van `NEXTAUTH_SECRET`, opgeslagen als
`enc:v1:...`. Wie dat geheim wisselt, maakt alle Search Console-koppelingen onbruikbaar.

Met `TOKEN_ENCRYPTION_KEYS=<kid>:<sleutel>,<kid>:<sleutel>` (`lib/encryption.ts`):

- elke sleutel is 32 willekeurige bytes, als 64 hex-tekens of base64 (`openssl rand -hex 32`); de
  `kid` is een korte naam (letters, cijfers, `-`, `_`, hoogstens 32 tekens), bijvoorbeeld `2026-12`;
- nieuwe waarden worden versleuteld met de laatste sleutel in de lijst, als `enc:v2:<kid>:...`;
- lezen kan met elke sleutel in de lijst, en `enc:v1:` blijft leesbaar zolang `NEXTAUTH_SECRET`
  gelijk blijft;
- een onbekende `kid` of een verkeerde sleutel geeft "opnieuw toestemming" (geen 500), net als een
  ander `NEXTAUTH_SECRET` nu.

Overstappen of roteren (stappen voor de beheerder, niet automatisch):

1. Nieuwe sleutel achteraan toevoegen aan `TOKEN_ENCRYPTION_KEYS` en de app (en worker) herstarten.
   Vanaf dan wordt alles met die sleutel geschreven; een tokenvernieuwing zet een website vanzelf om.
2. De rest in een keer omzetten: `npx tsx scripts/encrypt-google-tokens.ts` toont de aantallen
   (droog), met `--apply` worden de tokens met de nieuwste sleutel opnieuw versleuteld. Nodig:
   `DATABASE_URL`, `NEXTAUTH_SECRET` en `TOKEN_ENCRYPTION_KEYS` zoals de app ze heeft.
3. Pas als het script geen tokens met een oudere sleutel meer telt: de oude sleutel uit de lijst
   halen, of `NEXTAUTH_SECRET` wisselen. Let op: API-sleutels en webhookinstellingen in het
   dashboard zet het script niet om; die gaan pas over als ze opnieuw worden opgeslagen. Sla ze dus
   eerst opnieuw op. Anders zijn ze na deze stap onleesbaar (een webhook stopt dan zonder melding)
   en moeten ze opnieuw worden ingevoerd.

## Login van het CrawlSEO-dashboard

Upstream liet bij een verkeerd ingestelde login (Auth.js geeft dan een foutobject in plaats van
null, bijvoorbeeld zonder `AUTH_TRUST_HOST` achter een proxy) iedereen binnen en las het dashboard
de sites van álle gebruikers. In deze fork telt een sessie zonder gebruiker als niet ingelogd
(`lib/auth.ts`). Melden bij upstream is aan te raden.

## Testen

```bash
npx vitest run extensions/vlot
TEST_DATABASE_URL=postgresql://…/crawlseo_test npx vitest run extensions/vlot/budget.pg.test.ts
# end-to-end over HTTP (lege testdatabase; app met WORKER_MODE=worker)
VLOT_ADMIN_TOKEN=… E2E_DATABASE=crawlseo_vlot_e2e node extensions/vlot/e2e.mjs
```
