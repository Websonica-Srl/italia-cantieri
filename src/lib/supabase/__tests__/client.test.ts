import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { creaClientServer, TIMEOUT_QUERY_MS } from '../client';

// Server PostgREST finto: /rest/v1/lento non risponde mai, /rest/v1/occupato
// risponde 503. Conta le richieste ricevute per path: sotto carico ogni
// retry automatico di postgrest-js e' una query in piu' sul DB condiviso.
const richieste: Record<string, number> = {};
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const p = (req.url || '').split('?')[0];
    richieste[p] = (richieste[p] || 0) + 1;
    if (p.endsWith('/occupato')) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"message":"occupato"}');
    }
    // /lento: nessuna risposta, la connessione resta appesa
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections?.();
  server.close();
});

describe('client Supabase server-side sotto carico', () => {
  it('timeout: una sola richiesta, nessun retry, errore entro il timeout', async () => {
    const supabase: any = creaClientServer(base, 'chiave-finta', 300);
    const t0 = Date.now();
    const { error } = await supabase.from('lento').select('id', { count: 'exact', head: true });
    const ms = Date.now() - t0;
    expect(error).toBeTruthy();
    expect(richieste['/rest/v1/lento']).toBe(1);
    expect(ms).toBeLessThan(900); // con i retry (1+2+4 s) sarebbero oltre 7 s
  });

  it('503 dal server: nessun retry automatico', async () => {
    const supabase: any = creaClientServer(base, 'chiave-finta', 300);
    const { error } = await supabase.from('occupato').select('id');
    expect(error).toBeTruthy();
    expect(richieste['/rest/v1/occupato']).toBe(1);
  });

  it('il timeout di produzione resta nell ordine di pochi secondi', () => {
    expect(TIMEOUT_QUERY_MS).toBeGreaterThanOrEqual(3000);
    expect(TIMEOUT_QUERY_MS).toBeLessThanOrEqual(10000);
  });
});
