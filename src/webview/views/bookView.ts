import type { BookModel } from '../../shared/model';
import { escapeHtml } from '../sanitize';
import { createBookSide, type IndexEntry } from '../ui/bookSide';
import { createFindBar, domFinder } from '../ui/findBar';
import { addZoom, createToolbar, type Toolbar } from '../ui/toolbar';
import { patchViewState, reportStatus, viewState } from '../viewState';
import '../book.css';
import type { View } from './types';

/**
 * E-book reader (read-only): the chapters one after the other in a single scroll area, with an optional
 * sidebar (index of the book, the reader's own notes) and a paper view that shows each chapter as a sheet. The chapter HTML comes from the worker's allowlist sanitizer (adapters/epubAdapter.ts),
 * never straight from the book.
 */
export function renderBookView(container: HTMLElement, model: BookModel, tb: Toolbar = createToolbar()): View {
  container.replaceChildren();
  const body = document.createElement('div');
  body.className = 'book-body';
  const scroll = document.createElement('div');
  scroll.className = 'book-scroll';
  const doc = document.createElement('div');
  doc.className = 'book-doc';
  if (model.language) doc.lang = model.language;
  scroll.appendChild(doc);
  body.appendChild(scroll);
  container.appendChild(body);

  if (model.title || model.author) {
    const head = document.createElement('header');
    head.className = 'book-head';
    if (model.title) {
      const h = document.createElement('h1');
      h.textContent = model.title;
      head.appendChild(h);
    }
    if (model.author) {
      const p = document.createElement('p');
      p.className = 'book-author';
      p.textContent = model.author;
      head.appendChild(p);
    }
    doc.appendChild(head);
  }

  const sections: HTMLElement[] = [];
  if (model.chapters.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'book-empty';
    empty.textContent = 'This e-book has no readable content.';
    doc.appendChild(empty);
  }
  model.chapters.forEach((ch, i) => {
    const sec = document.createElement('section');
    sec.className = 'chapter';
    sec.dataset['chapter'] = String(i);
    const inner = document.createElement('div');
    inner.className = 'chapter-body';
    // Safe: ch.html was produced by the worker's allowlist sanitizer (no scripts, handlers, styles or remote resources).
    inner.innerHTML = ch.html;
    // the number at the foot of the sheet in paper view (drawn by CSS from the attribute: it is not text to find)
    const no = document.createElement('div');
    no.className = 'sheet-no';
    no.setAttribute('aria-hidden', 'true');
    no.dataset['no'] = `${i + 1} / ${model.chapters.length}`;
    sec.append(inner, no);
    for (const a of sec.querySelectorAll('a[data-target]')) {
      a.setAttribute('tabindex', '0');
      a.setAttribute('role', 'link');
    }
    sections.push(sec);
    doc.appendChild(sec);
  });
  const ids = new Map<string, HTMLElement>();
  for (const el of doc.querySelectorAll<HTMLElement>('[id]')) ids.set(el.id, el);

  // ---- index: the book's contents; without one, its headings; without headings, a line per chapter ----
  const squash = (t: string | null | undefined, max = 80): string => {
    const x = (t ?? '').replace(/\s+/g, ' ').trim();
    return x.length > max ? `${x.slice(0, max - 1)}…` : x;
  };
  const MAX_ENTRIES = 1000;
  function buildEntries(): IndexEntry[] {
    if (model.toc.length) {
      return model.toc.map((e) => ({ label: e.label, depth: e.depth, at: e.chapter, go: () => goTo(e.chapter, e.anchor) }));
    }
    const out: IndexEntry[] = [];
    const found: { level: number; entry: Omit<IndexEntry, 'depth'> }[] = [];
    sections.forEach((sec, i) => {
      const heads = Array.from(sec.querySelectorAll<HTMLElement>('h1, h2, h3')).filter((h) => squash(h.textContent));
      for (const h of heads) {
        found.push({
          level: Number(h.tagName.slice(1)),
          entry: {
            label: squash(h.textContent),
            at: i,
            go() {
              h.scrollIntoView({ block: 'start' });
              setCurrent(i);
            },
          },
        });
      }
      if (!heads.length && sections.length > 1) {
        const first = squash(sec.textContent, 60);
        found.push({ level: 1, entry: { label: `Chapter ${i + 1}`, ...(first ? { hint: first } : {}), at: i, go: () => goTo(i) } });
      }
    });
    const top = Math.min(...found.map((f) => f.level));
    for (const f of found.slice(0, MAX_ENTRIES)) out.push({ ...f.entry, depth: f.level - top });
    return out;
  }

  const labelOfChapter = (i: number): string => {
    // the entry the reader is under: the first of this chapter, else of the nearest earlier chapter
    let best: IndexEntry | undefined;
    for (const e of entries) if (e.at <= i && (!best || e.at > best.at)) best = e;
    return best && best.at === i ? best.label : '';
  };
  const entries = sections.length ? buildEntries() : [];

  // ---- toolbar ----
  const side = sections.length
    ? createBookSide({
        tb,
        entries,
        title: model.title,
        here() {
          const at = Math.max(0, current);
          const name = labelOfChapter(at);
          const sec = sections[at];
          const frac = sec ? fractionOf(sec) : 0;
          return { at, ...(frac > 0 ? { frac } : {}), label: name ? `Chapter ${at + 1} · ${name}` : `Chapter ${at + 1}` };
        },
        jump(at, frac) {
          goTo(at);
          const sec = sections[at];
          const h = sec?.getBoundingClientRect().height ?? 0;
          if (frac && h > 0) scroll.scrollTop += frac * h;
        },
      })
    : undefined;
  if (side) body.prepend(side.el);

  const finder = createFindBar(tb.extra, domFinder(doc));
  tb.button('', 'Find in book (Ctrl+F)', () => finder.toggle(), 'search');
  tb.separator();
  addZoom(tb, (z) => scroll.style.setProperty('--zoom', String(z)));
  tb.separator();

  // paper view: every chapter a sheet; the colour of the paper is a separate choice
  const TONES = ['white', 'cream', 'sepia'] as const;
  const TONE_NAMES = { white: 'White', cream: 'Cream', sepia: 'Sepia' } as const;
  let tone: (typeof TONES)[number] = TONES.find((t) => t === viewState().paperTone) ?? 'white';
  const paperBtn = tb.toggle('', 'Paper view: show each chapter as a sheet of paper', (on) => {
    doc.classList.toggle('paper', on);
    toneBtn.hidden = !on;
    patchViewState({ paper: on });
  }, 'paper');
  const toneBtn = tb.button('', '', () => {
    tone = TONES[(TONES.indexOf(tone) + 1) % TONES.length]!;
    applyTone();
    patchViewState({ paperTone: tone });
  }, 'tone');
  function applyTone(): void {
    doc.dataset['tone'] = tone;
    const title = `Paper colour: ${TONE_NAMES[tone]} (click for the next colour)`;
    toneBtn.title = title;
    toneBtn.setAttribute('aria-label', title);
    toneBtn.dataset['menuLabel'] = title;
  }
  applyTone();
  const paperOn = viewState().paper === true;
  doc.classList.toggle('paper', paperOn);
  toneBtn.hidden = !paperOn;
  if (paperOn) paperBtn.setAttribute('aria-pressed', 'true');

  // ---- navigation ----
  let current = -1;
  function setCurrent(i: number): void {
    if (i === current || i < 0 || i >= sections.length) return;
    current = i;
    reportStatus(`Chapter ${i + 1} of ${sections.length}`);
    side?.setCurrent(i);
  }

  /** How far the top of the reading area is into a chapter (0 to 1); 0 when it cannot be measured. */
  function fractionOf(sec: HTMLElement): number {
    const r = sec.getBoundingClientRect();
    if (r.height <= 0) return 0;
    return Math.min(1, Math.max(0, (scroll.getBoundingClientRect().top - r.top) / r.height));
  }

  function goTo(chapter: number, anchor?: string): void {
    const sec = sections[chapter];
    if (!sec) return;
    const target = (anchor ? ids.get(anchor) : undefined) ?? sec;
    target.scrollIntoView({ block: 'start' });
    setCurrent(chapter);
  }

  const onClick = (ev: MouseEvent) => {
    const a = (ev.target as Element | null)?.closest?.('a[data-target]');
    if (a) {
      ev.preventDefault();
      followLink(a);
    }
  };
  const onLinkKey = (ev: KeyboardEvent) => {
    const a = (ev.target as Element | null)?.closest?.('a[data-target]');
    if (a && ev.key === 'Enter') {
      ev.preventDefault();
      followLink(a);
    }
  };
  function followLink(a: Element): void {
    const [ch, ...rest] = (a.getAttribute('data-target') ?? '').split('#');
    const chapter = Number(ch);
    if (Number.isInteger(chapter)) goTo(chapter, rest.length ? rest.join('#') : undefined);
  }
  scroll.addEventListener('click', onClick);
  scroll.addEventListener('keydown', onLinkKey);

  // the chapter that crosses the upper part of the scroll area is the current one
  const visible = new Set<number>();
  let observer: IntersectionObserver | undefined;
  if (typeof IntersectionObserver !== 'undefined' && sections.length) {
    observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const i = Number((e.target as HTMLElement).dataset['chapter']);
          if (e.isIntersecting) visible.add(i);
          else visible.delete(i);
        }
        if (visible.size) setCurrent(Math.min(...visible));
      },
      { root: scroll, rootMargin: '0px 0px -60% 0px' },
    );
    for (const s of sections) observer.observe(s);
  }
  if (sections.length) {
    current = -1;
    setCurrent(0);
  }

  const onFind = (ev: KeyboardEvent) => {
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === 'f') {
      ev.preventDefault();
      finder.open();
    }
  };
  document.addEventListener('keydown', onFind);

  return {
    applyEdit() {},
    printHtml() {
      const head = model.title ? `<h1>${escapeHtml(model.title)}</h1>` : '';
      const author = model.author ? `<p>${escapeHtml(model.author)}</p>` : '';
      return head + author + model.chapters.map((c) => `<section>${c.html}</section>`).join('');
    },
    dispose() {
      finder.close();
      document.removeEventListener('keydown', onFind);
      scroll.removeEventListener('click', onClick);
      scroll.removeEventListener('keydown', onLinkKey);
      side?.dispose();
      observer?.disconnect();
      visible.clear();
      reportStatus('');
    },
  };
}
