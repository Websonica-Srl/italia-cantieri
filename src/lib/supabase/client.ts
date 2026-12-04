import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

// Data cache di Next a 1h sulle fetch Supabase, allineata al revalidate delle
// pagine: i dati non vengono congelati da force-cache/.next/cache tra i build.
// NB: in Next 14 il revalidate di una fetch abbassa quello dell'intera pagina
// ISR; col vecchio valore 60 tutte le pagine da 3600 si rigeneravano ogni minuto.
const cachedFetch: typeof fetch = (input, init) =>
  fetch(input as any, { ...(init as any), next: { revalidate: 3600 } });

let cached: ReturnType<typeof createClient> | null = null;

// Server-side client (satellite, solo anon key, NO auth). Singleton.
export function createServerClient() {
  if (!cached) {
    cached = createClient(supabaseUrl, supabaseAnonKey, {
      auth: { persistSession: false },
      global: { fetch: cachedFetch },
    });
  }
  return cached;
}

// Alias di compatibilita': i satelliti usano lo stesso client anon.
export function createSatelliteClient() {
  return createServerClient();
}
