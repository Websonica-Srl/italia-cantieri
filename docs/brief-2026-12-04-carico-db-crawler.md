# Brief: italia-cantieri non deve più saturare il database condiviso (04/12/2026)

> **VIETATO**: `git push`, `reset --hard`, `clean`, `checkout -- <file>`, `restore`, `stash` (lo stash è condiviso), `rm -rf`. Niente migration applicate (se serve scrivi solo il file SQL e segnalalo), niente build completo, niente spese, niente servizi a pagamento. Il DB Supabase `obcxbjxyznbzvgxwptvi` è PRODUZIONE ed è CONDIVISO con Italia Progettisti (login degli operatori del call center): solo letture con `execute_sql`, query leggere, mai scansioni pesanti ripetute.

## Perché
Il 04/12/2026 i crawler (GPTBot, meta-webindexer, meta-externalagent, circa 30-60 pagine al minuto da centinaia di IP) hanno visitato www.italiacantieri.it. Ogni pagina nuova (cache ISR mancata) lancia più query PostgREST su `cantieri_pubblici_attivi`, con conteggi `count: 'exact'` ripetuti. Sotto carico la media è salita a 15-17 secondi per chiamata (9.324 chiamate in 2 ore), il DB si è saturato e gli operatori di Italia Progettisti non riuscivano più a fare il login (timeout 5 s). Ora i crawler sono bloccati su Cloudflare, ma il sito deve reggere da solo un crawler qualsiasi.

## Obiettivo
Una pagina con cache mancata deve costare al DB **il minimo indispensabile**: i dati della pagina stessa. Tutto ciò che è uguale per tante pagine (conteggi per regione, provincia, categoria, intervento, statistiche, totali, liste di comuni o province) si calcola **una volta l'ora per tutto il sito** e si riusa.

## Cosa fare
1. **Mappa** (nel report): per ogni rotta pubblica (`src/app/**/page.tsx`, `sitemap.ts`, `llms.txt`), quali funzioni di `src/lib/supabase/queries/{cantieri,cantieri-scheda,bandi}.ts` chiama e quante query lancia a cache mancata. Parti da `cantiere/[slug]`, `comune/[slug]`, `[regione]`, `[regione]/[provincia]`, `cantieri/[intervento]`, `bando/[slug]`: sono le più visitate dai crawler.
2. **Conteggi e aggregati in `unstable_cache`** (già usato in `cantieri.ts:441`, `fetchComuniAttivi`: segui lo stesso schema, che LANCIA in caso di errore così il fallimento non viene memorizzato). Righe di partenza: `cantieri.ts:276-350` e `:523-550` (`count: 'exact', head: true`). Chiave di cache stabile e `revalidate: 3600`, con tag. Dove un conteggio dipende da un parametro (regione, categoria), valuta se conviene **una sola query aggregata per tutto il sito** (per esempio tutti i conteggi per regione in un colpo, oppure la RPC `get_stats_cache` già esistente) invece di N query filtrate.
3. **`count: 'exact'` → `'estimated'` o `'planned'`** dove il numero esatto non serve (testi tipo «oltre 1.200 cantieri»). Dove serve esatto, resta esatto ma dentro la cache.
4. **Header di cache per Cloudflare**: le pagine pubbliche oggi escono `cf-cache-status: DYNAMIC`. Verifica che header manda Next (ISR dovrebbe dare `s-maxage`) e, se serve, imposta in `next.config.js` `headers()` per le rotte pubbliche `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`. NON per `/api`, anteprime, rotte con cookie o area riservata. Scrivi nel report se serve anche una Cache Rule su Cloudflare (la attiva l'orchestratore, non tu).
5. **Errore SANATORIA**: nei log Postgres compare `invalid input value for enum cantiere_titolo_enum: "SANATORIA"`. Trova da dove arriva (parametro URL, filtro, mappa dei tipi di titolo) e fai in modo che un valore non valido non arrivi al DB (validazione contro i valori ammessi dell'enum; un valore sconosciuto dà 404 o viene ignorato, mai una query che fallisce).
6. **Timeout di sicurezza**: se una query di pagina supera qualche secondo, meglio servire la pagina dalla cache vecchia o un 503 breve che tenere aperta una connessione per 15-60 s. Valuta un `AbortSignal.timeout` sulle fetch del client Supabase server-side, coerente con come è creato il client nel repo.

## Cosa NON toccare
Testi, layout, URL, metadati SEO, sitemap (contenuto), dati mostrati. Le pagine devono restare identiche per l'utente; cambiano solo frequenza e costo delle query. Niente dipendenze nuove.

## Come lavorare
- Repository `/Users/albertoriolfo/progetti/italia-cantieri`, ramo `main` = produzione (deploy Railway al push). Lavora in un worktree: `git -C /Users/albertoriolfo/progetti/italia-cantieri worktree add /Users/albertoriolfo/progetti/italia-cantieri-wt-cache -b fix/cache-carico-db main`. La base deve contenere il commit di questo brief.
- TDD dove ha senso (vitest, `__tests__` vicini; per esempio la validazione del titolo e la chiave di cache). `npx vitest run <percorsi>` e `npx tsc --noEmit -p .` filtrato sui file toccati.
- Un commit per blocco (cache conteggi, count stimati, header, SANATORIA, timeout), a path espliciti, mai `-A`.
- Report su `docs/brief-2026-12-04-carico-db-crawler-report.md` nel worktree: commit, file, tabella prima/dopo delle query per pagina a cache mancata, cosa resta da fare a mano (Cache Rule Cloudflare, eventuali indici o RPC), sezione «Errori trovati» (anche preesistenti). In chat solo esito, sha, path.
- Se trovi una scelta non coperta: `> DECISIONE RICHIESTA:` nel report e scegli l'opzione che cambia meno per l'utente.
