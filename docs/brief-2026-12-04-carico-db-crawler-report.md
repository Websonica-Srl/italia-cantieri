# Report: carico DB da crawler su italia-cantieri (04/12/2026)

Brief: `docs/brief-2026-12-04-carico-db-crawler.md` (commit de77179, presente nella base).
Worktree: `/Users/albertoriolfo/progetti/italia-cantieri-wt-cache`, ramo `fix/cache-carico-db` da `main` (de77179, nessun merge necessario).
Nessun push, nessuna migration, nessun build completo, nessuna spesa. Sul DB solo letture leggere (enum, `stats_cache`, `cron.job_run_details`, due righe di prova).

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
| `[regione]` | RPC `get_stats_cache('cantieri_regioni')`, `getRegioneStats` (1 count exact + `fetchAllPages` fino a 30 pagine + 18 count exact categorie, in metadata e pagina), `getEnrichedCount`, RPC province, `getCantieriScheda` limit 12 | ~52 ogni 60 s per regione visitata | 2 l'ora per regione, *+~50 l'ora per regione (regione-stats)* |
| `[regione]/[provincia]` | 2 RPC stats cache, `getCantieriScheda` limit 1 + `getEnrichedCount` (metadata), `getCantieriByComune` (`fetchAllPages`, 1 pagina ogni 1.000 cantieri: TO = 18), `getCantieriScheda` limit 12 | ~4 + N pagine a ogni visita (TO ~22) | 3 l'ora per provincia, *+N l'ora per provincia (comuni-per-provincia)* |
| `cantieri/[intervento]` | `getInterventoAggregato` (lista + paginazione province) | già ISR 3600 | invariato |
| `bando/[slug]` | `getBandoBySlug` (metadata + pagina, ora con `React.cache`) | 1-2 a ogni visita | 1 l'ora per bando |
| `/` (home) | RPC `get_cantieri_home_stats`, RPC regioni | 2 ogni 60 s | 2 l'ora |
| `/statistiche` | home stats, regioni, `getTipoTitoloDistribution` (1 + 7 count exact, uno fallito per SANATORIA), `getTopCategorie(15)` (18 count exact) | ~28 ogni 3-30 s mentre era in errore | 2 l'ora, *+26 l'ora in cache condivisa* |
| `/regioni`, `/per-pubbliche-amministrazioni` | RPC stats cache | 1 ogni 60 s | 1 l'ora |
| `/bandi` | `getBandi` (count planned) | 1 ogni 60 s | 1 l'ora |
| `/esplora` | `getCantieriScheda(filtri, 'index')` | 1 a ogni visita (usa `searchParams`: resta dinamica) | invariato |
| `sitemap.ts` | RPC regioni, `getAllProvince` | 2 ogni 60 s | 2 l'ora |
| `llms.txt` | nessuna query (solo pillar statici) | 0 | 0 |
| `/api/cantieri`, `/api/comuni/autocomplete` | `getCantieri`, `searchComuni` (`force-dynamic`) | a ogni chiamata | invariato, tranne `tipo_titolo` non valido che ora non tocca il DB |

## Cosa ho fatto, blocco per blocco

**SANATORIA** (`143ea4b`). L'errore `invalid input value for enum cantiere_titolo_enum: "SANATORIA"` veniva da `getTipoTitoloDistribution`, che iterava `TIPO_TITOLO_LABELS` di `@websonica/cantieri-core` (contiene `SANATORIA`, l'enum DB no). Ho aggiunto `TIPI_TITOLO_DB` (i 9 valori dell'enum letti dal DB il 04/12) e `isTipoTitoloDb()`. La distribuzione interroga solo i tipi validi: il conteggio di SANATORIA era già 0 per errore, quindi i numeri mostrati non cambiano. Anche `getCantieri` (`/api/cantieri?tipo_titolo=...`) con un valore fuori enum risponde `{data: [], total: 0}` come prima, ma senza lanciare la query.

**Cache aggregati** (`34be46a`). Stesso schema di `fetchComuniAttivi`: `unstable_cache` con `revalidate: 3600` e tag `cantieri-aggregati` (aggiunto anche a `comuni-attivi`), funzione interna che **lancia** sugli errori. In cache: `getTipoTitoloDistribution`, `getTopCategorie` (una voce per regione o nazionale, il `limit` si applica dopo), `getRegioneStats`, `getCantieriByComune` (per provincia), `countFirmsByComune` (per comune in minuscolo: `ilike` non distingue le maiuscole). `fetchAllPages` ora lancia invece di fermarsi in silenzio, così un conteggio parziale non resta in cache per un'ora.

**ISR e header** (`4aa2d5b`). `generateStaticParams() { return [] }` su `cantiere/[slug]`, `comune/[slug]`, `bando/[slug]`, `[regione]/[provincia]`: nessuna pagina generata al build, ciascuna generata alla prima visita e poi servita dalla cache per un'ora (`s-maxage=3600`). Fetch Supabase a `revalidate: 3600` invece di 60, così il revalidate delle pagine resta quello dichiarato. Con l'ISR un errore transitorio non deve diventare una pagina in cache per un'ora: `getCantiereSchedaBySlug` e `getBandoBySlug` restituiscono `null` solo se la riga non esiste e lanciano sugli errori (prima un timeout produceva un 404), `getCantieriScheda` e `getAggregatiAnonimiByComune` lanciano invece di restituire liste vuote, `resolveComune` lancia se la lista comuni è vuota (prima: «Comune non trovato»). Quando la rigenerazione lancia, Next serve l'ultima pagina buona.

**Timeout** (`4387638`). `cachedFetch` ora passa `signal: init.signal ?? AbortSignal.timeout(8000)` (`TIMEOUT_QUERY_MS`). Una chiamata che sotto carico durerebbe 15-60 s si chiude a 8 s, la query di pagina lancia e ISR serve la pagina vecchia (alla prima generazione: pagina d'errore, non memorizzata). Effetto collaterale gestito: React non deduplica le fetch con `signal`, quindi le letture per slug ripetute fra `generateMetadata` e pagina passano da `React.cache`. Il timeout chiude la connessione HTTP verso PostgREST. Non è garantito che annulli la query già partita su Postgres: lì decide lo `statement_timeout` del ruolo `anon`.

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
