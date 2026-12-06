import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { WORKER_FAMILIES } from '../src/webview/family.ts';

// .vscodeignore is an allowlist ("**" then "!file"): a bundle missing from it is silently left out of the .vsix.
describe('packaging', () => {
  const shipped = readFileSync(new URL('../.vscodeignore', import.meta.url), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.startsWith('!'))
    .map((l) => l.slice(1).trim());

  it('esbuild.mjs builds a worker for every family', () => {
    const m = /const FAMILIES = \[([^\]]*)\]/.exec(readFileSync(new URL('../esbuild.mjs', import.meta.url), 'utf8'));
    expect(m?.[1]?.match(/'[a-z]+'/g)?.map((s) => s.slice(1, -1))).toEqual([...WORKER_FAMILIES]);
  });

  it('ships the loader script of every worker family (pdf travels inside pdf.js)', () => {
    for (const f of WORKER_FAMILIES.filter((f) => f !== 'pdf')) expect(shipped).toContain(`dist/worker-${f}.js`);
  });

  it('ships the page bundles', () => {
    for (const f of ['dist/host.js', 'dist/webview.js', 'dist/webview.css', 'dist/pdf.js']) expect(shipped).toContain(f);
  });
});
