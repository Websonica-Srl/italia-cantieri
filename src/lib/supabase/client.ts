import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

// Data cache di Next a 1h sulle fetch Supabase, allineata al revalidate delle
// pagine: i dati non vengono congelati da force-cache/.next/cache tra i build.
// NB: in Next 14 il revalidate di una fetch abbassa quello dell'intera pagina
// ISR; col vecchio valore 60 tutte le pagine da 3600 si rigeneravano ogni minuto.
export const cachedFetch: typeof fetch = (input, init) =>
  fetch(input as any, { ...(init as any), next: { revalidate: 3600 } });

// Timeout delle query PostgREST: sotto carico le chiamate arrivavano a 15-60 s e
// tenevano occupate connessioni e render. Meglio fallire presto: le query di
// pagina lanciano e ISR serve l'ultima pagina buona (o un errore breve).
// NB: copre le fetch fatte durante il render. Le rivalidazioni in background
// della data cache di Next (voce scaduta, fuori dalla rigenerazione ISR) rifanno
// la fetch senza signal: per quelle vale solo lo statement_timeout del DB.
export const TIMEOUT_QUERY_MS = 8000;

/**
 * Client anon server-side.
 * - `db.timeout`: postgrest-js interrompe la fetch con AbortController.abort()
 *   senza argomento, cioe' un AbortError, che NON ritenta. (AbortSignal.timeout()
 *   da' un TimeoutError, che postgrest-js ritenta 3 volte con attese 1+2+4 s:
 *   4 query sul DB e ~39 s di render invece di 1 e 8 s.)
 * - retry spenti: anche le risposte 503/520 verrebbero ritentate 3 volte, cioe'
 *   proprio quando il DB e' saturo. supabase-js non espone l'opzione `retry` del
 *   PostgrestClient: la si imposta sull'istanza (`rest.retry`, letta da ogni
 *   from()/rpc()); il test con server finto verifica che parta 1 sola richiesta.
 */
export function creaClientServer(url: string, key: string, timeoutMs = TIMEOUT_QUERY_MS) {
  const client = createClient(url, key, {
    auth: { persistSession: false },
    global: { fetch: cachedFetch },
    db: { timeout: timeoutMs },
  });
  (client as any).rest.retry = false;
  return client;
}

let cached: ReturnType<typeof creaClientServer> | null = null;

// Server-side client (satellite, solo anon key, NO auth). Singleton.
// NB: le fetch con signal (timeout) non sono deduplicate da React nel render: le
// letture ripetute fra generateMetadata e pagina passano da React.cache nelle query.
export function createServerClient() {
  if (!cached) cached = creaClientServer(supabaseUrl, supabaseAnonKey);
  return cached;
}

// Alias di compatibilita': i satelliti usano lo stesso client anon.
export function createSatelliteClient() {
  return createServerClient();
}
