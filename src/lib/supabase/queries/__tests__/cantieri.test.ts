import { describe, it, expect, vi, beforeEach } from 'vitest';

// `cache` di React e `unstable_cache` di Next esistono solo nel runtime server:
// in vitest diventano passthrough, cosi' si verifica la logica delle query.
vi.mock('react', async (orig) => ({
  ...(await orig<typeof import('react')>()),
  cache: <T,>(fn: T) => fn,
}));
const registrazioni = vi.hoisted(() => [] as { keyParts: string[]; opts: any; fn: any }[]);
vi.mock('next/cache', () => ({
  unstable_cache: (fn: any, keyParts: string[], opts: any) => {
    registrazioni.push({ keyParts, opts, fn });
    return fn;
  },
}));

// Client Supabase finto: registra ogni query lanciata (tabella + filtri) e
// risponde con `risposta`, cosi' i test vedono quante query partono e con cosa.
type Chiamata = { from: string; filtri: [string, ...any[]][] };
const chiamate: Chiamata[] = [];
let risposta: { data?: any; count?: number | null; error?: any } = { data: [], count: 0, error: null };
// Risposta per singola query (opzionale): per far fallire solo alcune chiamate.
let rispostaPer: ((c: Chiamata) => typeof risposta | undefined) | null = null;

function builder(from: string) {
  const c: Chiamata = { from, filtri: [] };
  chiamate.push(c);
  const b: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') return (res: any, rej: any) => Promise.resolve({ ...(rispostaPer?.(c) ?? risposta) }).then(res, rej);
        return (...args: any[]) => {
          c.filtri.push([prop, ...args]);
          return b;
        };
      },
    },
  );
  return b;
}

vi.mock('../../client', () => ({
  createServerClient: () => ({
    from: (t: string) => builder(t),
    rpc: (fn: string, args?: any) => builder(`rpc:${fn}:${JSON.stringify(args ?? {})}`),
  }),
}));

import {
  getTipoTitoloDistribution,
  getCantieri,
  isTipoTitoloDb,
  getTopCategorie,
  getCantieriByComune,
  getRegioneStats,
  countFirmsByComune,
} from '../cantieri';

beforeEach(() => {
  chiamate.length = 0;
  risposta = { data: [], count: 0, error: null };
  rispostaPer = null;
});

describe('tipo titolo: solo valori ammessi dall enum cantiere_titolo_enum', () => {
  it('riconosce i valori dell enum e scarta quelli fuori lista', () => {
    expect(isTipoTitoloDb('PDC')).toBe(true);
    expect(isTipoTitoloDb('OPERA_PUBBLICA')).toBe(true);
    expect(isTipoTitoloDb('SANATORIA')).toBe(false);
    expect(isTipoTitoloDb('pdc')).toBe(false);
    expect(isTipoTitoloDb('')).toBe(false);
  });

  it('la distribuzione non manda mai SANATORIA al DB', async () => {
    risposta = { data: null, count: 10, error: null };
    await getTipoTitoloDistribution();
    const valori = chiamate.flatMap((c) => c.filtri.filter((f) => f[0] === 'eq' && f[1] === 'tipo_titolo').map((f) => f[2]));
    expect(valori.length).toBeGreaterThan(0);
    expect(valori).not.toContain('SANATORIA');
    expect(valori.every(isTipoTitoloDb)).toBe(true);
  });

  it('getCantieri con un tipo sconosciuto risponde vuoto senza interrogare il DB', async () => {
    const r = await getCantieri({ tipo_titolo: 'SANATORIA' });
    expect(r).toEqual({ data: [], total: 0 });
    expect(chiamate).toHaveLength(0);
  });

  it('getCantieri con un tipo valido filtra come prima', async () => {
    await getCantieri({ tipo_titolo: 'SCIA' });
    expect(chiamate).toHaveLength(1);
    expect(chiamate[0].filtri).toContainEqual(['eq', 'tipo_titolo', 'SCIA']);
  });
});

describe('aggregati condivisi: calcolati una volta l ora per tutto il sito', () => {
  it('ogni aggregato ha una chiave propria, revalidate 3600 e il tag comune', () => {
    const chiavi = registrazioni.map((r) => r.keyParts.join('/'));
    for (const k of ['tipo-titolo-distribuzione', 'top-categorie', 'regione-stats', 'comuni-per-provincia', 'firms-per-comune']) {
      expect(chiavi).toContain(k);
    }
    expect(new Set(chiavi).size).toBe(chiavi.length);
    for (const r of registrazioni) {
      expect(r.opts.revalidate).toBe(3600);
      expect(r.opts.tags).toContain('cantieri-aggregati');
    }
  });

  it('un errore DB lancia invece di restituire numeri vuoti (la cache non memorizza il fallimento)', async () => {
    risposta = { data: null, count: null, error: { message: 'timeout' } };
    await expect(getTipoTitoloDistribution()).rejects.toThrow();
    await expect(getTopCategorie(8, 'Veneto')).rejects.toThrow();
    await expect(getCantieriByComune('TO')).rejects.toThrow();
  });

  it('distribuzioni: un conteggio in errore si salta e il parziale si restituisce (resta in cache)', async () => {
    rispostaPer = (c) => (c.filtri.some(([f, ...a]) => f === 'eq' && a[0] === 'tipo_titolo' && a[1] === 'SCIA')
      ? { data: null, count: null, error: { message: 'statement timeout' } }
      : { data: null, count: 5, error: null });
    const tipi = await getTipoTitoloDistribution();
    expect(tipi.find((t) => t.tipo === 'SCIA')).toBeUndefined();
    expect(tipi.length).toBeGreaterThan(0);
    expect(tipi.find((t) => t.tipo === 'N/D')).toBeUndefined();
    rispostaPer = null;
  });

  it('stats regione: totale, province e comuni dalle tabelle precalcolate; top categorie in errore = box vuoto', async () => {
    rispostaPer = (c) => {
      if (c.from === 'rpc:get_stats_cache:{"p_key":"cantieri_regioni"}') return { data: [{ regione: 'Veneto', n: 28555 }, { regione: 'Lazio', n: 1287 }], error: null };
      if (c.from === 'rpc:get_stats_cache:{"p_key":"cantieri_province"}') return { data: [{ regione: 'Veneto', provincia: 'PD', n: 9 }, { regione: 'Veneto', provincia: 'VR', n: 4 }, { regione: 'Lazio', provincia: 'RM', n: 3 }], error: null };
      if (c.from.startsWith('rpc:get_comuni_attivi')) return { data: [{ comune: 'Padova', provincia: 'PD', regione: 'Veneto', n: 9 }, { comune: 'Roma', provincia: 'RM', regione: 'Lazio', n: 3 }], error: null };
      return { data: null, count: null, error: { message: 'statement timeout' } };
    };
    await expect(getRegioneStats('Veneto')).resolves.toMatchObject({ totale: 28555, province: 2, comuni: 1, top_categorie: [] });
    rispostaPer = null;
  });

  it('contatore imprese (secondario): 0 sulla pagina, ma la funzione in cache lancia', async () => {
    risposta = { data: null, count: null, error: { message: 'timeout' } };
    await expect(countFirmsByComune('Torino')).resolves.toBe(0);
    const inCache = registrazioni.find((r) => r.keyParts.join('/') === 'firms-per-comune')!.fn;
    await expect(inCache('torino')).rejects.toThrow();
  });

  it('contatore imprese: comune null non rompe la pagina', async () => {
    await expect(countFirmsByComune(null as any)).resolves.toBe(0);
  });

  it('top categorie: il limite si applica dopo la cache (una sola voce per regione)', async () => {
    risposta = { data: null, count: 5, error: null };
    const tre = await getTopCategorie(3, 'Veneto');
    expect(tre).toHaveLength(3);
  });
});

import { getCantiereSchedaBySlug, getCantieriScheda, getCantieriSchedaOVuoto, getInterventoAggregato } from '../cantieri-scheda';
import { getBandoBySlug } from '../bandi';
import { getAggregatiAnonimiByComune } from '../cantieri';

describe('dati di pagina con ISR: un errore non deve finire in cache come pagina vuota o 404', () => {
  it('scheda cantiere: null solo se non esiste, errore DB = eccezione', async () => {
    risposta = { data: null, error: null };
    await expect(getCantiereSchedaBySlug('x')).resolves.toBeNull();
    risposta = { data: null, error: { message: 'timeout' } };
    await expect(getCantiereSchedaBySlug('x')).rejects.toThrow();
  });

  it('bando: null solo se non esiste, errore DB = eccezione', async () => {
    risposta = { data: null, error: null };
    await expect(getBandoBySlug('x')).resolves.toBeNull();
    risposta = { data: null, error: { message: 'timeout' } };
    await expect(getBandoBySlug('x')).rejects.toThrow();
  });

  it('liste e aggregati di pagina lanciano sugli errori DB', async () => {
    risposta = { data: null, count: null, error: { message: 'timeout' } };
    await expect(getCantieriScheda({ regione: 'Veneto', limit: 12 }, 'list')).rejects.toThrow();
  });

  it('aggregati anonimi del comune (box secondario): vuoti sull errore, come prima', async () => {
    risposta = { data: null, count: null, error: { message: 'timeout' } };
    await expect(getAggregatiAnonimiByComune('Bologna')).resolves.toEqual({ categorie: [], totale_aggregato: 0 });
  });
});

describe('/esplora (dinamica, input libero): un errore DB mostra nessun risultato', () => {
  it('getCantieriSchedaOVuoto degrada a lista vuota invece di lanciare', async () => {
    risposta = { data: null, count: null, error: { message: 'failed to parse logic tree' } };
    await expect(getCantieriSchedaOVuoto({ q: 'via roma, 5' }, 'index')).resolves.toEqual({ data: [], total: 0 });
  });
  it('senza errori restituisce i dati come getCantieriScheda', async () => {
    risposta = { data: [{ slug: 'a' }], count: 1, error: null };
    await expect(getCantieriSchedaOVuoto({}, 'index')).resolves.toEqual({ data: [{ slug: 'a' }], total: 1 });
  });
});

describe('pillar intervento (ISR): niente breakdown parziale in cache', () => {
  it('un errore nella paginazione per provincia lancia invece di fermarsi', async () => {
    // Solo la paginazione `select('provincia')` fallisce, la lista dei recenti no.
    rispostaPer = (c) =>
      c.filtri.some((f) => f[0] === 'select' && f[1] === 'provincia')
        ? { data: null, count: null, error: { message: 'timeout' } }
        : { data: [], count: 0, error: null };
    await expect(getInterventoAggregato('nuova_costruzione' as any)).rejects.toThrow();
  });
});
