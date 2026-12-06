import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist';
import type { ApplyResult, Edit, PdfModel } from '../../shared/model';
import {
  MAX_IMAGE_BASE64,
  applyOp,
  stateFromJson,
  type FieldKind,
  type FieldSpec,
  type FieldValue,
  type PdfOp,
  type PdfState,
  type Rect,
  type ImageSpec,
  type TextSpec,
} from '../../shared/pdf';
import { createFindBar, domFinder } from '../ui/findBar';
import { addZoom, icon, type IconName, type Toolbar } from '../ui/toolbar';
import { patchViewState, viewState } from '../viewState';
import type { EditHandler, View } from './types';

/** Inserted images larger than this (longest side, pixels / file bytes) are reduced. */
const MAX_IMAGE_PX = 2400;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

/** A form control to draw, from an original widget or a field the user added. */
interface Widget {
  id: string;
  name: string;
  kind: 'text' | 'multiline' | 'checkbox' | 'radio' | 'dropdown' | 'listbox' | 'button' | 'signature';
  rect: Rect;
  readOnly: boolean;
  options: string[];
  radioValue?: string;
  fontSize?: number;
  maxLen?: number;
  added: boolean;
  style?: { bold?: boolean; italic?: boolean; color?: string };
}

interface PageRec {
  index: number;
  proxy: PDFPageProxy;
  wrap: HTMLElement;
  canvas: HTMLCanvasElement;
  textLayer: HTMLElement;
  overlay: HTMLElement;
  deletedBar: HTMLElement;
  viewport: PageViewport;
  widgets: Widget[]; // original widgets
  rendered: boolean;
  textDone: boolean;
  task?: { cancel(): void };
}

// ---- signature pad helpers (pure, exported for tests) ----
export interface InkPoint {
  x: number;
  y: number;
}
export interface InkBox {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** Size (CSS pixels) of the signature pad, the pen width and the free margin kept around the ink. */
export const PAD_W = 400;
export const PAD_H = 150;
const PEN = 2.5;
const INK = '#14213d';
/** A signature is placed this many PDF points per pad pixel (so a 250 px wide signature is about 150 pt wide). */
const SIGN_PT_PER_PX = 0.6;

/** Pointer position to pad coordinates, whatever size the pad is displayed at (a zero-size box counts as scale 1). */
export function padPoint(
  ev: { clientX: number; clientY: number },
  rect: { left: number; top: number; width: number; height: number },
  w = PAD_W,
  h = PAD_H,
): InkPoint {
  const kx = rect.width > 0 ? w / rect.width : 1;
  const ky = rect.height > 0 ? h / rect.height : 1;
  return { x: (ev.clientX - rect.left) * kx, y: (ev.clientY - rect.top) * ky };
}

/** The drawn area plus pen radius and margin, rounded outward and kept inside the pad; null when nothing is drawn. */
export function inkBounds(strokes: InkPoint[][], margin = 6, w = PAD_W, h = PAD_H, pen = PEN): InkBox | null {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const s of strokes)
    for (const p of s) {
      x1 = Math.min(x1, p.x);
      y1 = Math.min(y1, p.y);
      x2 = Math.max(x2, p.x);
      y2 = Math.max(y2, p.y);
    }
  if (!Number.isFinite(x1)) return null;
  const pad = pen / 2 + margin;
  const left = Math.max(0, Math.floor(x1 - pad));
  const top = Math.max(0, Math.floor(y1 - pad));
  const right = Math.min(w, Math.ceil(x2 + pad));
  const bottom = Math.min(h, Math.ceil(y2 + pad));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** Smooth strokes: quadratic curves through the midpoints of the sampled points. */
function drawStrokes(ctx: CanvasRenderingContext2D, strokes: InkPoint[][]): void {
  ctx.lineWidth = PEN;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = INK;
  ctx.fillStyle = INK;
  for (const s of strokes) {
    const first = s[0];
    if (!first) continue;
    if (s.length === 1) {
      ctx.beginPath();
      ctx.arc(first.x, first.y, PEN / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(first.x, first.y);
    for (let i = 1; i < s.length - 1; i++) {
      const a = s[i]!;
      const b = s[i + 1]!;
      ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2);
    }
    const last = s[s.length - 1]!;
    ctx.lineTo(last.x, last.y);
    ctx.stroke();
  }
}

/** The last signature of this session (kept in memory only, shared by PDFs opened in this webview). */
let lastSignature: { blob: Blob; density: number } | undefined;

type Placing = 'text' | 'checkbox' | 'dropdown' | 'freetext' | null;

const TEXT_COLORS: [string, string][] = [
  ['Black', '#000000'],
  ['Grey', '#808080'],
  ['Red', '#d32f2f'],
  ['Orange', '#ef6c00'],
  ['Green', '#2e7d32'],
  ['Blue', '#1565c0'],
  ['Purple', '#6a1b9a'],
];

const SIZES: Record<Exclude<Placing, null>, [number, number]> = {
  text: [180, 40],
  checkbox: [16, 16],
  dropdown: [130, 22],
  freetext: [150, 18],
};

/**
 * PDF view. pdf.js (own worker, no network) draws pages and text; form controls are our own HTML
 * elements placed over the widget rectangles. All changes are PdfOps (shared/pdf.ts); the file is
 * written by the worker adapter with pdf-lib.
 */
export function renderPdfView(
  container: HTMLElement,
  model: PdfModel,
  readonly: boolean,
  onEdit: EditHandler,
  tb: Toolbar,
  bytes: Uint8Array,
  pdfWorker: Worker,
  onFatal: (message: string) => void = () => {},
): View {
  container.replaceChildren();
  const state: PdfState = stateFromJson(model.state);
  const initial = new Map<string, FieldValue>();
  const names = new Set<string>();
  const recs: PageRec[] = [];
  let doc: PDFDocumentProxy | undefined;
  let loadingTask: { destroy(): Promise<void> } | undefined;
  let disposed = false;
  let baseScale = 1.25;
  let zoom = 1;
  let designMode = false;
  let designBtn: HTMLButtonElement | undefined;
  const setDesignOn = () => {
    if (!designMode) designBtn?.click();
  };
  let placing: Placing = null;
  let placeButtons: HTMLButtonElement[] = [];
  let selected: string | null = null;
  let currentPage = 0;
  let signBtn!: HTMLButtonElement;
  let signClose: ((refocus: boolean) => void) | undefined;
  const onSignKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && signClose) {
      ev.preventDefault();
      signClose(true);
    }
  };
  let textGen = 0;
  let nextId = 1;
  for (const k of [...state.added.keys(), ...state.texts.keys(), ...state.images.keys()]) nextId = Math.max(nextId, (Number(k.slice(1)) || 0) + 1);

  const scroller = document.createElement('div');
  scroller.className = 'pdf-scroll';
  const pagesEl = document.createElement('div');
  pagesEl.className = 'pdf-pages';
  const panel = document.createElement('div');
  panel.className = 'pdf-panel';
  panel.hidden = true;
  const status = document.createElement('div');
  status.className = 'loading';
  status.textContent = 'Loading PDF…';
  scroller.append(pagesEl);
  const body = document.createElement('div');
  body.className = 'pdf-body';
  const side = document.createElement('aside');
  side.className = 'pdf-side';
  side.setAttribute('aria-label', 'Pages sidebar');
  side.hidden = true;
  body.append(side, scroller);
  container.append(panel, body, status);

  const emit = (op: PdfOp) => onEdit({ kind: 'pdf', op });
  const scale = () => baseScale * zoom;
  const current = (name: string): FieldValue => state.values.get(name) ?? initial.get(name) ?? '';
  const rectOf = (id: string, fallback: Rect): Rect => state.rects.get(id) ?? fallback;

  // ---- toolbar ----
  const sidebarBtn = tb.toggle('', 'Pages sidebar', (on) => setSidebar(on), 'sidebar');
  const finder = createFindBar(tb.extra, domFinder(pagesEl));
  tb.button('', 'Find in document (Ctrl+F)', () => finder.toggle(), 'search');
  tb.separator();
  // page navigator: ‹ [ 3 ] / 12 ›
  const nav = document.createElement('span');
  nav.className = 'tb-group pager';
  const prev = tb.button('', 'Previous page', () => goTo(currentPage - 1), 'chevronLeft');
  const pageInput = document.createElement('input');
  pageInput.className = 'page-input';
  pageInput.inputMode = 'numeric';
  pageInput.setAttribute('aria-label', 'Page number');
  pageInput.value = '1';
  const pageTotal = document.createElement('span');
  pageTotal.className = 'page-total';
  const next = tb.button('', 'Next page', () => goTo(currentPage + 1), 'chevronRight');
  prev.before(nav);
  nav.append(prev, pageInput, pageTotal, next);
  pageInput.addEventListener('focus', () => pageInput.select());
  pageInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      const n = Number.parseInt(pageInput.value, 10);
      if (Number.isFinite(n)) goTo(n - 1);
      pageInput.blur();
    } else if (ev.key === 'Escape') pageInput.blur();
  });
  pageInput.addEventListener('blur', () => updateInfo());
  tb.separator();
  addZoom(tb, (z) => {
    zoom = z;
    layoutAll();
  });
  if (!readonly) {
    tb.separator();
    const design = (designBtn = tb.toggle('Edit form', 'Design mode: select, move, resize and delete fields (Esc to cancel placing)', (on) => setDesign(on), 'edit'));
    design.classList.add('accent');
    const addGroup = document.createElement('span');
    addGroup.className = 'tb-group add-group';
    const place = (label: string, title: string, kind: Exclude<Placing, null>, ic: IconName) => {
      const b = tb.button(label, title, () => {
        placing = placing === kind ? null : kind;
        if (placing && !designMode) design.click();
        scroller.classList.toggle('placing', !!placing);
        markPlacing();
        updateInfo();
      }, ic);
      b.dataset['kind'] = kind;
      addGroup.appendChild(b);
      return b;
    };
    tb.el.querySelector('.toolbar-row')!.appendChild(addGroup);
    placeButtons = [
      place('Text field', 'Add a text field — then click on the page', 'text', 'textField'),
      place('Checkbox', 'Add a checkbox — then click on the page', 'checkbox', 'checkbox'),
      place('Dropdown', 'Add a dropdown list — then click on the page', 'dropdown', 'dropdown'),
      place('Text', 'Add fixed text, printed into the page — then click on the page', 'freetext', 'text'),
    ];
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = 'image/png,image/jpeg';
    picker.hidden = true;
    container.appendChild(picker);
    picker.addEventListener('change', () => {
      const f = picker.files?.[0];
      picker.value = '';
      if (f) void insertImage(f);
    });
    const imgBtn = tb.button('Image', 'Insert a PNG or JPEG image on the current page (you can also paste one)', () => picker.click(), 'image');
    addGroup.appendChild(imgBtn);
    addGroup.appendChild(createSignPad());
    tb.spacer();
    tb.button('', 'Rotate current page 90°', () => {
      const old = state.rotations.get(currentPage) ?? 0;
      emit({ op: 'setRotation', page: currentPage, deg: (old + 90) % 360, old });
    }, 'rotate');
    tb.button('', 'Delete current page (restorable until saved)', () => {
      if (state.deletedPages.size + 1 >= recs.length) return;
      emit({ op: 'deletePage', page: currentPage });
    }, 'trash');
  }
  const info = tb.info();
  info.classList.add('hint');

  function markPlacing(): void {
    for (const b of placeButtons) b.setAttribute('aria-pressed', String(b.dataset['kind'] === placing));
  }

  function setDesign(on: boolean): void {
    designMode = on;
    scroller.classList.toggle('design', on);
    if (!on) {
      placing = null;
      scroller.classList.remove('placing');
      markPlacing();
      select(null);
    }
    updateInfo();
    for (const r of recs) buildOverlay(r);
  }

  // ---- loading ----
  const observer =
    typeof IntersectionObserver === 'undefined'
      ? undefined
      : new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              if (!e.isIntersecting) continue;
              const rec = recs[Number((e.target as HTMLElement).dataset['page'])];
              if (rec) void renderPage(rec);
            }
          },
          { root: scroller, rootMargin: '800px 0px' },
        );

  void (async () => {
    try {
      pdfjs.GlobalWorkerOptions.workerPort = pdfWorker;
      const task = pdfjs.getDocument({
        data: bytes,
        useWorkerFetch: false,
        disableAutoFetch: true,
        enableXfa: false,
        useSystemFonts: true,
      });
      loadingTask = task;
      doc = await task.promise;
      if (disposed) return;
      const first = await doc.getPage(1);
      const fit = (scroller.clientWidth - 40) / first.getViewport({ scale: 1 }).width;
      if (Number.isFinite(fit) && fit > 0.3) baseScale = Math.min(2, Math.max(1, fit));
      for (let i = 0; i < doc.numPages; i++) {
        const proxy = i === 0 ? first : await doc.getPage(i + 1);
        if (disposed) return;
        const rec = createPage(i, proxy);
        recs.push(rec);
        pagesEl.appendChild(rec.wrap);
        const annots = await proxy.getAnnotations({ intent: 'display' });
        rec.widgets = annots.filter((a) => a.subtype === 'Widget').map((a) => toWidget(a, i));
        for (const w of rec.widgets) {
          names.add(w.name);
          if (!initial.has(w.name) && w.kind !== 'radio') initial.set(w.name, w.kind === 'checkbox' ? w.radioValue === 'on' : String(w.options[0] ?? ''));
        }
        layoutPage(rec);
        buildOverlay(rec);
        observer?.observe(rec.wrap);
      }
      status.remove();
      buildThumbs();
      void buildOutline();
      updateInfo();
      void buildAllText();
    } catch (err) {
      status.className = 'error';
      const msg = err instanceof Error ? err.message : String(err);
      status.textContent = `Cannot display this PDF: ${msg}`;
      onFatal(`Cannot display this PDF: ${msg}`);
    }
  })();

  /** Reads a pdf.js widget annotation into our own description. */
  function toWidget(a: Record<string, unknown>, _page: number): Widget {
    const type = a['fieldType'];
    const opts = (Array.isArray(a['options']) ? a['options'] : []) as { exportValue?: string; displayValue?: string }[];
    const options = opts.map((o) => String(o.displayValue ?? o.exportValue ?? ''));
    const val = Array.isArray(a['fieldValue']) ? String((a['fieldValue'] as unknown[])[0] ?? '') : String(a['fieldValue'] ?? '');
    const da = a['defaultAppearanceData'] as { fontSize?: number } | undefined;
    const w: Widget = {
      id: String(a['id']),
      name: String(a['fieldName'] ?? ''),
      kind: 'text',
      rect: a['rect'] as Rect,
      readOnly: Boolean(a['readOnly']),
      options,
      fontSize: da?.fontSize && da.fontSize > 0 ? da.fontSize : undefined,
      maxLen: typeof a['maxLen'] === 'number' ? (a['maxLen'] as number) : undefined,
      added: false,
    };
    if (type === 'Tx') {
      w.kind = a['multiLine'] ? 'multiline' : 'text';
      initial.set(w.name, val);
    } else if (type === 'Btn') {
      if (a['pushButton']) w.kind = 'button';
      else if (a['radioButton']) {
        w.kind = 'radio';
        w.radioValue = String(a['buttonValue'] ?? '');
        if (!initial.has(w.name)) initial.set(w.name, val === 'Off' ? '' : val);
      } else {
        w.kind = 'checkbox';
        const exp = String(a['exportValue'] ?? 'Yes');
        w.radioValue = val && val !== 'Off' && (val === exp || val === 'true' || val === 'Yes' || val === 'On' || val.length > 0) ? 'on' : 'off';
        initial.set(w.name, w.radioValue === 'on');
      }
    } else if (type === 'Ch') {
      w.kind = a['combo'] ? 'dropdown' : 'listbox';
      const idx = opts.findIndex((o) => o.exportValue === val || o.displayValue === val);
      initial.set(w.name, idx >= 0 ? options[idx]! : val);
    } else if (type === 'Sig') {
      w.kind = 'signature';
    }
    return w;
  }

  // ---- pages ----
  function createPage(index: number, proxy: PDFPageProxy): PageRec {
    const wrap = document.createElement('section');
    wrap.className = 'pdf-page';
    wrap.dataset['page'] = String(index);
    wrap.setAttribute('aria-label', `Page ${index + 1}`);
    const canvas = document.createElement('canvas');
    const textLayer = document.createElement('div');
    textLayer.className = 'textLayer';
    const overlay = document.createElement('div');
    overlay.className = 'pdf-overlay';
    const deletedBar = document.createElement('div');
    deletedBar.className = 'pdf-deleted';
    deletedBar.hidden = true;
    wrap.append(canvas, textLayer, overlay, deletedBar);
    const rec: PageRec = {
      index,
      proxy,
      wrap,
      canvas,
      textLayer,
      overlay,
      deletedBar,
      viewport: proxy.getViewport({ scale: 1 }),
      widgets: [],
      rendered: false,
      textDone: false,
    };
    overlay.addEventListener('pointerdown', (ev) => onPlace(rec, ev));
    return rec;
  }

  function layoutPage(rec: PageRec): void {
    const rotation = (rec.proxy.rotate + (state.rotations.get(rec.index) ?? 0)) % 360;
    rec.viewport = rec.proxy.getViewport({ scale: scale(), rotation });
    const { width, height } = rec.viewport;
    rec.wrap.style.width = `${Math.floor(width)}px`;
    rec.wrap.style.height = `${Math.floor(height)}px`;
    rec.wrap.style.setProperty('--total-scale-factor', String(scale()));
    rec.task?.cancel();
    rec.rendered = false;
    rec.textDone = false;
    rec.textLayer.replaceChildren();
    const deleted = state.deletedPages.has(rec.index);
    rec.wrap.classList.toggle('deleted', deleted);
    rec.deletedBar.hidden = !deleted;
    if (deleted) {
      rec.deletedBar.replaceChildren();
      const t = document.createElement('span');
      t.textContent = `Page ${rec.index + 1} will be removed when you save. `;
      rec.deletedBar.appendChild(t);
      if (!readonly) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'Restore';
        b.addEventListener('click', () => emit({ op: 'restorePage', page: rec.index }));
        rec.deletedBar.appendChild(b);
      }
    }
  }

  function layoutAll(): void {
    for (const r of recs) {
      layoutPage(r);
      buildOverlay(r);
    }
    renderVisible();
    void buildAllText();
  }

  function renderVisible(): void {
    const box = scroller.getBoundingClientRect();
    for (const r of recs) {
      const b = r.wrap.getBoundingClientRect();
      if (b.bottom > box.top - 800 && b.top < box.bottom + 800) void renderPage(r);
    }
  }

  async function renderPage(rec: PageRec): Promise<void> {
    if (rec.rendered || state.deletedPages.has(rec.index)) return;
    rec.rendered = true;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const vp = rec.viewport;
    rec.canvas.width = Math.floor(vp.width * dpr);
    rec.canvas.height = Math.floor(vp.height * dpr);
    rec.canvas.style.width = `${Math.floor(vp.width)}px`;
    rec.canvas.style.height = `${Math.floor(vp.height)}px`;
    try {
      const task = rec.proxy.render({
        canvas: rec.canvas,
        viewport: vp,
        transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
        annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS, // form widgets are drawn by our overlay
      });
      rec.task = task;
      await task.promise;
    } catch {
      rec.rendered = false; // cancelled by a re-layout
      return;
    }
    await buildText(rec);
  }

  async function buildText(rec: PageRec): Promise<void> {
    if (rec.textDone || state.deletedPages.has(rec.index)) return;
    rec.textDone = true;
    try {
      rec.textLayer.replaceChildren();
      const layer = new pdfjs.TextLayer({
        textContentSource: rec.proxy.streamTextContent(),
        container: rec.textLayer,
        viewport: rec.viewport,
      });
      await layer.render();
    } catch {
      rec.textDone = false;
    }
  }

  /** Builds the text layers of all pages in the background so that Find covers the whole document. */
  async function buildAllText(): Promise<void> {
    const gen = ++textGen;
    for (const r of recs) {
      if (disposed || gen !== textGen) return;
      await buildText(r);
    }
  }

  function goTo(i: number): void {
    const r = recs[Math.max(0, Math.min(recs.length - 1, i))];
    if (!r) return;
    currentPage = r.index;
    r.wrap.scrollIntoView?.({ block: 'start' });
    updateInfo();
  }

  function updateInfo(): void {
    const total = recs.length;
    if (document.activeElement !== pageInput) pageInput.value = total ? String(currentPage + 1) : '–';
    pageInput.style.width = `${Math.max(2, String(total).length) + 1}ch`;
    pageTotal.textContent = `/ ${total || '–'}`;
    prev.disabled = currentPage <= 0;
    next.disabled = currentPage >= total - 1;
    markCurrentThumb();
    info.textContent = placing
      ? 'Click on the page to place it · Esc to cancel'
      : designMode
        ? 'Click a field to select · drag to move · corner to resize · Del to remove'
        : '';
  }

  let raf = 0;
  scroller.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const mid = scroller.getBoundingClientRect().top + scroller.clientHeight / 3;
      let best = currentPage;
      for (const r of recs) {
        const b = r.wrap.getBoundingClientRect();
        if (b.top <= mid) best = r.index;
        else break;
      }
      if (best !== currentPage) {
        currentPage = best;
        updateInfo();
      }
    });
  });

  // ---- pages sidebar: thumbnails (drawn lazily) and bookmarks ----
  interface Thumb {
    btn: HTMLButtonElement;
    canvas: HTMLCanvasElement;
    label: HTMLElement;
    rendered: boolean;
    visible: boolean;
    task?: { cancel(): void };
  }
  const THUMB_W = 120;
  const thumbs: Thumb[] = [];
  const tabs = document.createElement('div');
  tabs.className = 'pdf-side-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.hidden = true;
  const thumbList = document.createElement('div');
  thumbList.className = 'pdf-thumbs';
  const outlineEl = document.createElement('div');
  outlineEl.className = 'pdf-outline';
  outlineEl.hidden = true;
  side.append(tabs, thumbList, outlineEl);
  let markedThumb = -1;

  const thumbObserver =
    typeof IntersectionObserver === 'undefined'
      ? undefined
      : new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              const i = Number((e.target as HTMLElement).dataset['page']);
              const t = thumbs[i];
              if (!t) continue;
              t.visible = e.isIntersecting;
              if (e.isIntersecting) void renderThumb(i);
              else releaseThumb(t);
            }
          },
          { root: thumbList, rootMargin: '300px 0px' },
        );

  function setSidebar(on: boolean): void {
    side.hidden = !on;
    sidebarBtn.setAttribute(sidebarBtn.hasAttribute('aria-checked') ? 'aria-checked' : 'aria-pressed', String(on));
    patchViewState({ pdfSidebar: on });
    if (on) markCurrentThumb(true);
  }
  if (viewState().pdfSidebar === true) {
    side.hidden = false;
    sidebarBtn.setAttribute('aria-pressed', 'true');
  }
  side.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      setSidebar(false);
      sidebarBtn.focus();
    } else if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && ev.target instanceof HTMLButtonElement && ev.target.classList.contains('pdf-thumb')) {
      const sib = ev.key === 'ArrowDown' ? ev.target.nextElementSibling : ev.target.previousElementSibling;
      if (sib instanceof HTMLElement) {
        ev.preventDefault();
        sib.focus();
      }
    }
  });

  function buildThumbs(): void {
    thumbList.replaceChildren();
    thumbs.length = 0;
    for (const rec of recs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pdf-thumb';
      btn.dataset['page'] = String(rec.index);
      const box = document.createElement('span');
      box.className = 'pdf-thumb-box';
      const canvas = document.createElement('canvas');
      box.appendChild(canvas);
      const label = document.createElement('span');
      label.className = 'pdf-thumb-label';
      btn.append(box, label);
      btn.addEventListener('click', () => goTo(rec.index));
      thumbList.appendChild(btn);
      thumbs.push({ btn, canvas, label, rendered: false, visible: false });
      layoutThumb(rec.index);
      thumbObserver?.observe(btn);
    }
  }

  /** Size, label and deleted state of one thumbnail; redraws it when it is on screen (rotation, delete, undo). */
  function layoutThumb(i: number): void {
    const t = thumbs[i];
    const rec = recs[i];
    if (!t || !rec) return;
    const rotation = (rec.proxy.rotate + (state.rotations.get(i) ?? 0)) % 360;
    const vp = rec.proxy.getViewport({ scale: 1, rotation });
    const k = THUMB_W / (vp.width || THUMB_W);
    t.canvas.style.width = `${Math.round(vp.width * k)}px`;
    t.canvas.style.height = `${Math.round(vp.height * k)}px`;
    const deleted = state.deletedPages.has(i);
    t.btn.classList.toggle('deleted', deleted);
    t.label.textContent = deleted ? `${i + 1} · deleted` : String(i + 1);
    t.btn.setAttribute('aria-label', deleted ? `Page ${i + 1} (deleted)` : `Page ${i + 1}`);
    t.task?.cancel();
    t.rendered = false;
    if (t.visible) void renderThumb(i);
  }

  async function renderThumb(i: number): Promise<void> {
    const t = thumbs[i];
    const rec = recs[i];
    if (!t || !rec || t.rendered || disposed) return;
    t.rendered = true;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rotation = (rec.proxy.rotate + (state.rotations.get(i) ?? 0)) % 360;
    const base = rec.proxy.getViewport({ scale: 1, rotation });
    const vp = rec.proxy.getViewport({ scale: (THUMB_W / (base.width || THUMB_W)) * dpr, rotation });
    t.canvas.width = Math.max(1, Math.floor(vp.width));
    t.canvas.height = Math.max(1, Math.floor(vp.height));
    try {
      const task = rec.proxy.render({
        canvas: t.canvas,
        viewport: vp,
        annotationMode: pdfjs.AnnotationMode.DISABLE,
      });
      t.task = task;
      await task.promise;
    } catch {
      t.rendered = false; // cancelled by a re-layout
    }
  }

  /** Far out of view: free the pixels; the thumbnail is drawn again when it comes back. */
  function releaseThumb(t: Thumb): void {
    t.task?.cancel();
    t.rendered = false;
    t.canvas.width = 0;
    t.canvas.height = 0;
  }

  function markCurrentThumb(reveal = false): void {
    if (markedThumb === currentPage && !reveal) return;
    thumbs[markedThumb]?.btn.classList.remove('current');
    thumbs[markedThumb]?.btn.removeAttribute('aria-current');
    markedThumb = currentPage;
    const t = thumbs[currentPage];
    if (!t) return;
    t.btn.classList.add('current');
    t.btn.setAttribute('aria-current', 'page');
    if (!side.hidden && !thumbList.hidden) t.btn.scrollIntoView?.({ block: 'nearest' });
    for (const b of outlineEl.querySelectorAll('[aria-current]')) b.removeAttribute('aria-current');
  }

  interface OutlineItem {
    title?: string;
    dest?: string | unknown[] | null;
    items?: OutlineItem[];
  }

  async function goToDest(dest: string | unknown[] | null | undefined): Promise<void> {
    if (!doc || dest == null) return;
    try {
      const d = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      const target = Array.isArray(d) ? d[0] : null;
      if (target == null) return;
      const idx = typeof target === 'object' ? await doc.getPageIndex(target as Parameters<PDFDocumentProxy['getPageIndex']>[0]) : Number(target);
      if (Number.isFinite(idx)) goTo(idx);
    } catch {
      // a destination that cannot be resolved is ignored
    }
  }

  async function buildOutline(): Promise<void> {
    let items: OutlineItem[] | null = null;
    try {
      items = (await doc?.getOutline()) as OutlineItem[] | null;
    } catch {
      items = null;
    }
    if (disposed || !items?.length) return;
    let budget = 2000;
    const list = (nodes: OutlineItem[], depth: number): HTMLUListElement => {
      const ul = document.createElement('ul');
      for (const n of nodes) {
        if (budget-- <= 0 || depth > 8) break;
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = n.title?.trim() || '(untitled)';
        b.title = b.textContent;
        b.disabled = n.dest == null;
        b.addEventListener('click', () => void goToDest(n.dest));
        li.appendChild(b);
        if (n.items?.length) li.appendChild(list(n.items, depth + 1));
        ul.appendChild(li);
      }
      return ul;
    };
    outlineEl.replaceChildren(list(items, 0));
    const tabBtns = (['Pages', 'Outline'] as const).map((name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.textContent = name;
      b.addEventListener('click', () => select(name === 'Pages'));
      return b;
    });
    const select = (pages: boolean) => {
      thumbList.hidden = !pages;
      outlineEl.hidden = pages;
      tabBtns[0]!.setAttribute('aria-selected', String(pages));
      tabBtns[1]!.setAttribute('aria-selected', String(!pages));
    };
    tabs.replaceChildren(...tabBtns);
    tabs.hidden = false;
    select(true);
  }

  // ---- sign: draw a signature, place it like an inserted image (not a digital signature) ----
  function createSignPad(): HTMLButtonElement {
    const pad = document.createElement('div');
    pad.className = 'sign-pad';
    pad.hidden = true;
    pad.setAttribute('role', 'group');
    pad.setAttribute('aria-label', 'Signature pad');
    const canvas = document.createElement('canvas');
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', 'Signature pad: draw with the mouse, a pen or a finger');
    canvas.style.width = `${PAD_W}px`;
    canvas.style.height = `${PAD_H}px`;
    const actions = document.createElement('div');
    actions.className = 'sign-actions';
    const mk = (text: string, title: string, fn: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tb-btn';
      b.textContent = text;
      b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    const placeBtn = mk('Place', 'Place the signature on the current page', () => void place());
    const lastBtn = mk('Use last signature', 'Place the signature you drew before in this session', () => {
      if (!lastSignature) return;
      void insertImage(lastSignature.blob, lastSignature.density);
      close(true);
    });
    const clearBtn = mk('Clear', 'Erase the pad', () => {
      strokes = [];
      redraw();
    });
    const cancelBtn = mk('Cancel', 'Close the pad (Esc)', () => close(true));
    const hint = document.createElement('span');
    hint.className = 'sign-hint';
    hint.textContent = 'An image, not a digital signature.';
    actions.append(placeBtn, clearBtn, cancelBtn, lastBtn, hint);
    pad.append(canvas, actions);
    tb.extra.appendChild(pad);

    let strokes: InkPoint[][] = [];
    let drawing: InkPoint[] | null = null;
    let ctx: CanvasRenderingContext2D | null = null;
    const dpr = () => Math.min(3, window.devicePixelRatio || 1);

    function setup(): void {
      const d = dpr();
      canvas.width = Math.round(PAD_W * d);
      canvas.height = Math.round(PAD_H * d);
      try {
        ctx = canvas.getContext('2d');
      } catch {
        ctx = null;
      }
      ctx?.setTransform(d, 0, 0, d, 0, 0);
    }
    function redraw(): void {
      placeBtn.disabled = strokes.length === 0;
      if (!ctx) return;
      ctx.clearRect(0, 0, PAD_W, PAD_H);
      drawStrokes(ctx, drawing ? [...strokes, drawing] : strokes);
    }
    function close(refocus: boolean): void {
      pad.hidden = true;
      drawing = null;
      signClose = undefined;
      signBtn.setAttribute('aria-pressed', 'false');
      if (refocus) signBtn.focus();
    }
    function open(): void {
      strokes = [];
      drawing = null;
      setup();
      redraw();
      lastBtn.hidden = !lastSignature;
      pad.hidden = false;
      signBtn.setAttribute('aria-pressed', 'true');
      signClose = close;
      canvas.focus();
    }

    const at = (ev: PointerEvent) => padPoint(ev, canvas.getBoundingClientRect());
    canvas.addEventListener('pointerdown', (ev) => {
      if (ev.button > 0 || drawing) return;
      ev.preventDefault();
      try {
        canvas.setPointerCapture?.(ev.pointerId);
      } catch {
        // synthetic events have no active pointer
      }
      drawing = [at(ev)];
      redraw();
    });
    canvas.addEventListener('pointermove', (ev) => {
      if (!drawing) return;
      drawing.push(at(ev));
      redraw();
    });
    const end = () => {
      if (!drawing) return;
      strokes.push(drawing);
      drawing = null;
      redraw();
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);

    async function place(): Promise<void> {
      const box = inkBounds(strokes);
      if (!box || !ctx) return;
      const d = dpr();
      const out = document.createElement('canvas');
      out.width = Math.max(1, Math.round(box.w * d));
      out.height = Math.max(1, Math.round(box.h * d));
      const octx = out.getContext('2d');
      if (!octx) return;
      octx.drawImage(canvas, box.x * d, box.y * d, box.w * d, box.h * d, 0, 0, out.width, out.height);
      const blob = await new Promise<Blob | null>((res) => out.toBlob(res, 'image/png'));
      if (!blob) return;
      lastSignature = { blob, density: d / SIGN_PT_PER_PX };
      close(true);
      await insertImage(blob, lastSignature.density);
    }

    document.addEventListener('keydown', onSignKey);
    signBtn = tb.button('Sign', 'Draw a signature and place it on the page (an image, not a digital signature)', () => (pad.hidden ? open() : close(true)), 'signature');
    signBtn.setAttribute('aria-pressed', 'false');
    return signBtn;
  }
  // ---- overlays: form controls, added fields, text boxes ----
  function placeEl(el: HTMLElement, rec: PageRec, rect: Rect): void {
    const [x1, y1] = rec.viewport.convertToViewportPoint(rect[0], rect[1]) as [number, number];
    const [x2, y2] = rec.viewport.convertToViewportPoint(rect[2], rect[3]) as [number, number];
    el.style.left = `${Math.min(x1, x2)}px`;
    el.style.top = `${Math.min(y1, y2)}px`;
    el.style.width = `${Math.abs(x2 - x1)}px`;
    el.style.height = `${Math.abs(y2 - y1)}px`;
  }

  function widgetsOf(rec: PageRec): Widget[] {
    const list = rec.widgets.filter((w) => !state.removed.has(w.id)).map((w) => ({ ...w, rect: rectOf(w.id, w.rect) }));
    for (const s of state.added.values()) {
      if (s.page !== rec.index) continue;
      names.add(s.name);
      list.push({
        id: s.id,
        name: s.name,
        kind: s.kind === 'text' ? (s.multiline ? 'multiline' : 'text') : s.kind,
        rect: rectOf(s.id, s.rect),
        readOnly: false,
        options: s.options ?? [],
        added: true,
        ...(s.size ? { fontSize: s.size } : {}),
        style: s,
      });
    }
    return list;
  }

  function buildOverlay(rec: PageRec): void {
    rec.overlay.replaceChildren();
    if (state.deletedPages.has(rec.index)) return;
    for (const w of widgetsOf(rec)) rec.overlay.appendChild(makeWidget(rec, w));
    for (const im of state.images.values()) if (im.page === rec.index) rec.overlay.appendChild(makeImageBox(rec, im));
    for (const t of state.texts.values()) if (t.page === rec.index) rec.overlay.appendChild(makeTextBox(rec, t));
  }

  function makeImageBox(rec: PageRec, im: ImageSpec): HTMLElement {
    const box = document.createElement('div');
    box.className = 'pdf-w pdf-image';
    box.dataset['id'] = im.id;
    placeEl(box, rec, rectOf(im.id, im.rect));
    const img = document.createElement('img');
    img.src = `data:${im.mime};base64,${im.data}`;
    img.alt = 'Image';
    img.draggable = false;
    box.appendChild(img);
    if (!readonly) {
      box.addEventListener('pointerdown', (ev) => {
        if (!designMode) setDesignOn();
        onDesignDown(rec, im.id, box, ev, false, true);
      });
      const h = document.createElement('span');
      h.className = 'pdf-handle';
      h.title = 'Drag to resize (Shift: free aspect ratio)';
      h.addEventListener('pointerdown', (ev) => {
        if (!designMode) setDesignOn();
        onDesignDown(rec, im.id, box, ev, true, true);
      });
      box.appendChild(h);
      if (selected === im.id) box.classList.add('selected');
    }
    return box;
  }

  /** Reads a PNG/JPEG (other types are converted to PNG) and places it on the current page. */
  async function insertImage(blob: Blob, density = 1): Promise<void> {
    if (readonly) return;
    let mime: ImageSpec['mime'] = blob.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    let bmp: ImageBitmap;
    try {
      bmp = await createImageBitmap(blob);
    } catch {
      onFatal('The image could not be read.');
      return;
    }
    // The image travels in every undo step, mirrored editor and hot-exit backup, so keep it small:
    // other formats, more than MAX_IMAGE_PX on a side or more than MAX_IMAGE_BYTES are re-encoded.
    let data: Blob = blob;
    const big = Math.max(bmp.width, bmp.height) > MAX_IMAGE_PX;
    if ((blob.type !== 'image/png' && blob.type !== 'image/jpeg') || big || blob.size > MAX_IMAGE_BYTES) {
      const k = Math.min(1, MAX_IMAGE_PX / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.width * k));
      c.height = Math.max(1, Math.round(bmp.height * k));
      const ctx = c.getContext('2d')!;
      const encode = (type: string, q?: number) =>
        new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('convert'))), type, q));
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      // PNG keeps transparency; a photo that is still too large as PNG becomes JPEG on white.
      data = mime === 'image/jpeg' ? await encode('image/jpeg', 0.88) : await encode('image/png');
      if (data.size > MAX_IMAGE_BYTES && mime === 'image/png') {
        ctx.globalCompositeOperation = 'destination-over';
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, c.width, c.height);
        data = await encode('image/jpeg', 0.88);
        mime = 'image/jpeg';
      }
      if (data.size > MAX_IMAGE_BYTES) data = await encode('image/jpeg', 0.7);
    }
    const buf = new Uint8Array(await data.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const b64 = btoa(bin);
    if (b64.length > MAX_IMAGE_BASE64) {
      onFatal('The image is too large to insert, even after reducing it.');
      return;
    }
    const rec = recs.find((r) => r.index === currentPage) ?? recs[0];
    if (!rec) return;
    const pw = rec.viewport.width / scale();
    const ph = rec.viewport.height / scale();
    // `density`: image pixels per PDF point (1 for pictures; a signature is drawn at screen resolution)
    const iw = bmp.width / density;
    const ih = bmp.height / density;
    const k = Math.min(1, (pw * 0.5) / iw, (ph * 0.5) / ih);
    const w = iw * k;
    const h = ih * k;
    // centre of the visible part of the page, in PDF space
    const pb = rec.overlay.getBoundingClientRect();
    const sb = scroller.getBoundingClientRect();
    const cy = Math.min(Math.max((Math.max(pb.top, sb.top) + Math.min(pb.bottom, sb.bottom)) / 2 - pb.top, 0), pb.height);
    const [cx0, cy0] = rec.viewport.convertToPdfPoint(pb.width / 2, cy) as [number, number];
    const id = `i${nextId++}`;
    if (!designMode) setDesignOn();
    emit({ op: 'addImage', spec: { id, page: rec.index, rect: [cx0 - w / 2, cy0 - h / 2, cx0 + w / 2, cy0 + h / 2], mime, data: b64 } });
    select(id);
  }

  const onPaste = (ev: ClipboardEvent) => {
    if (readonly) return;
    const t = ev.target as HTMLElement | null;
    if (t?.closest?.('input, textarea, [contenteditable]')) return;
    const file = Array.from(ev.clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'));
    if (!file) return;
    ev.preventDefault();
    void insertImage(file);
  };
  document.addEventListener('paste', onPaste);

  function makeWidget(rec: PageRec, w: Widget): HTMLElement {
    const box = document.createElement('div');
    box.className = `pdf-w pdf-${w.kind}`;
    box.dataset['id'] = w.id;
    box.dataset['name'] = w.name;
    placeEl(box, rec, w.rect);
    const ro = readonly || w.readOnly;
    const fontPx = (w.fontSize ?? 0) > 0 ? (w.fontSize as number) * scale() : Math.max(9, Math.min(16, Math.abs(box.offsetHeight || 20) * 0.6));
    const label = `${w.name}`;
    let ctl: HTMLElement;
    switch (w.kind) {
      case 'text':
      case 'multiline': {
        const el: HTMLInputElement | HTMLTextAreaElement = w.kind === 'multiline' ? document.createElement('textarea') : document.createElement('input');
        if (el instanceof HTMLInputElement) el.type = 'text';
        el.value = String(current(w.name));
        if (w.maxLen) el.maxLength = w.maxLen;
        el.spellcheck = false;
        el.readOnly = ro;
        el.style.fontSize = `${w.added && w.fontSize ? fontPx : Math.min(fontPx, 40)}px`;
        if (w.style?.bold) el.style.fontWeight = 'bold';
        if (w.style?.italic) el.style.fontStyle = 'italic';
        if (w.style?.color) el.style.color = w.style.color;
        el.addEventListener('change', () => commitValue(w.name, el.value));
        (el as HTMLElement).addEventListener('keydown', (ev: KeyboardEvent) => {
          if (ev.key === 'Escape') {
            el.value = String(current(w.name));
            el.blur();
          } else if (ev.key === 'Enter' && w.kind === 'text') {
            ev.preventDefault();
            const spec = state.added.get(w.id);
            // Shift+Enter in a field added here turns it into a multi-line field and keeps the new line.
            if (ev.shiftKey && spec && !ro) {
              const pos = el.selectionStart ?? el.value.length;
              const value = `${el.value.slice(0, pos)}\n${el.value.slice(el.selectionEnd ?? pos)}`;
              setMultiline(spec, true);
              commitValue(w.name, value);
              const next = pagesEl.querySelector<HTMLTextAreaElement>(`.pdf-w[data-id="${CSS.escape(w.id)}"] > textarea`);
              next?.focus();
              next?.setSelectionRange(pos + 1, pos + 1);
            } else el.blur();
          }
        });
        ctl = el;
        break;
      }
      case 'checkbox': {
        const el = document.createElement('input');
        el.type = 'checkbox';
        el.checked = current(w.name) === true;
        el.disabled = ro;
        el.addEventListener('change', () => commitValue(w.name, el.checked));
        ctl = el;
        break;
      }
      case 'radio': {
        const el = document.createElement('input');
        el.type = 'radio';
        el.checked = current(w.name) === w.radioValue;
        el.disabled = ro;
        el.addEventListener('change', () => el.checked && commitValue(w.name, w.radioValue ?? ''));
        ctl = el;
        break;
      }
      case 'dropdown':
      case 'listbox': {
        const el = document.createElement('select');
        if (w.kind === 'listbox') el.size = Math.max(2, Math.min(w.options.length, 6));
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = '';
        if (w.kind === 'dropdown') el.appendChild(blank);
        for (const o of w.options) {
          const opt = document.createElement('option');
          opt.value = o;
          opt.textContent = o;
          el.appendChild(opt);
        }
        el.value = String(current(w.name));
        el.disabled = ro;
        el.style.fontSize = `${Math.min(fontPx, 40)}px`;
        el.addEventListener('change', () => commitValue(w.name, el.value));
        ctl = el;
        break;
      }
      case 'button':
      case 'signature': {
        const el = document.createElement('div');
        el.className = 'pdf-static';
        el.textContent = w.kind === 'signature' ? 'Signature' : '';
        ctl = el;
        break;
      }
    }
    ctl.setAttribute('aria-label', label);
    ctl.title = label;
    box.appendChild(ctl);
    if (!readonly) {
      box.addEventListener('pointerdown', (ev) => onDesignDown(rec, w.id, box, ev));
      if (selected === w.id) box.classList.add('selected');
      const h = document.createElement('span');
      h.className = 'pdf-handle';
      h.addEventListener('pointerdown', (ev) => onDesignDown(rec, w.id, box, ev, true));
      box.appendChild(h);
    }
    return box;
  }

  function makeTextBox(rec: PageRec, t: TextSpec): HTMLElement {
    const box = document.createElement('div');
    box.className = 'pdf-w pdf-freetext';
    box.dataset['id'] = t.id;
    placeEl(box, rec, rectOf(t.id, t.rect));
    const el = document.createElement('div');
    el.className = 'pdf-ftext';
    el.textContent = t.text;
    el.style.fontSize = `${t.size * scale()}px`;
    if (t.bold) el.style.fontWeight = 'bold';
    if (t.italic) el.style.fontStyle = 'italic';
    if (t.color) el.style.color = t.color;
    if (!readonly) {
      el.contentEditable = 'plaintext-only';
      el.spellcheck = false;
      el.addEventListener('blur', () => {
        const text = (el.textContent ?? '').trim() || ' ';
        const old = state.texts.get(t.id)?.text ?? '';
        if (text !== old) emit({ op: 'setText', id: t.id, text, old });
      });
      box.addEventListener('pointerdown', (ev) => onDesignDown(rec, t.id, box, ev));
      const h = document.createElement('span');
      h.className = 'pdf-handle';
      h.addEventListener('pointerdown', (ev) => onDesignDown(rec, t.id, box, ev, true));
      box.append(el, h);
      if (selected === t.id) box.classList.add('selected');
    } else box.appendChild(el);
    return box;
  }

  function commitValue(name: string, value: FieldValue): void {
    const old = current(name);
    if (old === value) return;
    emit({ op: 'setField', name, value, old });
  }

  /** Brings every control of a field in line with the state (several widgets can share a field). */
  function syncField(name: string): void {
    const v = current(name);
    for (const box of Array.from(pagesEl.querySelectorAll<HTMLElement>('.pdf-w'))) {
      if (box.dataset['name'] !== name) continue;
      const ctl = box.firstElementChild;
      if (ctl instanceof HTMLInputElement && ctl.type === 'checkbox') ctl.checked = v === true;
      else if (ctl instanceof HTMLInputElement && ctl.type === 'radio') {
        const w = recs.flatMap((r) => r.widgets).find((x) => x.id === box.dataset['id']);
        ctl.checked = v === (w?.radioValue ?? '');
      } else if (ctl instanceof HTMLInputElement || ctl instanceof HTMLTextAreaElement || ctl instanceof HTMLSelectElement) {
        if (ctl !== document.activeElement || ctl.value !== String(v)) ctl.value = String(v);
      }
    }
  }

  // ---- design: select, move, resize, delete, place ----
  function select(id: string | null): void {
    selected = id;
    for (const b of Array.from(pagesEl.querySelectorAll<HTMLElement>('.pdf-w'))) b.classList.toggle('selected', b.dataset['id'] === id);
    renderPanel();
  }

  function onDesignDown(rec: PageRec, id: string, box: HTMLElement, ev: PointerEvent, resize = false, keepAspect = false): void {
    if (!designMode || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    select(id);
    const startX = ev.clientX;
    const startY = ev.clientY;
    const l = box.offsetLeft;
    const t = box.offsetTop;
    const w = box.offsetWidth;
    const h = box.offsetHeight;
    const startRect = currentRect(id);
    const move = (e: PointerEvent) => {
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (resize && keepAspect && !e.shiftKey && w > 0 && h > 0) {
        const k = Math.max(8 / w, 8 / h, Math.max((w + dx) / w, (h + dy) / h));
        box.style.width = `${w * k}px`;
        box.style.height = `${h * k}px`;
      } else if (resize) {
        box.style.width = `${Math.max(8, w + dx)}px`;
        box.style.height = `${Math.max(8, h + dy)}px`;
      } else {
        box.style.left = `${l + dx}px`;
        box.style.top = `${t + dy}px`;
      }
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      const a = rec.viewport.convertToPdfPoint(box.offsetLeft, box.offsetTop);
      const b = rec.viewport.convertToPdfPoint(box.offsetLeft + box.offsetWidth, box.offsetTop + box.offsetHeight);
      const rect: Rect = [Math.min(a[0]!, b[0]!), Math.min(a[1]!, b[1]!), Math.max(a[0]!, b[0]!), Math.max(a[1]!, b[1]!)];
      if (startRect && rect.some((v, i) => Math.abs(v - startRect[i]!) > 0.5)) emit({ op: 'setRect', id, rect, old: startRect });
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
  }

  function currentRect(id: string): Rect | undefined {
    const added = state.added.get(id);
    if (added) return rectOf(id, added.rect);
    const text = state.texts.get(id);
    if (text) return rectOf(id, text.rect);
    const image = state.images.get(id);
    if (image) return rectOf(id, image.rect);
    for (const r of recs) {
      const w = r.widgets.find((x) => x.id === id);
      if (w) return rectOf(id, w.rect);
    }
    return undefined;
  }

  function onPlace(rec: PageRec, ev: PointerEvent): void {
    if (!placing || ev.target !== rec.overlay) {
      if (designMode && ev.target === rec.overlay) select(null);
      return;
    }
    const kind = placing;
    placing = null;
    scroller.classList.remove('placing');
    markPlacing();
    updateInfo();
    const bounds = rec.overlay.getBoundingClientRect();
    const [px, py] = rec.viewport.convertToPdfPoint(ev.clientX - bounds.left, ev.clientY - bounds.top) as [number, number];
    const [w, h] = SIZES[kind];
    const rect: Rect = [px - w / 2, py - h / 2, px + w / 2, py + h / 2];
    const id = `${kind === 'freetext' ? 't' : 'n'}${nextId++}`;
    if (kind === 'freetext') {
      emit({ op: 'addText', spec: { id, page: rec.index, rect, text: 'Text', size: 12 } });
    } else {
      const base = kind === 'text' ? 'Text' : kind === 'checkbox' ? 'Check' : 'Dropdown';
      let n = 1;
      while (names.has(`${base}${n}`)) n++;
      const spec: FieldSpec = {
        id,
        kind: kind as FieldKind,
        name: `${base}${n}`,
        page: rec.index,
        rect,
        ...(kind === 'dropdown' ? { options: ['Option 1', 'Option 2', 'Option 3'] } : {}),
        ...(kind === 'text' ? { multiline: true } : {}),
      };
      names.add(spec.name);
      emit({ op: 'addField', spec });
    }
    select(id);
  }

  function renderPanel(): void {
    panel.replaceChildren();
    panel.hidden = !(designMode && selected);
    if (panel.hidden || !selected) return;
    const id = selected;
    const spec = state.added.get(id);
    const text = state.texts.get(id);
    const orig = recs.flatMap((r) => r.widgets).find((w) => w.id === id);
    const label = (t: string, input: HTMLInputElement) => {
      const l = document.createElement('label');
      l.className = 'field';
      const cap = document.createElement('span');
      cap.textContent = t;
      l.append(cap, input);
      panel.appendChild(l);
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') applyBtn?.click();
      });
    };
    let applyBtn: HTMLButtonElement | undefined;
    const btn = (t: string, fn: () => void, cls = '', ic?: IconName) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `tb-btn ${cls}`;
      if (ic) b.appendChild(icon(ic));
      const s = document.createElement('span');
      s.className = 'tb-label';
      s.textContent = t;
      b.appendChild(s);
      b.addEventListener('click', fn);
      panel.appendChild(b);
      if (t === 'Apply') applyBtn = b;
      return b;
    };
    const kindName = spec ? spec.kind : orig ? orig.kind : 'text';
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = state.images.has(id) ? 'Image' : text ? 'Fixed text' : spec ? `New ${kindName}` : `${kindName} field`;
    panel.appendChild(badge);
    if (spec) {
      const name = document.createElement('input');
      name.value = spec.name;
      label('Name', name);
      const opts = document.createElement('input');
      opts.value = (spec.options ?? []).join(', ');
      if (spec.kind === 'dropdown') label('Options (comma separated)', opts);
      if (spec.kind === 'text') {
        const ml = document.createElement('input');
        ml.type = 'checkbox';
        ml.checked = spec.multiline === true;
        ml.addEventListener('change', () => setMultiline(spec, ml.checked));
        label('Multi-line', ml);
        styleControls(spec, (patch) => {
          const cur = { ...spec, rect: rectOf(id, spec.rect) };
          emit({ op: 'dropField', spec: cur });
          emit({ op: 'addField', spec: { ...cur, ...patch } });
        });
      }
      btn('Apply', () => {
        const nm = name.value.trim();
        if (!nm) return;
        const options = opts.value.split(',').map((s) => s.trim()).filter(Boolean);
        const next: FieldSpec = { ...spec, name: nm, rect: rectOf(id, spec.rect), ...(spec.kind === 'dropdown' ? { options } : {}) };
        emit({ op: 'dropField', spec: { ...spec, rect: rectOf(id, spec.rect) } });
        emit({ op: 'addField', spec: next });
      });
    } else if (orig) {
      const s = document.createElement('span');
      s.className = 'field-name';
      s.textContent = orig.name;
      panel.appendChild(s);
    } else if (text) {
      // Each change replaces the text box (drop + add), so undo restores the previous look.
      const restyle = (patch: Partial<TextSpec>) => {
        const cur = { ...text, text: state.texts.get(id)?.text ?? text.text, rect: rectOf(id, text.rect) };
        emit({ op: 'dropText', spec: cur });
        emit({ op: 'addText', spec: { ...cur, ...patch } });
      };
      styleControls(text, restyle);
    }
    const gap = document.createElement('span');
    gap.className = 'tb-spacer';
    panel.appendChild(gap);
    btn('Delete', () => deleteSelected(), 'danger', 'trash');
  }

  /** Size, bold, italic and colour controls in the panel; `restyle` replaces the item (undoable). */
  function styleControls(
    cur: { size?: number; bold?: boolean; italic?: boolean; color?: string },
    restyle: (patch: { size?: number; bold?: boolean; italic?: boolean; color?: string }) => void,
  ): void {
    const now = cur.size ?? 12;
    const mk = (t: string, title: string, fn: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tb-btn';
      b.textContent = t;
      b.title = title;
      b.addEventListener('click', fn);
      panel.appendChild(b);
      return b;
    };
    const set = (n: number) => {
      const v = Math.min(96, Math.max(4, Math.round(n)));
      if (v !== cur.size) restyle({ size: v });
    };
    mk('A−', 'Smaller text', () => set(now - 1));
    const size = document.createElement('input');
    size.type = 'number';
    size.min = '4';
    size.max = '96';
    size.value = String(now);
    size.title = 'Text size';
    size.className = 'pdf-size';
    size.addEventListener('change', () => {
      const n = Number(size.value);
      if (n >= 4 && n <= 96) set(n);
    });
    panel.appendChild(size);
    mk('A+', 'Larger text', () => set(now + 1));
    const bold = mk('B', 'Bold', () => restyle({ bold: !cur.bold }));
    bold.style.fontWeight = 'bold';
    bold.classList.toggle('active', cur.bold === true);
    const italic = mk('I', 'Italic', () => restyle({ italic: !cur.italic }));
    italic.style.fontStyle = 'italic';
    italic.classList.toggle('active', cur.italic === true);
    const color = document.createElement('select');
    color.title = 'Text colour';
    for (const [n, v] of TEXT_COLORS) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = n;
      o.style.color = v;
      color.appendChild(o);
    }
    color.value = cur.color ?? '#000000';
    color.addEventListener('change', () => restyle({ color: color.value }));
    panel.appendChild(color);
  }

  /** Switches an added text field between one line and several (replaces it, so undo restores it). */
  function setMultiline(spec: FieldSpec, on: boolean): void {
    if ((spec.multiline === true) === on) return;
    const cur = { ...spec, rect: rectOf(spec.id, spec.rect) };
    emit({ op: 'dropField', spec: cur });
    emit({ op: 'addField', spec: { ...cur, multiline: on } });
  }

  function deleteSelected(): void {
    const id = selected;
    if (!id) return;
    const spec = state.added.get(id);
    const text = state.texts.get(id);
    const orig = recs.flatMap((r) => r.widgets).find((w) => w.id === id);
    if (spec) emit({ op: 'dropField', spec: { ...spec, rect: rectOf(id, spec.rect) } });
    else if (text) emit({ op: 'dropText', spec: { ...text, rect: rectOf(id, text.rect) } });
    else if (state.images.has(id)) {
      const im = state.images.get(id)!;
      emit({ op: 'dropImage', spec: { ...im, rect: rectOf(id, im.rect) } });
    }
    else if (orig) emit({ op: 'removeWidget', id, name: orig.name });
    select(null);
  }

  const onKey = (ev: KeyboardEvent) => {
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      finder.open();
    } else if (designMode && selected && (ev.key === 'Delete' || ev.key === 'Backspace')) {
      const t = ev.target as HTMLElement;
      if (t.closest('input, textarea, select, [contenteditable]')) return;
      ev.preventDefault();
      deleteSelected();
    } else if (ev.key === 'Escape' && placing) {
      placing = null;
      scroller.classList.remove('placing');
      markPlacing();
      updateInfo();
    } else if (ev.key === 'Escape' && designMode && selected) {
      select(null);
    }
  };
  document.addEventListener('keydown', onKey);

  return {
    applyEdit(edit: Edit, _result: ApplyResult) {
      if (edit.kind !== 'pdf') return;
      const op = edit.op;
      applyOp(state, op);
      switch (op.op) {
        case 'setField':
          syncField(op.name);
          break;
        case 'setText':
          break;
        case 'setRotation':
        case 'deletePage':
        case 'restorePage': {
          const rec = recs[op.page];
          if (rec) {
            layoutThumb(rec.index);
            layoutPage(rec);
            buildOverlay(rec);
            renderVisible();
            void buildAllText();
          }
          break;
        }
        default:
          for (const r of recs) buildOverlay(r);
          renderPanel();
      }
    },
    dispose() {
      disposed = true;
      textGen++;
      observer?.disconnect();
      thumbObserver?.disconnect();
      for (const t of thumbs) t.task?.cancel();
      document.removeEventListener('keydown', onSignKey);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('paste', onPaste);
      finder.close();
      for (const r of recs) r.task?.cancel();
      void loadingTask?.destroy();
    },
  };
}
