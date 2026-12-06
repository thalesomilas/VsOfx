// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Edit, PdfModel } from '../src/shared/model.ts';
import { createToolbar } from '../src/webview/ui/toolbar.ts';
import { initViewState, viewState } from '../src/webview/viewState.ts';

// A small fake pdf.js: three pages, no rendering, an outline set per test.
const fake = vi.hoisted(() => ({ outline: null as unknown, pages: 3 }));
vi.mock('pdfjs-dist', () => {
  const page = () => ({
    rotate: 0,
    getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => {
      const [w, h] = rotation % 180 ? [200, 100] : [100, 200];
      return {
        width: w * scale,
        height: h * scale,
        convertToViewportPoint: (x: number, y: number) => [x * scale, (h - y) * scale],
        convertToPdfPoint: (x: number, y: number) => [x / scale, h - y / scale],
      };
    },
    getAnnotations: async () => [],
    render: () => ({ promise: Promise.resolve(), cancel() {} }),
    streamTextContent: () => ({}),
  });
  return {
    GlobalWorkerOptions: {},
    AnnotationMode: { DISABLE: 0, ENABLE_FORMS: 2 },
    getDocument: () => ({
      destroy: async () => {},
      promise: Promise.resolve({
        numPages: fake.pages,
        getPage: async () => page(),
        getOutline: async () => fake.outline,
        getDestination: async (name: string) => (name === 'chap2' ? [{ num: 2 }, { name: 'Fit' }] : null),
        getPageIndex: async (ref: { num: number }) => ref.num,
      }),
    }),
  };
});

const { renderPdfView, inkBounds, padPoint, PAD_W, PAD_H } = await import('../src/webview/views/pdfView.ts');

const model: PdfModel = { type: 'pdf', state: { values: [], added: [], removed: [], rects: [], texts: [], rotations: [], deleted: [], images: [] } } as unknown as PdfModel;
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

let root: HTMLElement;
let edits: Edit[];
let store: unknown;
function open(readonly = false) {
  const tb = createToolbar();
  document.body.prepend(tb.el);
  const view = renderPdfView(root, model, readonly, (e) => edits.push(e), tb, new Uint8Array(0), {} as Worker);
  return { tb, view };
}
const btn = (title: string) => document.querySelector<HTMLButtonElement>(`button[title^="${title}"]`)!;
const side = () => root.querySelector<HTMLElement>('.pdf-side')!;
const thumbs = () => Array.from(root.querySelectorAll<HTMLButtonElement>('.pdf-thumb'));

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
  edits = [];
  store = undefined;
  fake.outline = null;
  fake.pages = 3;
  initViewState({ getState: () => store, setState: (s) => (store = s) });
  Element.prototype.scrollIntoView = vi.fn();
});

describe('pdf sidebar', () => {
  it('is hidden by default; the toggle shows it and remembers the choice', async () => {
    open();
    await flush();
    expect(side().hidden).toBe(true);
    expect(btn('Pages sidebar').getAttribute('aria-pressed')).toBe('false');
    btn('Pages sidebar').click();
    expect(side().hidden).toBe(false);
    expect(btn('Pages sidebar').getAttribute('aria-pressed')).toBe('true');
    expect(viewState().pdfSidebar).toBe(true);
    btn('Pages sidebar').click();
    expect(side().hidden).toBe(true);
    expect(viewState().pdfSidebar).toBe(false);
  });

  it('opens again when the saved state says so, and Escape closes it', async () => {
    store = { pdfSidebar: true };
    initViewState({ getState: () => store, setState: (s) => (store = s) });
    open();
    await flush();
    expect(side().hidden).toBe(false);
    expect(btn('Pages sidebar').getAttribute('aria-pressed')).toBe('true');
    thumbs()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(side().hidden).toBe(true);
  });

  it('has one thumbnail per page with its number, and clicking goes to the page', async () => {
    open();
    await flush();
    expect(thumbs().map((t) => t.querySelector('.pdf-thumb-label')!.textContent)).toEqual(['1', '2', '3']);
    const pages = Array.from(root.querySelectorAll<HTMLElement>('.pdf-page'));
    const scroll = vi.fn();
    pages[2]!.scrollIntoView = scroll;
    thumbs()[2]!.click();
    expect(scroll).toHaveBeenCalled();
    expect(thumbs()[2]!.classList.contains('current')).toBe(true);
    expect(thumbs()[0]!.classList.contains('current')).toBe(false);
    expect((document.querySelector('.page-input') as HTMLInputElement).value).toBe('3');
  });

  it('shows deleted and rotated pages, also after undo and redo', async () => {
    const { view } = open();
    await flush();
    const apply = (e: Edit) => view.applyEdit(e, { ok: true } as never);
    apply({ kind: 'pdf', op: { op: 'deletePage', page: 1 } });
    expect(thumbs()[1]!.classList.contains('deleted')).toBe(true);
    expect(thumbs()[1]!.querySelector('.pdf-thumb-label')!.textContent).toContain('deleted');
    apply({ kind: 'pdf', op: { op: 'restorePage', page: 1 } });
    expect(thumbs()[1]!.classList.contains('deleted')).toBe(false);
    const canvas = () => thumbs()[0]!.querySelector('canvas')!;
    expect(canvas().style.width).toBe('120px');
    apply({ kind: 'pdf', op: { op: 'setRotation', page: 0, deg: 90, old: 0 } });
    expect(canvas().style.width).toBe('120px');
    expect(canvas().style.height).toBe('60px'); // landscape now
    apply({ kind: 'pdf', op: { op: 'setRotation', page: 0, deg: 0, old: 90 } });
    expect(canvas().style.height).toBe('240px');
  });

  it('shows the Outline tab only when the PDF has bookmarks, and an entry goes to its page', async () => {
    open();
    await flush();
    expect(side().querySelector<HTMLElement>('.pdf-side-tabs')!.hidden).toBe(true);
    root.replaceChildren();
    fake.outline = [{ title: 'Intro', dest: [{ num: 0 }], items: [] }, { title: 'Chapter 2', dest: 'chap2', items: [{ title: 'Deep', dest: [{ num: 1 }], items: [] }] }];
    open();
    await flush();
    const tabs = side().querySelectorAll<HTMLButtonElement>('.pdf-side-tabs button');
    expect(Array.from(tabs).map((t) => t.textContent)).toEqual(['Pages', 'Outline']);
    expect(side().querySelector<HTMLElement>('.pdf-thumbs')!.hidden).toBe(false);
    tabs[1]!.click();
    expect(side().querySelector<HTMLElement>('.pdf-thumbs')!.hidden).toBe(true);
    const items = Array.from(side().querySelectorAll<HTMLButtonElement>('.pdf-outline button'));
    expect(items.map((i) => i.textContent)).toEqual(['Intro', 'Chapter 2', 'Deep']);
    items[1]!.click(); // named destination -> page index 2
    await flush();
    expect((document.querySelector('.page-input') as HTMLInputElement).value).toBe('3');
    items[2]!.click();
    await flush();
    expect((document.querySelector('.page-input') as HTMLInputElement).value).toBe('2');
  });
});

describe('signature helpers', () => {
  it('maps pointer positions to pad coordinates at any displayed size', () => {
    expect(padPoint({ clientX: 110, clientY: 70 }, { left: 10, top: 20, width: 400, height: 150 })).toEqual({ x: 100, y: 50 });
    expect(padPoint({ clientX: 110, clientY: 45 }, { left: 10, top: 20, width: 200, height: 75 })).toEqual({ x: 200, y: 50 });
    expect(padPoint({ clientX: 5, clientY: 6 }, { left: 0, top: 0, width: 0, height: 0 })).toEqual({ x: 5, y: 6 });
  });

  it('crops to the drawn bounds plus a margin, inside the pad', () => {
    expect(inkBounds([])).toBeNull();
    expect(inkBounds([[]])).toBeNull();
    const b = inkBounds([[{ x: 100, y: 50 }, { x: 200, y: 90 }], [{ x: 150.4, y: 40 }]], 6, PAD_W, PAD_H, 2)!;
    expect(b).toEqual({ x: 93, y: 33, w: 114, h: 64 });
    // near the edges the box is clamped
    expect(inkBounds([[{ x: 1, y: 1 }, { x: PAD_W, y: PAD_H }]])).toEqual({ x: 0, y: 0, w: PAD_W, h: PAD_H });
  });
});

describe('sign pad', () => {
  const pad = () => document.querySelector<HTMLElement>('.sign-pad')!;
  const padBtn = (text: string) => Array.from(pad().querySelectorAll('button')).find((b) => b.textContent === text)!;
  const ptr = (type: string, x: number, y: number) => pad().querySelector('canvas')!.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true }));

  it('is not offered for read-only documents', async () => {
    open(true);
    await flush();
    expect(btn('Draw a signature')).toBeNull();
  });

  it('opens from the Sign button, keeps Place disabled until something is drawn, and Escape closes it', async () => {
    open();
    await flush();
    expect(btn('Draw a signature').title).toContain('not a digital signature');
    expect(pad().hidden).toBe(true);
    btn('Draw a signature').click();
    expect(pad().hidden).toBe(false);
    expect(padBtn('Place').disabled).toBe(true);
    expect(padBtn('Use last signature').hidden).toBe(true);
    ptr('pointerdown', 10, 10);
    ptr('pointermove', 40, 30);
    ptr('pointerup', 40, 30);
    expect(padBtn('Place').disabled).toBe(false);
    padBtn('Clear').click();
    expect(padBtn('Place').disabled).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(pad().hidden).toBe(true);
    btn('Draw a signature').click();
    padBtn('Cancel').click();
    expect(pad().hidden).toBe(true);
  });

  it('places the cropped PNG through the image path (one addImage edit) and offers it again', async () => {
    const ctx = new Proxy({}, { get: (_t, k) => (k === 'canvas' ? undefined : () => {}), set: () => true });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);
    const sizes: [number, number][] = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb) {
      sizes.push([this.width, this.height]);
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }));
    });
    (globalThis as Record<string, unknown>)['createImageBitmap'] = async () => ({ width: 120, height: 60 });
    open();
    await flush();
    btn('Draw a signature').click();
    ptr('pointerdown', 100, 50);
    ptr('pointermove', 160, 80);
    ptr('pointerup', 160, 80);
    padBtn('Place').click();
    await flush();
    expect(sizes[0]).toEqual([(60 + 2 * 6 + 3 + 1) * 1, (30 + 2 * 6 + 3 + 1) * 1].map((n) => n) as [number, number]);
    expect(edits).toHaveLength(1);
    const op = (edits[0] as { op: { op: string; spec: { mime: string; page: number } } }).op;
    expect(op.op).toBe('addImage');
    expect(op.spec.mime).toBe('image/png');
    expect(pad().hidden).toBe(true);
    btn('Draw a signature').click();
    expect(padBtn('Use last signature').hidden).toBe(false);
    padBtn('Use last signature').click();
    await flush();
    expect(edits).toHaveLength(2);
    vi.restoreAllMocks();
  });
});
