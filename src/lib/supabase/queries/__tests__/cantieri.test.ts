import { describe, it, expect, vi, beforeEach } from 'vitest';

// `cache` di React e `unstable_cache` di Next esistono solo nel runtime server:
// in vitest diventano passthrough, cosi' si verifica la logica delle query.
vi.mock('react', async (orig) => ({
  ...(await orig<typeof import('react')>()),
  cache: <T,>(fn: T) => fn,
}));
vi.mock('next/cache', () => ({
  unstable_cache: (fn: any) => fn,
}));

// Client Supabase finto: registra ogni query lanciata (tabella + filtri) e
// risponde con `risposta`, cosi' i test vedono quante query partono e con cosa.
type Chiamata = { from: string; filtri: [string, ...any[]][] };
const chiamate: Chiamata[] = [];
let risposta: { data?: any; count?: number | null; error?: any } = { data: [], count: 0, error: null };

function builder(from: string) {
  const c: Chiamata = { from, filtri: [] };
  chiamate.push(c);
  const b: any = new Proxy(
    {},
    {
      get(_t, prop: string) {
        if (prop === 'then') return (res: any, rej: any) => Promise.resolve({ ...risposta }).then(res, rej);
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

import { getTipoTitoloDistribution, getCantieri, isTipoTitoloDb } from '../cantieri';

beforeEach(() => {
  chiamate.length = 0;
  risposta = { data: [], count: 0, error: null };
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
