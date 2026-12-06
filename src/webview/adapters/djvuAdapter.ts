import type { ApplyResult, Edit, PageInfo, PagesModel, RenderedPage } from '../../shared/model';
import type { FormatAdapter } from './Adapter';
// The scalar build of djvu-rs, reached by path (the package `exports` only offers a loader that bundles
// both variants and fetches the binary by URL). The binary itself is handed to the constructor.
import init, { WasmDocument } from '../../../node_modules/djvu-rs/scalar/djvu_rs.js';

/** A rendered page is at most this many pixels on its long side (a 4096 px page is 64 MB of RGBA). */
export const MAX_PAGE_PX = 4096;

const NOT_DJVU = 'This file is not a valid DjVu document.';
const INDIRECT = 'Indirect DjVu documents (an index file plus separate page files) are not supported. Only single-file DjVu documents can be opened.';

const ascii = (b: Uint8Array, at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n));

/** Checks the IFF header (`AT&T` `FORM` len `DJVU`|`DJVM`) and rejects indirect multi-file documents. */
export function checkDjvuHeader(bytes: Uint8Array): void {
  if (bytes.length < 16 || ascii(bytes, 0, 8) !== 'AT&TFORM') throw new Error(NOT_DJVU);
  const kind = ascii(bytes, 12, 4);
  if (kind !== 'DJVU' && kind !== 'DJVM') throw new Error(NOT_DJVU);
  // DJVM starts with a DIRM chunk whose first byte has the high bit set for bundled documents.
  if (kind === 'DJVM' && bytes.length >= 25 && ascii(bytes, 16, 4) === 'DIRM' && (bytes[24]! & 0x80) === 0) throw new Error(INDIRECT);
}

/** The dpi at which a page of `w`×`h` pixels (at `dpi`) stays within MAX_PAGE_PX. */
export function clampDpi(dpi: number, w: number, h: number, nativeDpi: number): number {
  let d = Math.max(1, Math.round(Number.isFinite(dpi) ? dpi : nativeDpi));
  const long = Math.max(w, h);
  // sizes at the requested dpi follow from the native size
  const scale = d / Math.max(1, nativeDpi);
  const px = long * scale;
  if (px > MAX_PAGE_PX) d = Math.max(1, Math.floor((d * MAX_PAGE_PX) / px));
  return d;
}

/** DjVu viewer (read-only): djvu-rs (MIT, WebAssembly) decodes and draws the pages. */
export class DjvuAdapter implements FormatAdapter {
  readonly readonly = true;
  private bytes: Uint8Array = new Uint8Array(0);
  private doc: WasmDocument | undefined;
  private native: { w: number; h: number; dpi: number }[] = [];

  /** `wasm`: the bytes of djvu_rs_bg.wasm (embedded in the worker bundle; no network access is possible). */
  constructor(private readonly wasm?: BufferSource) {}

  async load(bytes: Uint8Array): Promise<PagesModel> {
    checkDjvuHeader(bytes);
    if (!this.wasm) throw new Error('The DjVu engine is not available here.');
    await init({ module_or_path: this.wasm });
    this.dispose();
    this.bytes = bytes;
    try {
      this.doc = WasmDocument.from_bytes(bytes);
    } catch (err) {
      throw new Error(`${NOT_DJVU} (${err instanceof Error ? err.message : String(err)})`);
    }
    const pages: PageInfo[] = [];
    for (let i = 0; i < this.doc.page_count(); i++) {
      const page = this.doc.page(i);
      try {
        const dpi = page.dpi() || 300;
        const w = page.width_at(dpi);
        const h = page.height_at(dpi);
        this.native.push({ w, h, dpi });
        const info: PageInfo = { width: w, height: h, dpi };
        let text: string | undefined;
        try {
          text = page.text() || undefined;
        } catch {
          // an unreadable text layer only disables search on this page
        }
        if (text) info.text = text;
        pages.push(info);
      } finally {
        page.free();
      }
    }
    return { type: 'pages', pages };
  }

  applyEdit(_edit: Edit): ApplyResult {
    throw new Error('DjVu documents are read-only');
  }

  async save(): Promise<Uint8Array> {
    return this.bytes;
  }

  async renderPage(index: number, dpi: number): Promise<RenderedPage> {
    const doc = this.doc;
    const nat = this.native[index];
    if (!doc || !nat) throw new Error(`There is no page ${index + 1}.`);
    const target = clampDpi(dpi, nat.w, nat.h, nat.dpi);
    const page = doc.page(index);
    try {
      const rgba = page.render(target);
      return { width: page.width_at(target), height: page.height_at(target), rgba };
    } finally {
      page.free();
    }
  }

  private dispose(): void {
    this.doc?.free();
    this.doc = undefined;
    this.native = [];
  }
}
