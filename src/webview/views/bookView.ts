import type { BookModel } from '../../shared/model';
import { escapeHtml } from '../sanitize';
import { createFindBar, domFinder } from '../ui/findBar';
import { addZoom, createToolbar, type Toolbar } from '../ui/toolbar';
import { patchViewState, reportStatus, viewState } from '../viewState';
import '../book.css';
import type { View } from './types';

/**
 * E-book reader (read-only): the chapters one after the other in a single scroll area, with an optional
 * contents sidebar. The chapter HTML comes from the worker's allowlist sanitizer (adapters/epubAdapter.ts),
 * never straight from the book.
 */
export function renderBookView(container: HTMLElement, model: BookModel, tb: Toolbar = createToolbar()): View {
  container.replaceChildren();
  const body = document.createElement('div');
  body.className = 'book-body';
  const side = document.createElement('aside');
  side.className = 'book-side';
  side.setAttribute('aria-label', 'Contents sidebar');
  side.hidden = true;
  const scroll = document.createElement('div');
  scroll.className = 'book-scroll';
  const doc = document.createElement('div');
  doc.className = 'book-doc';
  scroll.appendChild(doc);
  body.append(side, scroll);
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
    // Safe: ch.html was produced by the worker's allowlist sanitizer (no scripts, handlers, styles or remote resources).
    sec.innerHTML = ch.html;
    for (const a of sec.querySelectorAll('a[data-target]')) {
      a.setAttribute('tabindex', '0');
      a.setAttribute('role', 'link');
    }
    sections.push(sec);
    doc.appendChild(sec);
  });
  const ids = new Map<string, HTMLElement>();
  for (const el of doc.querySelectorAll<HTMLElement>('[id]')) ids.set(el.id, el);

  // ---- toolbar ----
  const setPressed = (b: HTMLButtonElement, on: boolean) => b.setAttribute(b.hasAttribute('aria-checked') ? 'aria-checked' : 'aria-pressed', String(on));
  let tocBtn: HTMLButtonElement | undefined;
  if (model.toc.length) {
    tocBtn = tb.toggle('', 'Contents', (on) => setSidebar(on), 'sidebar');
  }
  const finder = createFindBar(tb.extra, domFinder(doc));
  tb.button('', 'Find in book (Ctrl+F)', () => finder.toggle(), 'search');
  tb.separator();
  addZoom(tb, (z) => scroll.style.setProperty('--zoom', String(z)));
  tb.separator();
  const paperBtn = tb.toggle('', 'Paper view: show the pages as white paper', (on) => {
    doc.classList.toggle('paper', on);
    patchViewState({ paper: on });
  }, 'paper');
  if (viewState().paper === true) {
    doc.classList.add('paper');
    paperBtn.setAttribute('aria-pressed', 'true');
  }

  // ---- contents ----
  const entryButtons: HTMLButtonElement[] = [];
  if (model.toc.length) {
    const nav = document.createElement('nav');
    nav.setAttribute('aria-label', 'Table of contents');
    const list = document.createElement('ul');
    model.toc.forEach((e) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'book-toc-entry';
      b.textContent = e.label;
      b.title = e.label;
      b.style.setProperty('--depth', String(e.depth));
      b.addEventListener('click', () => goTo(e.chapter, e.anchor));
      li.appendChild(b);
      list.appendChild(li);
      entryButtons.push(b);
    });
    nav.appendChild(list);
    side.appendChild(nav);
  }

  function setSidebar(on: boolean): void {
    side.hidden = !on;
    if (tocBtn) setPressed(tocBtn, on);
    patchViewState({ bookToc: on });
  }
  if (tocBtn && viewState().bookToc === true) {
    side.hidden = false;
    tocBtn.setAttribute('aria-pressed', 'true');
  }
  const onSideKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && tocBtn) {
      setSidebar(false);
      tocBtn.focus();
    } else if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && ev.target instanceof HTMLButtonElement) {
      const li = ev.target.parentElement;
      const sib = ev.key === 'ArrowDown' ? li?.nextElementSibling : li?.previousElementSibling;
      const b = sib?.querySelector('button');
      if (b) {
        ev.preventDefault();
        b.focus();
      }
    }
  };
  side.addEventListener('keydown', onSideKey);

  // ---- navigation ----
  let current = -1;
  function setCurrent(i: number): void {
    if (i === current || i < 0 || i >= sections.length) return;
    current = i;
    reportStatus(`Chapter ${i + 1} of ${sections.length}`);
    // the entry of this chapter (the first one), else of the nearest earlier chapter
    let best = -1;
    let bestChapter = -1;
    model.toc.forEach((e, k) => {
      if (e.chapter <= i && e.chapter > bestChapter) {
        bestChapter = e.chapter;
        best = k;
      }
    });
    entryButtons.forEach((b, k) => {
      if (k === best) b.setAttribute('aria-current', 'location');
      else b.removeAttribute('aria-current');
    });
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
      side.removeEventListener('keydown', onSideKey);
      observer?.disconnect();
      visible.clear();
      reportStatus('');
    },
  };
}
