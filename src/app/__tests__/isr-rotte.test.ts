import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

// Next 14.1: una rotta dinamica e' ISR solo se OGNI segmento dinamico esporta
// generateStaticParams. Senza, la pagina esce `private, no-store` e ogni visita
// (anche di un crawler) la ri-renderizza interrogando il DB: e' cio' che ha
// saturato il database il 04/12/2026. `return []` = nessuna pagina al build,
// ciascuna generata alla prima visita e poi tenuta in cache per `revalidate`.
const ROTTE_ISR = [
  'cantiere/[slug]/page.tsx',
  'comune/[slug]/page.tsx',
  'bando/[slug]/page.tsx',
  '[regione]/[provincia]/page.tsx',
  '[regione]/page.tsx',
  'cantieri/[intervento]/page.tsx',
];

describe('rotte dinamiche pubbliche in ISR', () => {
  for (const rotta of ROTTE_ISR) {
    it(`${rotta} esporta generateStaticParams e revalidate 3600`, () => {
      const src = readFileSync(path.resolve(__dirname, '..', rotta), 'utf8');
      expect(src).toMatch(/export (async )?function generateStaticParams\(/);
      expect(src).toMatch(/export const revalidate = 3600;/);
    });
  }
});

describe('client Supabase server-side', () => {
  it('la data cache delle fetch non abbassa il revalidate delle pagine (min 3600)', () => {
    // Una fetch con revalidate 60 porta a 60 s il revalidate dell'intera pagina ISR.
    const src = readFileSync(path.resolve(__dirname, '../../lib/supabase/client.ts'), 'utf8');
    const m = src.match(/revalidate:\s*(\d+)/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(3600);
  });
});
