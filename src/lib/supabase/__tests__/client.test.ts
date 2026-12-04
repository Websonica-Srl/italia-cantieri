import { describe, it, expect, vi, afterEach } from 'vitest';
import { cachedFetch, TIMEOUT_QUERY_MS } from '../client';

afterEach(() => vi.unstubAllGlobals());

function catturaInit() {
  const f = vi.fn(async (_i: any, _init: any) => new Response('[]'));
  vi.stubGlobal('fetch', f);
  return f;
}

describe('fetch Supabase server-side', () => {
  it('aggiunge un timeout: una query lenta non tiene aperta la connessione per 15-60 s', async () => {
    const f = catturaInit();
    await cachedFetch('https://x.test/rest/v1/t', { method: 'GET' });
    const init = f.mock.calls[0][1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.next).toEqual({ revalidate: 3600 });
    expect(TIMEOUT_QUERY_MS).toBeGreaterThanOrEqual(3000);
    expect(TIMEOUT_QUERY_MS).toBeLessThanOrEqual(10000);
  });

  it('rispetta un signal gia passato dal chiamante (es. .abortSignal())', async () => {
    const f = catturaInit();
    const ctrl = new AbortController();
    await cachedFetch('https://x.test/rest/v1/t', { signal: ctrl.signal });
    expect(f.mock.calls[0][1].signal).toBe(ctrl.signal);
  });

  it('il signal di default e AbortSignal.timeout(TIMEOUT_QUERY_MS)', async () => {
    // I fake timer di vitest non pilotano il timer interno di AbortSignal.timeout:
    // si verifica che la piattaforma venga usata con il valore giusto.
    const f = catturaInit();
    const spia = vi.spyOn(AbortSignal, 'timeout');
    await cachedFetch('https://x.test/rest/v1/t');
    expect(spia).toHaveBeenCalledWith(TIMEOUT_QUERY_MS);
    expect(f.mock.calls[0][1].signal).toBe(spia.mock.results[0].value);
    spia.mockRestore();
  });
});
