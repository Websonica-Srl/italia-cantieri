import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import path from 'path';

// Il build (`next build`, anche a ogni deploy su Railway) NON deve interrogare
// il DB condiviso: il 04/12/2026 il prerender di 20 regioni, /statistiche e dei
// pillar ha mandato ~400 query in un minuto e intasato il DB fino al login di
// Italia Progettisti. In Next 14.1 una rotta viene prerenderizzata al build se:
// - e' statica (nessun segmento dinamico) e non e' `force-dynamic`;
// - e' dinamica e `generateStaticParams` restituisce dei parametri.
// Senza `generateStaticParams` una rotta dinamica non e' ISR ma dinamica
// (`private, no-store`, DB a ogni visita). Quindi, per ogni file che legge il DB:
// - rotta dinamica: `generateStaticParams` che restituisce `[]` (ISR alla prima visita);
// - rotta statica: `export const dynamic = 'force-dynamic'` con i dati da unstable_cache.
// Limite: guarda gli import diretti di `@/lib/supabase` nel file della rotta.
const APP = path.resolve(__dirname, '..');

function fileRotta(dir: string): string[] {
  const out: string[] = [];
  for (const nome of readdirSync(dir)) {
    const p = path.join(dir, nome);
    if (statSync(p).isDirectory()) {
      if (nome !== '__tests__') out.push(...fileRotta(p));
    } else if (/^(page\.tsx|route\.tsx?|sitemap\.ts)$/.test(nome)) out.push(p);
  }
  return out;
}

const rotteDb = fileRotta(APP).filter((f) => readFileSync(f, 'utf8').includes('@/lib/supabase'));

describe('il build non interroga il DB', () => {
  it('trova le rotte che leggono il DB', () => {
    expect(rotteDb.length).toBeGreaterThanOrEqual(14);
  });

  for (const f of rotteDb) {
    const rel = path.relative(APP, f);
    it(`${rel}: nessun prerender al build`, () => {
      const src = readFileSync(f, 'utf8');
      const dinamica = /\[[^\]]+\]/.test(rel);
      if (dinamica) {
        expect(src).toMatch(/export (async )?function generateStaticParams\(\)\s*\{\s*return \[\];\s*\}/);
        expect(src).toMatch(/export const revalidate = 3600;/);
      } else {
        expect(src).toMatch(/export const dynamic = 'force-dynamic';/);
        expect(src).not.toMatch(/export const revalidate =/);
      }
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
