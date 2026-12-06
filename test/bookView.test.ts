// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookModel } from '../src/shared/model.ts';
import { createToolbar } from '../src/webview/ui/toolbar.ts';
import { renderBookView } from '../src/webview/views/bookView.ts';
import { initViewState, setStatusSink, viewState } from '../src/webview/viewState.ts';

const model: BookModel = {
  type: 'book',
  title: 'My Book',
  author: 'Ann Author',
  chapters: [
    { html: '<h1 id="c0-top">One</h1><p>Hello <a data-target="1#c1-target">next</a> <a data-href="https://example.org/">web</a></p>' },
    { html: '<p>Two</p><p id="c1-target">Target</p><a data-target="0">back</a>' },
    { html: '<p>Three</p>' },
  ],
  toc: [
    { label: 'One', depth: 0, chapter: 0 },
    { label: 'Target', depth: 1, chapter: 1, anchor: 'c1-target' },
    { label: 'Three', depth: 0, chapter: 2 },
  ],
};

let root: HTMLElement;
let store: unknown;
let scrolled: Element[];
const CONTENTS = 'button[title="Contents"]';
const PAPER = 'button[title^="Paper view"]';

function open(m: BookModel = model) {
  const tb = createToolbar();
  document.body.prepend(tb.el);
  return renderBookView(root, m, tb);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
  store = undefined;
  scrolled = [];
  initViewState({ getState: () => store, setState: (s) => (store = s) });
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
});
afterEach(() => setStatusSink(undefined));

describe('book view', () => {
  it('renders header and chapters', () => {
    open();
    expect(root.querySelector('.book-scroll')).not.toBeNull();
    expect(root.querySelector('.book-head h1')!.textContent).toBe('My Book');
    expect(root.querySelector('.book-author')!.textContent).toBe('Ann Author');
    expect(root.querySelectorAll('section.chapter')).toHaveLength(3);
    expect(root.querySelector('#c0-top')!.textContent).toBe('One');
  });

  it('shows a message for an empty book', () => {
    open({ type: 'book', title: '', chapters: [], toc: [] });
    expect(root.textContent).toContain('no readable content');
    expect(document.querySelector(CONTENTS)).toBeNull();
  });

  it('toggles the contents sidebar and remembers it', () => {
    open();
    const side = root.querySelector<HTMLElement>('.book-side')!;
    const btn = document.querySelector<HTMLButtonElement>(CONTENTS)!;
    expect(side.hidden).toBe(true);
    btn.click();
    expect(side.hidden).toBe(false);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(viewState().bookToc).toBe(true);
    expect(side.querySelector('nav')!.getAttribute('aria-label')).toBe('Table of contents');
    // a new view of the same file starts with the sidebar open
    document.body.innerHTML = '<div id="root"></div>';
    root = document.getElementById('root')!;
    open();
    expect(root.querySelector<HTMLElement>('.book-side')!.hidden).toBe(false);
    document.querySelector<HTMLButtonElement>(CONTENTS)!.click();
    expect(viewState().bookToc).toBe(false);
  });

  it('scrolls to the chapter or anchor when a contents entry is clicked', () => {
    open();
    const entries = root.querySelectorAll<HTMLButtonElement>('.book-toc-entry');
    expect(entries).toHaveLength(3);
    expect(entries[0]!.style.getPropertyValue('--depth')).toBe('0');
    expect(entries[1]!.style.getPropertyValue('--depth')).toBe('1');
    entries[1]!.click();
    expect(scrolled.at(-1)!.id).toBe('c1-target');
    entries[2]!.click();
    expect(scrolled.at(-1)!.getAttribute('data-chapter')).toBe('2');
    expect(entries[2]!.getAttribute('aria-current')).toBe('location');
    expect(entries[1]!.hasAttribute('aria-current')).toBe(false);
  });

  it('follows data-target links inside chapters', () => {
    open();
    const next = root.querySelector<HTMLElement>('a[data-target="1#c1-target"]')!;
    expect(next.getAttribute('tabindex')).toBe('0');
    next.click();
    expect(scrolled.at(-1)!.id).toBe('c1-target');
    root.querySelector<HTMLElement>('a[data-target="0"]')!.click();
    expect(scrolled.at(-1)!.getAttribute('data-chapter')).toBe('0');
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
    next.dispatchEvent(ev);
    expect(scrolled.at(-1)!.id).toBe('c1-target');
  });

  it('reports the chapter in the status text', () => {
    const texts: string[] = [];
    setStatusSink((t) => texts.push(t));
    open();
    root.querySelectorAll<HTMLButtonElement>('.book-toc-entry')[2]!.click();
    expect(texts).toEqual(['Chapter 1 of 3', 'Chapter 3 of 3']);
  });

  it('marks the chapter in view with an IntersectionObserver', () => {
    let callback!: IntersectionObserverCallback;
    const observe = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(cb: IntersectionObserverCallback) {
          callback = cb;
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    try {
      const view = open();
      expect(observe).toHaveBeenCalledTimes(3);
      const sec = root.querySelectorAll('section.chapter')[1]!;
      callback([{ target: sec, isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
      expect(root.querySelectorAll('.book-toc-entry')[1]!.getAttribute('aria-current')).toBe('location');
      view.dispose();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('toggles paper view and remembers it', () => {
    open();
    const doc = root.querySelector('.book-doc')!;
    const btn = document.querySelector<HTMLButtonElement>(PAPER)!;
    expect(doc.classList.contains('paper')).toBe(false);
    btn.click();
    expect(doc.classList.contains('paper')).toBe(true);
    expect(viewState().paper).toBe(true);
    document.body.innerHTML = '<div id="root"></div>';
    root = document.getElementById('root')!;
    open();
    expect(root.querySelector('.book-doc')!.classList.contains('paper')).toBe(true);
    expect(document.querySelector(PAPER)!.getAttribute('aria-pressed')).toBe('true');
  });

  it('prints the book without the sidebar', () => {
    const html = open().printHtml!();
    expect(html).toContain('<h1>My Book</h1>');
    expect(html).toContain('Target');
    expect(html).not.toContain('book-side');
    expect(html).not.toContain('<nav');
    expect(html).not.toContain('<button');
  });

  it('removes its listeners on dispose', () => {
    const remove = vi.spyOn(document, 'removeEventListener');
    const view = open();
    view.dispose();
    expect(remove).toHaveBeenCalledWith('keydown', expect.any(Function));
    remove.mockRestore();
    // after dispose a Ctrl+F no longer opens the find bar
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    expect(document.querySelector('.findbar:not([hidden])')).toBeNull();
  });
});
