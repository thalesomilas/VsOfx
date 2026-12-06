// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PagesModel, RenderedPage } from '../src/shared/model.ts';
import { createToolbar } from '../src/webview/ui/toolbar.ts';
import type { Note } from '../src/shared/notes.ts';
import { getNotes, initNotes } from '../src/webview/notes.ts';
import { initViewState, setStatusSink } from '../src/webview/viewState.ts';
import { PRINT_DPI, renderPagesView } from '../src/webview/views/pagesView.ts';

// A controllable IntersectionObserver: tests decide which pages are "near the viewport".
class FakeIO {
  static all: FakeIO[] = [];
  targets = new Set<Element>();
  constructor(private cb: (e: Partial<IntersectionObserverEntry>[]) => void) {
    FakeIO.all.push(this);
  }
  observe(el: Element) {
    this.targets.add(el);
  }
  disconnect() {
    this.targets.clear();
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  report(visible: number[]) {
    this.cb([...this.targets].map((t) => ({ target: t, isIntersecting: visible.includes(Number((t as HTMLElement).dataset['page'])) })));
  }
}
const showPages = (visible: number[]) => FakeIO.all.at(-1)!.report(visible);

const model = (n = 5, text = true): PagesModel => ({
  type: 'pages',
  pages: Array.from({ length: n }, (_, i) => ({
    width: 960,
    height: 1200,
    dpi: 96,
    ...(text ? { text: i % 2 ? 'second fox here\nand a Fox again' : 'nothing special' } : {}),
  })),
});

const flush = () => new Promise((r) => setTimeout(r, 0));
const pix = (w: number, h: number): RenderedPage => ({ width: w, height: h, rgba: new Uint8ClampedArray(w * h * 4) });

let root: HTMLElement;
let status: string[];
beforeEach(() => {
  FakeIO.all = [];
  vi.stubGlobal('IntersectionObserver', FakeIO);
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
  status = [];
  setStatusSink((t) => status.push(t));
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  setStatusSink(undefined);
});

const boxes = () => [...root.querySelectorAll<HTMLElement>('.pages-page')];

describe('pages view', () => {
  it('lays out placeholder boxes from the model sizes', () => {
    renderPagesView(root, model(3), createToolbar(), async () => pix(1, 1));
    expect(root.querySelector('.book-body > .pages-scroll')).not.toBeNull();
    expect(boxes()).toHaveLength(3);
    // 960 px at 96 dpi are shown 960 CSS px wide at 100 %
    expect(boxes()[0]!.style.width).toBe('960px');
    expect(boxes()[0]!.style.height).toBe('1200px');
    expect(root.querySelectorAll('canvas')).toHaveLength(0);
  });

  it('changes the sizes with the zoom', () => {
    const tb = createToolbar();
    renderPagesView(root, model(2), tb, async () => pix(1, 1));
    tb.el.querySelector<HTMLButtonElement>('button[title^="Zoom in"]')!.click();
    expect(boxes()[0]!.style.width).toBe('1056px'); // 110 %
    tb.el.querySelector<HTMLButtonElement>('button[title^="Reset zoom"]')!.click();
    expect(boxes()[0]!.style.width).toBe('960px');
  });

  it('draws only the pages near the viewport, at most two at a time, and frees the others', async () => {
    const pending: { page: number; dpi: number; done: (r: RenderedPage) => void }[] = [];
    const render = vi.fn((page: number, dpi: number) => new Promise<RenderedPage>((done) => pending.push({ page, dpi, done })));
    renderPagesView(root, model(6, false), createToolbar(), render);
    showPages([0, 1, 2]);
    expect(render).toHaveBeenCalledTimes(2);
    expect(pending.map((p) => p.page)).toEqual([0, 1]);
    // resolution follows the shown width: 960 px wide page at 96 dpi shown 960 px wide
    expect(pending[0]!.dpi).toBe(96);
    pending[0]!.done(pix(4, 4));
    await flush();
    expect(render).toHaveBeenCalledTimes(3);
    expect(boxes()[0]!.querySelector('canvas')).not.toBeNull();
    pending[1]!.done(pix(4, 4));
    pending[2]!.done(pix(4, 4));
    await flush();
    expect(root.querySelectorAll('canvas')).toHaveLength(3);
    // page 0 scrolls far away: its canvas goes
    showPages([1, 2, 3]);
    expect(boxes()[0]!.querySelector('canvas')).toBeNull();
    expect(render).toHaveBeenCalledTimes(4);
  });

  it('discards a result that arrives after the zoom changed', async () => {
    const pending: { page: number; dpi: number; done: (r: RenderedPage) => void }[] = [];
    const render = vi.fn((page: number, dpi: number) => new Promise<RenderedPage>((done) => pending.push({ page, dpi, done })));
    const tb = createToolbar();
    renderPagesView(root, model(2, false), tb, render);
    showPages([0]);
    expect(pending).toHaveLength(1);
    tb.el.querySelector<HTMLButtonElement>('button[title^="Zoom in"]')!.click(); // 110 %: re-observes, sizes change
    showPages([0]);
    expect(pending).toHaveLength(1); // the first one is still in flight (the worker is busy with it)
    pending[0]!.done(pix(4, 4)); // stale
    await flush();
    expect(root.querySelectorAll('canvas')).toHaveLength(0);
    expect(pending).toHaveLength(2);
    expect(pending[1]!.dpi).toBe(106); // 96 dpi at 110 %
    pending[1]!.done(pix(4, 4));
    await flush();
    expect(root.querySelectorAll('canvas')).toHaveLength(1);
  });

  it('keeps a failing page blank and goes on', async () => {
    const render = vi.fn(async (page: number) => {
      if (page === 0) throw new Error('bad');
      return pix(2, 2);
    });
    renderPagesView(root, model(2, false), createToolbar(), render);
    showPages([0, 1]);
    await flush();
    expect(boxes()[0]!.classList.contains('failed')).toBe(true);
    expect(boxes()[1]!.querySelector('canvas')).not.toBeNull();
  });

  it('navigates with the page box and the arrows and reports the page in the status bar', () => {
    const tb = createToolbar();
    renderPagesView(root, model(12, false), tb, async () => pix(1, 1));
    const scrolled: number[] = [];
    boxes().forEach((b, i) => (b.scrollIntoView = () => void scrolled.push(i)));
    const input = tb.el.querySelector<HTMLInputElement>('.page-input')!;
    expect(input.value).toBe('1');
    expect(tb.el.querySelector('.page-total')!.textContent).toBe('/ 12');
    expect(status.at(-1)).toBe('Page 1 of 12');
    input.value = '7';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(scrolled).toEqual([6]);
    expect(status.at(-1)).toBe('Page 7 of 12');
    tb.el.querySelector<HTMLButtonElement>('button[title="Next page"]')!.click();
    tb.el.querySelector<HTMLButtonElement>('button[title="Next page"]')!.click();
    expect(scrolled.at(-1)).toBe(8);
    input.value = '99';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(scrolled.at(-1)).toBe(11);
    expect(tb.el.querySelector<HTMLButtonElement>('button[title="Next page"]')!.disabled).toBe(true);
  });

  it('finds text in the text layer and jumps to the page of each match', () => {
    const tb = createToolbar();
    renderPagesView(root, model(5), tb, async () => pix(1, 1));
    const scrolled: number[] = [];
    boxes().forEach((b, i) => (b.scrollIntoView = () => void scrolled.push(i)));
    tb.el.querySelector<HTMLButtonElement>('button[title^="Find in document"]')!.click();
    const input = tb.el.querySelector<HTMLInputElement>('.findbar input')!;
    input.value = 'fox';
    input.dispatchEvent(new Event('input'));
    // pages 1 and 3 hold two matches each
    expect(tb.el.querySelector('.find-status')!.textContent).toBe('1 of 4');
    expect(scrolled.at(-1)).toBe(1);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(tb.el.querySelector('.find-status')!.textContent).toBe('3 of 4');
    expect(scrolled.at(-1)).toBe(3);
    input.value = 'zzz';
    input.dispatchEvent(new Event('input'));
    expect(tb.el.querySelector('.find-status')!.textContent).toBe('No results');
  });

  it('offers no find without a text layer', () => {
    const tb = createToolbar();
    renderPagesView(root, model(2, false), tb, async () => pix(1, 1));
    expect(tb.el.querySelector('button[title^="Find in document"]')).toBeNull();
  });

  it('cleans up on dispose', async () => {
    const render = vi.fn(async () => pix(2, 2));
    const spy = vi.spyOn(document, 'removeEventListener');
    const view = renderPagesView(root, model(3, true), createToolbar(), render);
    showPages([0, 1]);
    await flush();
    expect(root.querySelectorAll('canvas')).toHaveLength(2);
    const io = FakeIO.all.at(-1)!;
    view.dispose();
    expect(io.targets.size).toBe(0);
    expect(root.querySelectorAll('canvas')).toHaveLength(0);
    expect(spy.mock.calls.map((c) => c[0])).toContain('keydown');
    expect(status.at(-1)).toBe('');
    // a render that finishes after dispose draws nothing
    const calls = render.mock.calls.length;
    showPages([2]);
    await flush();
    expect(render.mock.calls.length).toBe(calls);
  });

  it('copes with an empty document and a missing renderer', () => {
    renderPagesView(root, model(0), createToolbar());
    expect(root.textContent).toContain('no pages');
  });

  it('prints every page, drawn at print resolution, not only the pages near the viewport', async () => {
    vi.stubGlobal('ImageData', class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ putImageData() {} } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AAAA');
    const calls: [number, number][] = [];
    const view = renderPagesView(root, model(3), createToolbar(), async (page, dpi) => {
      calls.push([page, dpi]);
      if (page === 1) throw new Error('broken page');
      return pix(2, 2);
    });
    const html = await view.printHtml!();
    vi.restoreAllMocks();
    expect(calls.filter(([, dpi]) => dpi === PRINT_DPI).map(([p]) => p)).toEqual([0, 1, 2]);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    expect([...doc.querySelectorAll('img')].map((i) => i.alt)).toEqual(['Page 1', 'Page 3']);
    // 960 px at 96 dpi: 10 inches wide on paper
    expect(doc.querySelector('img')!.getAttribute('style')).toContain('width:10.00in');
    expect(doc.body.textContent).toContain('Page 2 cannot be displayed.');
    expect(status.some((t) => t === 'Preparing page 3 of 3 for printing')).toBe(true);
    expect(status.at(-1)).toBe('Page 1 of 3');
  });
});


describe('pages sidebar', () => {
  let saved: Note[][];
  beforeEach(() => {
    saved = [];
    let store: unknown;
    initViewState({ getState: () => store, setState: (st) => (store = st) });
    initNotes([], (n) => saved.push(n));
  });
  const tbOf = () => {
    const tb = createToolbar();
    document.body.prepend(tb.el);
    return tb;
  };

  it('numbers the sheets for the page label under each', () => {
    renderPagesView(root, model(3), createToolbar(), async () => pix(1, 1));
    expect(boxes().map((b) => b.dataset['no'])).toEqual(['1', '2', '3']);
  });

  it('lists the pages with their first words and goes to the page that is clicked', () => {
    renderPagesView(root, model(4), tbOf(), async () => pix(1, 1));
    document.querySelector<HTMLButtonElement>('button[title="Index"]')!.click();
    const entries = [...root.querySelectorAll<HTMLButtonElement>('.book-toc-entry')];
    expect(entries).toHaveLength(4);
    expect(entries[0]!.querySelector('.book-toc-label')!.textContent).toBe('Page 1');
    expect(entries[0]!.querySelector('.book-toc-hint')!.textContent).toBe('nothing special');
    const scrolled: number[] = [];
    boxes().forEach((b, i) => (b.scrollIntoView = () => void scrolled.push(i)));
    entries[2]!.click();
    expect(scrolled).toEqual([2]);
    expect(entries[2]!.getAttribute('aria-current')).toBe('location');
  });

  it('has no hint for pages without a text layer', () => {
    renderPagesView(root, model(2, false), tbOf(), async () => pix(1, 1));
    expect(root.querySelector('.book-toc-hint')).toBeNull();
  });

  it('writes a note at the current page and goes back to it', () => {
    renderPagesView(root, model(5), tbOf(), async () => pix(1, 1));
    const scrolled: number[] = [];
    boxes().forEach((b, i) => (b.scrollIntoView = () => void scrolled.push(i)));
    document.querySelector<HTMLButtonElement>('button[title="Next page"]')!.click();
    document.querySelector<HTMLButtonElement>('button[title="Next page"]')!.click();
    document.querySelector<HTMLButtonElement>('button[title="Notes"]')!.click();
    root.querySelector<HTMLButtonElement>('.notes-add')!.click();
    const area = root.querySelector<HTMLTextAreaElement>('.note-text')!;
    area.value = 'see page 3';
    area.dispatchEvent(new Event('input'));
    area.dispatchEvent(new FocusEvent('blur'));
    expect(getNotes()[0]).toMatchObject({ at: 2, label: 'Page 3', text: 'see page 3' });
    expect(saved.at(-1)).toEqual(getNotes());
    document.querySelector<HTMLButtonElement>('button[title="Previous page"]')!.click();
    root.querySelector<HTMLButtonElement>('.note-place')!.click();
    expect(scrolled.at(-1)).toBe(2);
  });

  it('has no sidebar for an empty document', () => {
    renderPagesView(root, model(0), tbOf(), async () => pix(1, 1));
    expect(root.querySelector('.book-side')).toBeNull();
    expect(document.querySelector('button[title="Notes"]')).toBeNull();
  });
});
