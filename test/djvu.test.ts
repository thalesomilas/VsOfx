import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DjvuAdapter, MAX_PAGE_PX, checkDjvuHeader, clampDpi } from '../src/webview/adapters/djvuAdapter.ts';

const wasm = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'djvu-rs', 'scalar', 'djvu_rs_bg.wasm'));
const fixture = (name: string) => new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', name)));
const adapter = () => new DjvuAdapter(wasm);

/** A bundled-looking DJVM header: `AT&TFORM`, length, `DJVM`, `DIRM` chunk whose first byte is the flags. */
function djvm(flags: number): Uint8Array {
  const enc = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
  return Uint8Array.from([...enc('AT&TFORM'), 0, 0, 0, 20, ...enc('DJVM'), ...enc('DIRM'), 0, 0, 0, 3, flags, 0, 0, 0]);
}

describe('DjVu adapter', () => {
  it('loads a bundled two-page document with its text layer', async () => {
    const model = await adapter().load(fixture('book-text.djvu'));
    expect(model.type).toBe('pages');
    expect(model.pages).toHaveLength(2);
    expect(model.pages[0]).toMatchObject({ width: 400, height: 260, dpi: 100 });
    expect(model.pages[0]!.text).toContain('quick brown fox');
    expect(model.pages[1]!.text).toContain('Page two');
  });

  it('draws a page as RGBA with ink on white paper', async () => {
    const a = adapter();
    await a.load(fixture('book-text.djvu'));
    const page = await a.renderPage(0, 100);
    expect(page).toMatchObject({ width: 400, height: 260 });
    expect(page.rgba).toBeInstanceOf(Uint8ClampedArray);
    expect(page.rgba.length).toBe(400 * 260 * 4);
    const px = page.rgba;
    let dark = 0;
    let white = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i]! < 100) dark++;
      else if (px[i]! > 240) white++;
    }
    expect(dark).toBeGreaterThan(100);
    expect(white).toBeGreaterThan(dark);
    // another resolution gives another size
    const half = await a.renderPage(1, 50);
    expect(half.width).toBe(200);
    expect(half.rgba.length).toBe(half.width * half.height * 4);
  });

  it('draws a colour page (background layer)', async () => {
    const a = adapter();
    const model = await a.load(fixture('color.djvu'));
    expect(model.pages).toHaveLength(1);
    expect(model.pages[0]!.text).toBeUndefined();
    const { rgba, width, height } = await a.renderPage(0, model.pages[0]!.dpi);
    expect(rgba.length).toBe(width * height * 4);
    const colours = new Set<number>();
    for (let i = 0; i < rgba.length; i += 4 * 97) colours.add((rgba[i]! >> 4) * 256 + (rgba[i + 2]! >> 4));
    expect(colours.size).toBeGreaterThan(5);
  });

  it('limits the size of a drawn page', async () => {
    const a = adapter();
    await a.load(fixture('book-text.djvu'));
    const page = await a.renderPage(0, 100_000);
    expect(Math.max(page.width, page.height)).toBeLessThanOrEqual(MAX_PAGE_PX);
    expect(Math.max(page.width, page.height)).toBeGreaterThan(MAX_PAGE_PX - 100);
    expect(clampDpi(300, 2500, 3500, 300)).toBe(300);
    expect(clampDpi(600, 2500, 3500, 300)).toBeLessThan(600);
    expect(clampDpi(NaN, 100, 100, 150)).toBe(150);
  });

  it('is read-only and saves the original bytes', async () => {
    const a = adapter();
    const bytes = fixture('book-text.djvu');
    await a.load(bytes);
    expect(a.readonly).toBe(true);
    expect(() => a.applyEdit({ kind: 'cell', sheet: 0, row: 0, col: 0, value: 'x', old: '' })).toThrow(/read-only/);
    expect(Buffer.from(await a.save()).equals(Buffer.from(bytes))).toBe(true);
  });

  it('rejects other files with a friendly message', async () => {
    await expect(adapter().load(new Uint8Array(0))).rejects.toThrow('This file is not a valid DjVu document.');
    await expect(adapter().load(new TextEncoder().encode('%PDF-1.7 not djvu at all'))).rejects.toThrow('This file is not a valid DjVu document.');
    const wrongForm = new TextEncoder().encode('AT&TFORM\0\0\0\x08XXXXabcd');
    await expect(adapter().load(wrongForm)).rejects.toThrow('not a valid DjVu');
  });

  it('reports a damaged document as invalid', async () => {
    const bytes = fixture('book-text.djvu');
    await expect(adapter().load(bytes.subarray(0, 60))).rejects.toThrow(/not a valid DjVu document/);
  });

  it('explains indirect multi-file documents', async () => {
    expect(() => checkDjvuHeader(djvm(0x81))).not.toThrow();
    expect(() => checkDjvuHeader(djvm(0x01))).toThrow(/Indirect DjVu/);
    await expect(adapter().load(djvm(0x01))).rejects.toThrow(/Indirect DjVu.*not supported/);
  });

  it('refuses to draw before a document is loaded or for a missing page', async () => {
    const a = adapter();
    await expect(a.renderPage(0, 100)).rejects.toThrow(/no page 1/);
    await a.load(fixture('book-text.djvu'));
    await expect(a.renderPage(7, 100)).rejects.toThrow(/no page 8/);
  });

  it('needs the embedded engine', async () => {
    await expect(new DjvuAdapter().load(fixture('book-text.djvu'))).rejects.toThrow(/engine is not available/);
  });
});
