# Report: carico DB da crawler su italia-cantieri (04/12/2026)

Brief: `docs/brief-2026-12-04-carico-db-crawler.md` (commit de77179, presente nella base).
Worktree: `/Users/albertoriolfo/progetti/italia-cantieri-wt-cache`, ramo `fix/cache-carico-db` da `main` (de77179, nessun merge necessario).
Nessun push, nessuna migration, nessun build completo, nessuna spesa. Sul DB solo letture leggere (enum, `stats_cache`, `cron.job_run_details`, due righe di prova).

> **Aggiornamento dopo la review (04/12, sera).** Le correzioni richieste dall'orchestratore sono nella sezione «Correzioni dopo la review» in fondo. Due cose cambiano rispetto al testo qui sotto: il timeout non usa più `AbortSignal.timeout` (faceva partire 3 retry) e le pagine statiche che leggono il DB non sono più ISR prerenderizzate al build ma `force-dynamic` con i dati in `unstable_cache`. La tabella della mappa è aggiornata.

## Esito in breve

La causa principale non erano i conteggi ma il **mancato ISR**: le quattro rotte più visitate dai crawler (`/cantiere/[slug]`, `/comune/[slug]`, `/[regione]/[provincia]`, `/bando/[slug]`) uscivano `Cache-Control: private, no-cache, no-store`, cioè venivano renderizzate **a ogni visita** con tutte le loro query. Le pagine ISR (home, regione, bandi) invece si rigeneravano **ogni 60 secondi** invece che ogni ora. Corretti entrambi, poi aggregati in cache oraria, SANATORIA e timeout.

## Commit

| Blocco | Sha | File |
|---|---|---|
| SANATORIA | `143ea4b` | `src/lib/supabase/queries/cantieri.ts`, `src/lib/supabase/queries/__tests__/cantieri.test.ts` |
| Cache aggregati | `34be46a` | `src/lib/supabase/queries/cantieri.ts`, test |
| ISR e header | `4aa2d5b` | 4 `page.tsx` dinamiche, `src/lib/supabase/client.ts`, `queries/{cantieri,cantieri-scheda,bandi}.ts`, `src/app/__tests__/isr-rotte.test.ts`, test |
| Timeout | `4387638` | `src/lib/supabase/client.ts`, `src/lib/supabase/__tests__/client.test.ts`, `queries/{cantieri-scheda,bandi}.ts` |
| Count stimati | nessun commit | vedi punto 3 |

Verifica: `npx vitest run` 10 file, 37 test verdi. `npx tsc --noEmit -p .` senza errori nei file `src/`. RED reali per ogni blocco (funzione assente, `SANATORIA` inviato al DB, rotte senza `generateStaticParams`, `revalidate: 60`, errori DB restituiti come `null`/`[]`, `cachedFetch` non esportata).

`tsconfig.tsbuildinfo` risulta modificato da `tsc` nel worktree: non committato.

## 1. Diagnosi con evidenze

Header letti in produzione il 04/12 (curl con user agent da browser):

| URL | Cache-Control prima | Significato |
|---|---|---|
| `/cantiere/2026-bologna-974093-cila` | `private, no-cache, no-store` | render e query a ogni visita |
| `/comune/bologna` | `private, no-cache, no-store` | idem |
| `/emilia-romagna/bologna` | `private, no-cache, no-store` (3,8 s) | idem, con paginazione fino a 18 pagine da 1.000 righe |
| `/bando/x` | `private, no-cache, no-store` | idem |
| `/`, `/piemonte`, `/bandi` | `s-maxage=60, stale-while-revalidate` | ISR a 60 s invece di 3600 |
| `/statistiche`, `/regioni` | `s-maxage=3, stale-while-revalidate` | rigenerazione ISR in errore: Next riprova ogni 3-30 s |
| `/cantieri/nuova-costruzione` | `s-maxage=3600` | corretta (ha `generateStaticParams`) |

Perché (sorgente di Next 14.1 in `node_modules/next/dist`):
- `build/utils.js` `buildAppStaticPaths`: se un segmento dinamico non ha `generateStaticParams`, `paths: undefined` e la rotta non entra in `prerender-manifest` come ISR: diventa dinamica. Per `[regione]/[provincia]` basta che manchi a `[provincia]` (il `generateStaticParams` di `[regione]/page.tsx` non vale per la rotta figlia, solo quello di un layout).
- `server/lib/patch-fetch.js`: una fetch con `next.revalidate` minore di quello della pagina **abbassa il revalidate della pagina**. Il client Supabase forzava `revalidate: 60` su ogni fetch.
- `server/response-cache/index.js`: se la rigenerazione lancia, la pagina vecchia viene rimessa in cache con revalidate fra 3 e 30 s, da cui `s-maxage=3` (e un nuovo tentativo ogni pochi secondi, cioè altro carico durante l'incidente).

## 2. Mappa: query al DB per pagina a cache mancata

Conteggio delle richieste PostgREST. «Prima» per le rotte dinamiche vale **a ogni visita**; «dopo» vale **una volta l'ora per URL**, le visite successive nell'ora costano 0. Gli aggregati condivisi (in corsivo) si pagano una volta l'ora per tutto il sito, non per pagina.

| Rotta | Funzioni chiamate | Prima | Dopo |
|---|---|---|---|
| `cantiere/[slug]` | `getCantiereSchedaBySlug` (metadata + pagina), `countFirmsByComune`, `getCantieriScheda({comune, limit 4})`, `CantieriSimiliVicini` → `getCantieri({comune, limit 4})`, `getAllComuni` (già in cache) | ~4 a ogni visita | ~3 l'ora per scheda, *+1 l'ora per comune* (imprese) |
| `comune/[slug]` | `getAllComuni` (cache), `getCantieriScheda` limit 1 (metadata) e limit 12, `getAggregatiAnonimiByComune`, `countFirmsByComune` | ~4 a ogni visita | ~3 l'ora per comune, *imprese condivise con le schede* |
| `[regione]` | RPC `get_stats_cache('cantieri_regioni')`, `getRegioneStats` (1 count exact + `fetchAllPages` fino a 30 pagine + 18 count exact categorie, in metadata e pagina), `getEnrichedCount`, RPC province, `getCantieriScheda` limit 12 | ~52 ogni 60 s per regione visitata, più 20 regioni al build | 2 l'ora per regione, *+~50 l'ora per regione (regione-stats)*; 0 al build |
| `[regione]/[provincia]` | 2 RPC stats cache, `getCantieriScheda` limit 1 + `getEnrichedCount` (metadata), `getCantieriByComune` (`fetchAllPages`, 1 pagina ogni 1.000 cantieri: TO = 18), `getCantieriScheda` limit 12 | ~4 + N pagine a ogni visita (TO ~22) | 3 l'ora per provincia, *+N l'ora per provincia (comuni-per-provincia)* |
| `cantieri/[intervento]` | `getInterventoAggregato` (lista + paginazione province) | ISR 3600, tutti i pillar al build | ISR alla prima visita; 0 al build |
| `bando/[slug]` | `getBandoBySlug` (metadata + pagina, ora con `React.cache`) | 1-2 a ogni visita | 1 l'ora per bando |
| `/` (home) | RPC `get_cantieri_home_stats`, RPC regioni | 2 ogni 60 s, più il build | `force-dynamic`: render a ogni visita, DB *2 l'ora* (unstable_cache) |
| `/statistiche` | home stats, regioni, `getTipoTitoloDistribution` (1 + 7 count exact, uno fallito per SANATORIA), `getTopCategorie(15)` (18 count exact) | ~28 ogni 3-30 s mentre era in errore, più il build | `force-dynamic`, DB *~28 l'ora* in cache condivisa |
| `/regioni`, `/per-pubbliche-amministrazioni` | RPC stats cache | 1 ogni 60 s, più il build | `force-dynamic`, DB *1 l'ora* |
| `/bandi` | `getBandi` (count planned) | 1 ogni 60 s, più il build | `force-dynamic`, `getBandiRecenti` *1 l'ora* |
| `/esplora` | `getCantieriScheda(filtri, 'index')` | 1 a ogni visita (usa `searchParams`: resta dinamica) | invariato (ora `force-dynamic` esplicito, errori = nessun risultato) |
| `sitemap.ts` | RPC regioni, `getAllProvince` | 2 ogni 60 s, più il build | `force-dynamic`, DB *2 l'ora* |
| `llms.txt` | nessuna query (solo pillar statici) | 0 | 0 |
| `/api/cantieri`, `/api/comuni/autocomplete` | `getCantieri`, `searchComuni` (`force-dynamic`) | a ogni chiamata | invariato, tranne `tipo_titolo` non valido che ora non tocca il DB |

## Cosa ho fatto, blocco per blocco

**SANATORIA** (`143ea4b`). L'errore `invalid input value for enum cantiere_titolo_enum: "SANATORIA"` veniva da `getTipoTitoloDistribution`, che iterava `TIPO_TITOLO_LABELS` di `@websonica/cantieri-core` (contiene `SANATORIA`, l'enum DB no). Ho aggiunto `TIPI_TITOLO_DB` (i 9 valori dell'enum letti dal DB il 04/12) e `isTipoTitoloDb()`. La distribuzione interroga solo i tipi validi: il conteggio di SANATORIA era già 0 per errore, quindi i numeri mostrati non cambiano. Anche `getCantieri` (`/api/cantieri?tipo_titolo=...`) con un valore fuori enum risponde `{data: [], total: 0}` come prima, ma senza lanciare la query.

**Cache aggregati** (`34be46a`). Stesso schema di `fetchComuniAttivi`: `unstable_cache` con `revalidate: 3600` e tag `cantieri-aggregati` (aggiunto anche a `comuni-attivi`), funzione interna che **lancia** sugli errori. In cache: `getTipoTitoloDistribution`, `getTopCategorie` (una voce per regione o nazionale, il `limit` si applica dopo), `getRegioneStats`, `getCantieriByComune` (per provincia), `countFirmsByComune` (per comune in minuscolo: `ilike` non distingue le maiuscole). `fetchAllPages` ora lancia invece di fermarsi in silenzio, così un conteggio parziale non resta in cache per un'ora.

**ISR e header** (`4aa2d5b`). `generateStaticParams() { return [] }` su `cantiere/[slug]`, `comune/[slug]`, `bando/[slug]`, `[regione]/[provincia]`: nessuna pagina generata al build, ciascuna generata alla prima visita e poi servita dalla cache per un'ora (`s-maxage=3600`). Fetch Supabase a `revalidate: 3600` invece di 60, così il revalidate delle pagine resta quello dichiarato. Con l'ISR un errore transitorio non deve diventare una pagina in cache per un'ora: `getCantiereSchedaBySlug` e `getBandoBySlug` restituiscono `null` solo se la riga non esiste e lanciano sugli errori (prima un timeout produceva un 404), `getCantieriScheda` e `getAggregatiAnonimiByComune` lanciano invece di restituire liste vuote, `resolveComune` lancia se la lista comuni è vuota (prima: «Comune non trovato»). Quando la rigenerazione lancia, Next serve l'ultima pagina buona.

**Timeout** (`4387638`, **superato da `8000d4d`**, vedi Correzioni dopo la review). `cachedFetch` passava `signal: init.signal ?? AbortSignal.timeout(8000)` (`TIMEOUT_QUERY_MS`). Una chiamata che sotto carico durerebbe 15-60 s si chiude a 8 s, la query di pagina lancia e ISR serve la pagina vecchia (alla prima generazione: pagina d'errore, non memorizzata). Effetto collaterale gestito: React non deduplica le fetch con `signal`, quindi le letture per slug ripetute fra `generateMetadata` e pagina passano da `React.cache`. Il timeout chiude la connessione HTTP verso PostgREST. Non è garantito che annulli la query già partita su Postgres: lì decide lo `statement_timeout` del ruolo `anon`.

## 3. Count exact → estimated/planned: nessuna modifica, scelta motivata

I `count: 'exact'` rimasti (`getTipoTitoloDistribution`, `getTopCategorie`, `getRegioneStats`, `countFirmsByComune`) alimentano numeri mostrati esatti («N cantieri attivi in Veneto», «N imprese e studi attivi a Bologna», grafici di /statistiche). Passarli a `estimated` con filtri avrebbe cambiato i numeri mostrati (stima del planner), cosa che il brief vieta. Restano esatti ma **dentro la cache oraria**, come chiede il brief. Le liste (`getCantieri`, `getCantieriScheda`, `getBandi`) erano già `estimated`/`planned`. `getKpiStats` (3 count exact) non è chiamata da nessuna pagina: non l'ho toccata.

## 4. Header di cache e Cloudflare

**`headers()` in `next.config.js`: non aggiunto, sarebbe inefficace.** In Next 14.1 l'header `Cache-Control` delle pagine viene riscritto al momento della risposta (`server/send-payload.js` `sendRenderResult` e `base-server.js`): `s-maxage=<revalidate>` per l'ISR, `private, no-cache, no-store` per il dinamico. Quello di `next.config.js` viene sovrascritto. La correzione vera è quella fatta: le pagine ora sono ISR e Next manda da solo `s-maxage=3600, stale-while-revalidate`.

**Serve una Cache Rule su Cloudflare** (la attiva l'orchestratore). Cloudflare di default non mette in cache l'HTML (`cf-cache-status: DYNAMIC` anche con `s-maxage`). Proposta:
- Quando: hostname `www.italiacantieri.it`, path che **non** inizia per `/api`, e **nessuno** degli header `RSC`, `Next-Router-Prefetch`, `Next-Router-State-Tree` presente nella richiesta.
- Allora: Eligible for cache; Edge TTL «usa l'header Cache-Control dell'origine» (così le pagine `private, no-store` come `/esplora` restano escluse); Browser TTL rispetta l'origine; cache key con query string inclusa (default).
- **Attenzione, avvelenamento della cache**: Next risponde sullo **stesso URL** con l'HTML o con il payload RSC (testo per il router) a seconda dell'header `RSC: 1`, e lo segnala con `Vary: RSC, ...`. Cloudflare ignora `Vary`. Senza l'esclusione degli header sopra, una sola richiesta con `RSC: 1` farebbe servire a tutti il payload RSC al posto della pagina. Le navigazioni interne di Next 14.1 aggiungono anche `?_rsc=...`, ma un bot può mandare l'header senza parametro.
- Collaudo dopo l'attivazione: `curl -sI` due volte su una scheda (`cf-cache-status: HIT` alla seconda), e `curl -s -H 'RSC: 1' <url>` seguito da `curl -s <url>`: la seconda risposta deve restare HTML.

## 5. Cosa resta da fare a mano

1. **Build e deploy** (orchestratore): dopo il deploy verificare con `curl -sI` che `/cantiere/<slug>`, `/comune/bologna`, `/emilia-romagna/bologna`, `/bando/<slug>` escano `s-maxage=3600` e `x-nextjs-cache` HIT/STALE, e che `/` e `/piemonte` passino da `s-maxage=60` a `3600`.
2. **Cache Rule Cloudflare**, come al punto 4, con l'esclusione degli header RSC.
3. **`refresh_stats_cache` in errore** (vedi Errori trovati): senza un refresh riuscito, home, /regioni, /statistiche e le pagine regione/provincia mostrano numeri fermi al 02/12. Serve un intervento sul DB (statement timeout della funzione, o della parte `cantiere_fascia_valore`): non l'ho toccato.
4. Nessun indice o RPC nuovi sono indispensabili per questa correzione. Opzionale nelle Proposte.

## Errori trovati

1. **SANATORIA fuori enum** (corretto, `143ea4b`): query fallita a ogni rigenerazione di /statistiche.
2. **Rotte dinamiche senza ISR** (corretto, `4aa2d5b`): schede, comuni, province e bandi renderizzati a ogni visita. È la causa principale del carico del 04/12.
3. **Revalidate 60 imposto dal client** (corretto, `4aa2d5b`): home, regioni, bandi e sitemap rigenerati ogni minuto invece che ogni ora.
4. **`refresh_stats_cache` fallisce da due notti** (non corretto, DB): `cron.job_run_details` riporta `canceling statement due to statement timeout` il 03/12 alle 03:00 (`cantieri_home`) e il 04/12 alle 03:00 (`cantiere_fascia_valore`), il fallback delle 03:40 è fallito entrambe le volte (`job startup timeout`, statement timeout su `bandi_home`). `stats_cache.updated_at` è fermo al 02/12 03:00. I commenti in `cantieri.ts` dicono «refreshato ogni ora da pg_cron», ma il job gira una volta al giorno (`0 3 * * *`).
5. **/statistiche e /regioni in `s-maxage=3`**: la rigenerazione ISR falliva (RPC in errore sotto carico) e Next la ritentava ogni 3-30 s, aggiungendo carico.
6. **Pagine «non trovato» con stato 200**: `/cantiere/x-test-inesistente`, `/bando/x`, `/comune/torino` rispondono 200 con il titolo «... non trovato» (soft 404). Probabile causa: `loading.tsx` (root e `cantiere/[slug]`) fa partire lo streaming con 200 prima di `notFound()`. Non toccato (fuori perimetro: cambierebbe il comportamento SEO). Da riverificare dopo il deploy con l'ISR.
7. **Sitemap province incompleta**: `getAllProvince` chiede `limit(20000)` ma PostgREST ne restituisce al massimo 1.000 (max-rows): le province in sitemap sono solo quelle presenti nelle prime 1.000 righe. Non toccato (contenuto sitemap fuori perimetro).
8. **Stats regione sottostimate**: `getRegioneStats` conta province e comuni su al massimo 30.000 righe (`fetchAllPages`, 30 pagine); il Piemonte ne ha ~60.000, quindi «N province, N Comuni» può essere sottostimato. `importo_lavori` è sempre NULL, quindi `importo_totale` vale sempre 0. Non toccato (cambierebbe i dati mostrati).
9. **Codice morto**: `getKpiStats`, `getCantiereBySlug`, `getAllCantieriSlugs` non sono chiamate da nessuna pagina.
10. **Anomalia non spiegata**: `/cantieri/nuova-costruzione` esce `s-maxage=3600` pur usando lo stesso client con `revalidate: 60`, mentre home, regione e bandi escono 60. Non cambia la correzione (ora tutto è 3600) ma va riletto dopo il deploy.

## Self-review

- Perimetro: testi, layout, URL, metadati SEO e contenuto della sitemap invariati. Cambiano la frequenza (pagine e aggregati al massimo una volta l'ora) e il comportamento in errore: dove prima un errore DB dava una pagina vuota o un 404, ora la rigenerazione lancia e resta la pagina precedente (alla prima generazione: pagina d'errore non memorizzata). È ciò che il brief chiede al punto 6.
- Freschezza: i dati di schede, comuni e liste ora possono avere fino a un'ora di ritardo (prima: tempo reale sulle dinamiche, 60 s sulle ISR). È il revalidate già dichiarato da ogni pagina.
- `/esplora` resta dinamica (usa `searchParams`): una query per visita, con count estimated. Non è fra le rotte del brief.
- Prima visita di una scheda mai vista: costa come prima (~3 query). Il guadagno sta nelle visite ripetute, nella rigenerazione oraria invece che al minuto e negli aggregati condivisi. Un crawler che visita 100.000 schede diverse genera ancora 100.000 render, ma ognuno leggero e limitato a 8 s: per quello servono la Cache Rule e il blocco Cloudflare già attivo.
- Test: verificano comportamento osservabile (quali query partono, cosa succede sugli errori, revalidate e chiavi registrate). `isr-rotte.test.ts` legge il sorgente delle pagine: è una guardia di regressione, perché il render delle pagine non è testabile in vitest (env node, niente JSX server).

## Proposte (fuori perimetro)

1. `getCantieriByComune` potrebbe leggere `comuni_attivi_mv` (stessa definizione: `count(*)` per comune su `cantieri_pubblici_attivi`, già in cache via `getAllComuni`): zero query invece di N pagine, ma con dati aggiornati alla notte invece che all'ora.
2. `getRegioneStats`: province, comuni e totale dalle cache esistenti (`cantieri_province`, `comuni_attivi_mv`, `cantieri_regioni`) invece di paginare 30.000 righe. Numeri più corretti di oggi (punto 8), ma diversi: serve l'OK.
3. Una RPC `GROUP BY tipo_titolo` e una per le categorie sostituirebbero 26 count con 2 query, sempre in cache oraria.
4. Correggere `refresh_stats_cache` (punto 4): è la fonte dei numeri della home.
5. Un `revalidateTag('cantieri-aggregati')` chiamato dalla pipeline di ingestion permetterebbe di aggiornare gli aggregati subito dopo un import.

## Correzioni dopo la review (04/12, sera)

Review: `review-cantieri-cache.md` (1 bloccante, 4 importanti, 5 minori). Vincoli nuovi rispettati: nessun `next build`, nessuna query al DB di produzione (nemmeno in lettura) da questo punto in poi. Suite: `npx vitest run` 10 file, 53 test verdi; `npx tsc --noEmit -p .` senza errori in `src/`.

| Punto | Sha | Cosa |
|---|---|---|
| 1. Timeout senza retry (BLOCCANTE) | `8000d4d` | `db.timeout` di supabase-js e `rest.retry = false` |
| 2. Il build non interroga il DB | `2bac0a5` | `generateStaticParams` vuoti, statiche `force-dynamic` con `unstable_cache` |
| 3. `/esplora` torna a «nessun risultato» | `1d30d38` | `getCantieriSchedaOVuoto` |
| 4. Contatori secondari a 0 | `70312d6` | `countFirmsByComune`, aggregati anonimi del comune |
| 5. Cache ISR su disco | nessun commit | proposta e `DECISIONE RICHIESTA` qui sotto |
| 6. Minori | `ecc0ce3` (più parti in `8000d4d` e `70312d6`) | vedi sotto |

### 1. Timeout: una sola richiesta per query (`8000d4d`)

Il rilievo era giusto: `AbortSignal.timeout()` produce un `TimeoutError`, e postgrest-js 2.106 (`dist/index.cjs:269-278`) ritenta tutto ciò che non è `AbortError` su GET/HEAD, 3 volte con attese 1+2+4 s. Ritenta anche le risposte 503 e 520 (`RETRYABLE_STATUS_CODES`, `index.cjs:21`), cioè proprio quelle di un PostgREST saturo.

Correzione in `src/lib/supabase/client.ts`:
- `db: { timeout: TIMEOUT_QUERY_MS }` è l'opzione ufficiale di supabase-js. postgrest-js crea un `AbortController` per richiesta e chiama `abort()` senza argomento (`index.cjs:4750-4770`), quindi un `AbortError` che non viene ritentato. Il timer viene cancellato a risposta arrivata.
- `rest.retry = false` sull'istanza: supabase-js 2.106 non passa l'opzione `retry` al `PostgrestClient` (`supabase-js/dist/index.mjs:650`), ma ogni `from()`/`rpc()` la legge da `this.retry` (`index.cjs:4785`). È una proprietà interna: se un aggiornamento di supabase-js la rinomina, il test fallisce.
- Fattore comune: `creaClientServer(url, key, timeoutMs)`, usato dal singleton e dal test.

Evidenza:
- RED: test con server HTTP locale (`/lento` non risponde mai, `/occupato` risponde 503) e client con il meccanismo precedente. Entrambi i test sono andati oltre i 5 s di vitest a causa dei retry.
- GREEN: 1 richiesta per `/lento`, errore in circa 330 ms con timeout a 300 ms; 1 richiesta per `/occupato`.

Rilievo 6 (minore) annotato nel commento di `client.ts`: le rivalidazioni in background della data cache di Next rifanno la fetch senza `signal` (`patch-fetch.js:384`), quindi per quelle vale solo lo `statement_timeout` del DB.

### 2. Il build non interroga più il DB (`2bac0a5`)

**Cosa ho cambiato**
- `[regione]` e `cantieri/[intervento]`: `generateStaticParams` restituisce `[]` (prima: 20 regioni dalla RPC e tutti i pillar). ISR alla prima visita, come le altre rotte dinamiche.
- `/`, `/statistiche`, `/regioni`, `/bandi`, `/per-pubbliche-amministrazioni`, `sitemap.ts`: `export const dynamic = 'force-dynamic'` al posto di `revalidate = 3600`. Renderizzate a ogni visita, ma tutti i dati arrivano da `unstable_cache`:
  - nuove voci di cache: `global-stats`, `regioni-stats-cache`, `province-stats-cache`, `province-sitemap`, `bandi-recenti`;
  - già in cache: `tipo-titolo-distribuzione`, `top-categorie`.
  Il DB viene letto una volta l'ora per voce. `getAllProvince` e `getBandiRecenti` degradano a vuoto fuori dalla cache, come prima, senza memorizzare il fallimento.
- `/esplora`: `force-dynamic` esplicito. Era già dinamica per `searchParams`; ora il build non tenta nemmeno il prerender.

**Perché non ISR per le pagine statiche.** In Next 14.1 una rotta senza parametri o è prerenderizzata al build (`build/index.js:1096-1110`: `!isDynamic` porta ad `appStaticPaths.set(page, [page])` e poi all'export) o è dinamica. Non esiste un ISR «alla prima visita» per le rotte statiche. L'unica eccezione è il compile mode sperimentale (`experimental.isExperimentalCompile`), che ho scartato.
- Alternativa valutata e scartata: al build restituire dati segnaposto con revalidate breve. La prima visita dopo ogni deploy (magari Googlebot) vedrebbe la home con 0 cantieri.
- Costo della scelta: queste ~7 URL escono `private, no-store` e Cloudflare non le mette in cache. Ogni visita è un render, ma senza DB.

**Come ho verificato, senza build, che il build non fa query.** Ho letto il sorgente di Next 14.1.0 e il codice delle rotte.
1. `build/utils.js:1168`: con `dynamic === 'force-dynamic'` il build imposta `appConfig.revalidate = 0`. In `build/index.js:1096` la rotta entra in `appStaticPaths` solo se `revalidate !== 0`, e solo `appStaticPaths` viene esportato (prerenderizzato, `build/index.js:1415`). Quindi le pagine `force-dynamic` non vengono renderizzate al build.
2. Rotte dinamiche: `buildAppStaticPaths` (`build/utils.js:1004-1056`) chiama `generateStaticParams`, che ora restituisce `[]` senza toccare il DB. `appStaticPaths.set(path, [])` (`build/index.js:1090-1092`) non prerenderizza nulla. `prerenderFallback` (`:1123-1126`) abilita la generazione alla prima visita (`fallback: null`, cioè blocking, `:1631`).
3. Al build Next importa i moduli delle rotte (`isPageStatic`) e chiama `generateStaticParams`. A livello di modulo il codice delle query crea solo i wrapper `unstable_cache`/`React.cache`; il client Supabase è creato al primo uso (`createServerClient`, lazy). Nessuna fetch all'import.
4. Restano prerenderizzate le pagine statiche che **non** importano `@/lib/supabase` (chi-siamo, glossario, guide e `guide/[slug]` con i pillar da file, legal, contatti, per-le-imprese, iscriviti, `llms.txt`, `_not-found`). Le ho cercate con grep: nessuna importa query. Anche layout, `not-found.tsx`, `error.tsx` e `api/og` non importano il DB. L'unico componente che importa una query (`CantieriSimiliVicini`) è usato solo nella scheda cantiere (ISR, mai al build).
5. Guardia automatica in `src/app/__tests__/isr-rotte.test.ts`. Ogni `page.tsx`/`route.ts`/`sitemap.ts` che importa `@/lib/supabase` deve essere:
   - se dinamica: con `generateStaticParams() { return []; }` e `revalidate = 3600`;
   - se statica: `force-dynamic` e senza `revalidate`.
   Oggi le rotte sono 16. Limite dichiarato: la guardia vede solo gli import diretti nel file della rotta, non quelli che passano da un componente.

Da confermare al primo build con il DB in salute: nel log di Next le rotte DB devono comparire come `ƒ` (dinamiche) o `●` senza percorsi elencati, e nessuna query deve arrivare durante «Generating static pages». Nel log Supabase, durante la finestra del build: 0 richieste da Railway.

### 3. `/esplora` (`1d30d38`)

`getCantieriSchedaOVuoto` (in `cantieri-scheda.ts`) avvolge `getCantieriScheda` in try/catch e restituisce `{ data: [], total: 0 }`. `/esplora` la usa e torna a «nessun risultato» come prima (anche con un `q` che rompe il filtro `.or`, esempio della review: `via roma, 5`). Le pagine ISR continuano a usare `getCantieriScheda`, che lancia. Fuori perimetro: mettere fra virgolette `q` nel filtro `.or`.

### 4. Contatori secondari (`70312d6`)

- `countFirmsByComune`:
  - dentro `unstable_cache` (`firms-per-comune`) lancia, quindi il fallimento non viene memorizzato (il test chiama direttamente la funzione registrata e verifica che lanci);
  - fuori restituisce 0, come prima del ramo;
  - `comune` null restituisce 0 (rilievo 10);
  - niente più `trim()`: stessa semantica di prima, cambia solo il minuscolo della chiave, che per `ilike` è indifferente.
- `getAggregatiAnonimiByComune` (box secondario della pagina comune): torna vuoto sull'errore come prima.
- Non sono contatori secondari e restano a lanciare:
  - `getEnrichedCount`: decide `index/noindex` nei metadati; uno 0 per errore renderebbe la pagina noindex per un'ora;
  - totali e liste principali delle pagine.

### 5. Cache ISR su disco: `> DECISIONE RICHIESTA:`

**Cosa ho verificato nel sorgente di Next 14.1**
- `FileSystemCache.set` (`server/lib/incremental-cache/file-system-cache.js:229-265`) scrive su disco ogni voce `PAGE` (html, `.rsc`, `.meta`) quando `flushToDisk` è attivo (default `isrFlushToDisk: true`). Lo fa anche per la data cache (`FETCH`, cioè fetch e `unstable_cache`). Non esiste un'esclusione per singola risposta.
- I 404 delle nostre rotte non sono distinguibili per stato. `notFound()` dentro la pagina viene intercettato dal Suspense di `loading.tsx` (root e `cantiere/[slug]`), e lo stato 404 viene impostato solo se l'errore esce dalla shell (`app-render.js:649`). Infatti in produzione `/cantiere/x-test-inesistente` risponde 200. Un filtro «non salvare i 404» basato su `status` non funzionerebbe.
- Stima di dimensione: circa 100 KB per URL (56 KB di solo HTML misurati dalla review). 10.000 URL sono circa 1 GB. Una scansione completa delle ~205.000 schede sono circa 20 GB. Prima del ramo le rotte dinamiche scrivevano solo le voci della data cache (pochi KB per query): anche quelle senza limite, ma più piccole.

**Opzioni**

| Opzione | Codice | Effetto | Rischi |
|---|---|---|---|
| A. `experimental.isrFlushToDisk: false` | 1 riga in `next.config.js` | niente più scritture su disco; tutto in memoria, LRU `cacheMaxMemorySize` (50 MB di default) | anche la data cache e `unstable_cache` finiscono nella stessa LRU in memoria: un crawler che genera pagine nuove sfratta gli aggregati, che vengono ricalcolati più spesso (più DB, cioè il contrario dell'obiettivo); la cache si perde a ogni riavvio; 50 MB sono circa 500 pagine |
| B. `cacheHandler` che estende `FileSystemCache`: `PAGE` solo in memoria (LRU), `FETCH` su disco | ~15 righe, un file in più | disco limitato alla data cache, come prima del ramo; pagine e 404 in una LRU di dimensione fissa | usa un modulo interno di Next (`next/dist/server/lib/incremental-cache/file-system-cache`). La versione è bloccata a `14.1.0`, ma va riverificato a ogni aggiornamento. Lo standalone include il file (`collect-build-traces.js:180`), però serve un build di prova per verificarlo, e oggi il build è vietato |
| C. Controllo leggero dello slug in middleware (formato) prima dell'ISR | ~20 righe | gli URL di formato sbagliato non arrivano all'ISR | il formato degli slug non è verificabile senza leggere il DB (vietato ora); non ferma gli slug inventati ma di formato plausibile |
| D. Revalidate breve per i 404 | poche righe | nessuno sul disco: il file resta, viene solo riscritto più spesso | non risolve |

Raccomandazione, scegliendo l'opzione che cambia meno per l'utente:
1. Subito dopo il deploy, nessun codice: verificare il limite di disco effimero del servizio Railway e tenere d'occhio la crescita di `.next/server/app` (o lo spazio libero del container) nelle prime 24-48 ore. Il blocco dei crawler su Cloudflare e la Cache Rule riducono già il numero di URL nuovi che arrivano all'origine.
2. Se la crescita è un problema: **opzione B**, da collaudare con un build quando il build sarà di nuovo consentito.
3. Non l'opzione A, che sposterebbe il rischio dal disco al DB condiviso.

Non ho scritto codice per questo punto: B non è verificabile senza build, A va contro l'obiettivo principale. Serve la scelta dell'orchestratore.

### 6. Minori

| Rilievo | Esito |
|---|---|
| 6. Rivalidazioni in background senza timeout | annotato nel commento di `client.ts` (`8000d4d`) |
| 7. Degradi silenziosi | `getInterventoAggregato` lancia se la paginazione per provincia fallisce (`ecc0ce3`, test mirato che fa fallire solo la paginazione); `getAllProvince` lancia dentro la cache e degrada fuori (`2bac0a5`). Restano invariati: `getCantieri` dei «cantieri simili» (riquadro secondario, vuoto = riquadro nascosto); `getIndexableCantieriSlugs`, che non è più usata dalla sitemap (codice morto) |
| 8. `getRegioneStats` due volte a cache fredda | avvolta in `React.cache` (`ecc0ce3`) |
| 9. Test | il test del timeout ora osserva il comportamento reale (server HTTP finto, conteggio delle richieste); la guardia sul build copre tutte le rotte che importano il DB |
| 10. `trim()` e null in `countFirmsByComune` | corretti (`70312d6`) |

### Concern rimasti

- Le pagine `force-dynamic` (home, statistiche, regioni, bandi, PA, sitemap) non sono più in cache CDN. Il costo è il render, non il DB. Se servisse anche la cache CDN, l'unica strada in 14.1 è il prerender al build, che è proprio quello che va evitato.
- `rest.retry = false` usa una proprietà interna di supabase-js 2.106: è coperto dal test con server finto.
- Ultimo build lanciato dall'orchestratore alle 18:42: fallito perché il codice lanciava sugli errori durante il prerender. Con questo ramo il prerender delle rotte DB non c'è più, quindi un DB lento non fa più fallire il build. Resta da confermare con un build reale.
