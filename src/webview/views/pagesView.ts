import '../book.css';
import '../pages.css';
import type { PagesModel, RenderedPage } from '../../shared/model';
import { createBookSide, type IndexEntry } from '../ui/bookSide';
import { createFindBar, type FindTarget } from '../ui/findBar';
import { addZoom, createToolbar, type Toolbar } from '../ui/toolbar';
import { reportStatus } from '../viewState';
import type { View } from './types';

/** Asks the worker to draw one page (0-based) at a resolution. */
export type PageRenderer = (page: number, dpi: number) => Promise<RenderedPage>;

/** CSS pixels per inch: a page is shown at its physical size at zoom 100 %. */
const CSS_DPI = 96;
/** Renders running at the same time (the worker handles one at a time; one more keeps it busy). */
const MAX_IN_FLIGHT = 2;
/** Print resolution: sharp enough for scanned text, small enough that a long book stays printable. */
export const PRINT_DPI = 150;
/** Pages in one printable copy (about 150 KB each). */
export const MAX_PRINT_PAGES = 500;

interface Box {
  index: number;
  el: HTMLElement;
  canvas?: HTMLCanvasElement;
  /** The page is near the viewport: it should be drawn. */
  wanted: boolean;
  /** Layout generation of the pixels on the canvas (or of the render in flight). */
  drawnGen: number;
  busy: boolean;
}

/** Viewer for scanned page formats such as DjVu (read-only): lazily drawn pages, page navigation, zoom, find. */
export function renderPagesView(container: HTMLElement, model: PagesModel, tb: Toolbar = createToolbar(), render?: PageRenderer): View {
  container.replaceChildren();
  const pages = model.pages;
  const total = pages.length;
  let zoom = 1;
  let fit = 1;
  /** Incremented whenever sizes change: pixels and renders of older generations are stale. */
  let gen = 0;
  let current = 0;
  let disposed = false;
  let inFlight = 0;

  const scroller = document.createElement('div');
  scroller.className = 'pages-scroll';
  scroller.tabIndex = 0;
  scroller.setAttribute('aria-label', 'Document pages');
  const list = document.createElement('div');
  list.className = 'pages-list';
  scroller.appendChild(list);
  const body = document.createElement('div');
  body.className = 'book-body';
  body.appendChild(scroller);
  container.appendChild(body);

  const boxes: Box[] = pages.map((p, index) => {
    const el = document.createElement('section');
    el.className = 'pages-page';
    el.dataset['page'] = String(index);
    el.setAttribute('aria-label', `Page ${index + 1}`);
    el.dataset['no'] = String(index + 1); // drawn under the sheet by CSS
    if (p.text) el.setAttribute('data-has-text', '');
    list.appendChild(el);
    return { index, el, wanted: false, drawnGen: -1, busy: false };
  });

  // ---- layout ----
  const cssWidth = (i: number): number => (pages[i]!.width * CSS_DPI * zoom * fit) / Math.max(1, pages[i]!.dpi);
  const cssHeight = (i: number): number => (pages[i]!.height * CSS_DPI * zoom * fit) / Math.max(1, pages[i]!.dpi);

  function layout(): void {
    gen++;
    for (const b of boxes) {
      b.el.style.width = `${Math.round(cssWidth(b.index))}px`;
      b.el.style.height = `${Math.round(cssHeight(b.index))}px`;
      release(b); // old pixels have the wrong resolution
    }
  }

  /** At 100 % a page that is wider than the window is scaled down to fit (never up). */
  function computeFit(): void {
    const avail = scroller.clientWidth - 48;
    let widest = 0;
    for (let i = 0; i < total; i++) widest = Math.max(widest, (pages[i]!.width * CSS_DPI) / Math.max(1, pages[i]!.dpi));
    fit = avail > 100 && widest > avail ? avail / widest : 1;
  }

  // ---- lazy drawing ----
  function release(b: Box): void {
    if (b.canvas) {
      b.canvas.width = 0;
      b.canvas.height = 0;
      b.canvas.remove();
      b.canvas = undefined;
    }
    b.drawnGen = -1;
  }

  function want(b: Box, on: boolean): void {
    b.wanted = on;
    if (on) pump();
    else if (!b.busy) release(b);
  }

  /** The next wanted page that is not drawn at the current size yet; the one nearest to the current page first. */
  function nextToDraw(): Box | undefined {
    let best: Box | undefined;
    for (const b of boxes) {
      if (!b.wanted || b.busy || b.drawnGen === gen) continue;
      if (!best || Math.abs(b.index - current) < Math.abs(best.index - current)) best = b;
    }
    return best;
  }

  function pump(): void {
    if (!render) return;
    while (!disposed && inFlight < MAX_IN_FLIGHT) {
      const b = nextToDraw();
      if (!b) return;
      void draw(b);
    }
  }

  async function draw(b: Box): Promise<void> {
    if (!render) return;
    const myGen = gen;
    const p = pages[b.index]!;
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    // resolution at which the page has as many pixels as it is shown wide on the screen
    const dpi = Math.max(1, Math.round((p.dpi * cssWidth(b.index) * dpr) / Math.max(1, p.width)));
    b.busy = true;
    inFlight++;
    try {
      const res = await render(b.index, dpi);
      if (disposed || myGen !== gen || !b.wanted) return; // stale: zoomed meanwhile, scrolled away or closed
      paint(b, res);
      b.drawnGen = myGen;
    } catch {
      // a page that cannot be decoded stays blank
      b.drawnGen = myGen;
      b.el.classList.add('failed');
    } finally {
      b.busy = false;
      inFlight--;
      if (!disposed) {
        if (!b.wanted) release(b);
        pump();
      }
    }
  }

  function paint(b: Box, res: RenderedPage): void {
    const canvas = b.canvas ?? document.createElement('canvas');
    canvas.width = res.width;
    canvas.height = res.height;
    try {
      const ctx = canvas.getContext('2d');
      ctx?.putImageData(new ImageData(res.rgba as Uint8ClampedArray<ArrayBuffer>, res.width, res.height), 0, 0);
    } catch {
      // no canvas support (tests): the box stays blank
    }
    if (!b.canvas) {
      b.canvas = canvas;
      b.el.appendChild(canvas);
    }
    b.el.classList.remove('failed');
  }

  const observer =
    typeof IntersectionObserver === 'undefined'
      ? undefined
      : new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              const b = boxes[Number((e.target as HTMLElement).dataset['page'])];
              if (b) want(b, e.isIntersecting);
            }
          },
          { root: scroller, rootMargin: '600px 0px' },
        );

  /** (Re)starts watching: the observer reports every page's state again, which also covers a changed layout. */
  function observeAll(): void {
    if (observer) {
      observer.disconnect();
      for (const b of boxes) observer.observe(b.el);
    } else {
      // no IntersectionObserver: draw the first pages only
      for (const b of boxes.slice(0, 3)) want(b, true);
    }
  }

  // ---- index (a line per page, with its first words when the page has a text layer) and notes ----
  const entries: IndexEntry[] = pages.map((p, i) => {
    const first = (p.text ?? '').replace(/\s+/g, ' ').trim();
    return { label: `Page ${i + 1}`, ...(first ? { hint: first.length > 60 ? `${first.slice(0, 59)}…` : first } : {}), depth: 0, at: i, go: () => goTo(i) };
  });
  const side = total
    ? createBookSide({
        tb,
        entries,
        title: '',
        here: () => ({ at: current, label: `Page ${current + 1}` }),
        jump: (at) => goTo(at),
      })
    : undefined;
  if (side) {
    body.prepend(side.el);
    tb.separator();
  }

  // ---- navigation ----
  const status = () => reportStatus(total ? `Page ${current + 1} of ${total}` : '');

  const nav = document.createElement('span');
  nav.className = 'tb-group pager';
  const prev = tb.button('', 'Previous page', () => goTo(current - 1), 'chevronLeft');
  const pageInput = document.createElement('input');
  pageInput.className = 'page-input';
  pageInput.inputMode = 'numeric';
  pageInput.setAttribute('aria-label', 'Page number');
  const pageTotal = document.createElement('span');
  pageTotal.className = 'page-total';
  const next = tb.button('', 'Next page', () => goTo(current + 1), 'chevronRight');
  prev.before(nav);
  nav.append(prev, pageInput, pageTotal, next);
  pageInput.addEventListener('focus', () => pageInput.select());
  pageInput.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') {
      const n = Number.parseInt(pageInput.value, 10);
      if (Number.isFinite(n)) goTo(n - 1);
      pageInput.blur();
    } else if (ev.key === 'Escape') pageInput.blur();
  });
  pageInput.addEventListener('blur', () => updateInfo());

  function updateInfo(): void {
    if (document.activeElement !== pageInput) pageInput.value = total ? String(current + 1) : '–';
    pageInput.style.width = `${Math.max(2, String(total).length) + 1}ch`;
    pageTotal.textContent = `/ ${total || '–'}`;
    prev.disabled = current <= 0;
    next.disabled = current >= total - 1;
    side?.setCurrent(current);
    status();
  }

  function goTo(i: number): void {
    const b = boxes[Math.max(0, Math.min(total - 1, i))];
    if (!b) return;
    current = b.index;
    b.el.scrollIntoView?.({ block: 'start' });
    updateInfo();
  }

  let raf = 0;
  const onScroll = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const mid = scroller.getBoundingClientRect().top + scroller.clientHeight / 3;
      let best = 0;
      for (const b of boxes) {
        if (b.el.getBoundingClientRect().top <= mid) best = b.index;
        else break;
      }
      if (best !== current) {
        current = best;
        updateInfo();
        pump();
      }
    });
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });

  // ---- find in the text layer ----
  const hasText = pages.some((p) => p.text);
  let matches: number[] = []; // page of each match
  const target: FindTarget = {
    find(query) {
      const needle = query.toLowerCase();
      matches = [];
      pages.forEach((p, i) => {
        const text = (p.text ?? '').toLowerCase();
        for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) matches.push(i);
      });
      return matches.length;
    },
    reveal(index) {
      const page = matches[index];
      if (page !== undefined) goTo(page);
    },
    clear() {
      matches = [];
    },
  };
  const finder = createFindBar(tb.extra, target);
  if (hasText) {
    tb.button('', 'Find in document (Ctrl+F)', () => finder.toggle(), 'search');
    tb.separator();
  }
  const onKey = (ev: KeyboardEvent) => {
    if (hasText && (ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      finder.open();
    }
  };
  document.addEventListener('keydown', onKey);

  addZoom(tb, (z) => {
    zoom = z;
    layout();
    observeAll();
  });

  // ---- start ----
  computeFit();
  layout();
  if (!total) {
    const empty = document.createElement('div');
    empty.className = 'loading';
    empty.textContent = 'This DjVu document has no pages.';
    list.appendChild(empty);
  }
  updateInfo();
  observeAll();

  /** Every page drawn at print resolution, as images in static HTML (the view only keeps the pages near the viewport). */
  async function printHtml(): Promise<string> {
    const n = Math.min(total, MAX_PRINT_PAGES);
    const canvas = document.createElement('canvas');
    let out = total > n ? `<p class="print-title">The first ${n} of ${total} pages</p>` : '';
    try {
      for (let i = 0; i < n && !disposed; i++) {
        reportStatus(`Preparing page ${i + 1} of ${n} for printing`);
        const p = pages[i]!;
        const style = `width:${(p.width / Math.max(1, p.dpi)).toFixed(2)}in;max-width:100%;display:block;margin:0 auto;${i < n - 1 ? 'break-after:page;' : ''}`;
        let src = '';
        try {
          if (render) {
            const res = await render(i, PRINT_DPI);
            canvas.width = res.width;
            canvas.height = res.height;
            canvas.getContext('2d')?.putImageData(new ImageData(res.rgba as Uint8ClampedArray<ArrayBuffer>, res.width, res.height), 0, 0);
            src = canvas.toDataURL('image/jpeg', 0.85);
          }
        } catch {
          // a page that cannot be drawn prints as a note
        }
        out += /^data:image\//.test(src) ? `<img src="${src}" alt="Page ${i + 1}" style="${style}">` : `<p style="${style}">Page ${i + 1} cannot be displayed.</p>`;
      }
    } finally {
      canvas.width = canvas.height = 0;
      if (!disposed) status();
    }
    return out;
  }

  return {
    applyEdit() {},
    printHtml,
    dispose() {
      disposed = true;
      observer?.disconnect();
      if (raf) cancelAnimationFrame(raf);
      scroller.removeEventListener('scroll', onScroll);
      document.removeEventListener('keydown', onKey);
      finder.close();
      side?.dispose();
      for (const b of boxes) {
        b.wanted = false;
        release(b);
      }
      reportStatus('');
    },
  };
}
