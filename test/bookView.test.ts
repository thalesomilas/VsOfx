// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookModel } from '../src/shared/model.ts';
import { createToolbar } from '../src/webview/ui/toolbar.ts';
import { renderBookView } from '../src/webview/views/bookView.ts';
import { initNotes, getNotes } from '../src/webview/notes.ts';
import type { Note } from '../src/shared/notes.ts';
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
let saved: Note[][];
const CONTENTS = 'button[title="Index"]';
const NOTES = 'button[title="Notes"]';
const TONE = 'button[title^="Paper colour"]';
const PAPER = 'button[title^="Paper view"]';

function open(m: BookModel = model) {
  const tb = createToolbar();
  document.body.prepend(tb.el);
  return renderBookView(root, m, tb);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
  store = {}; // an object, so that the view state of the previous test is replaced
  scrolled = [];
  initViewState({ getState: () => store, setState: (s) => (store = s) });
  saved = [];
  initNotes([], (n) => saved.push(n));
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
    expect(document.querySelector(NOTES)).toBeNull();
  });

  it('toggles the contents sidebar and remembers it', () => {
    open();
    const side = root.querySelector<HTMLElement>('.book-side')!;
    const btn = document.querySelector<HTMLButtonElement>(CONTENTS)!;
    expect(side.hidden).toBe(true);
    btn.click();
    expect(side.hidden).toBe(false);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(viewState().bookSide).toBe('index');
    expect(side.querySelector('nav')!.getAttribute('aria-label')).toBe('Index');
    // a new view of the same file starts with the sidebar open
    document.body.innerHTML = '<div id="root"></div>';
    root = document.getElementById('root')!;
    open();
    expect(root.querySelector<HTMLElement>('.book-side')!.hidden).toBe(false);
    document.querySelector<HTMLButtonElement>(CONTENTS)!.click();
    expect(viewState().bookSide).toBe('');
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


describe('book index', () => {
  const noToc: BookModel = {
    type: 'book',
    title: 'Plain',
    language: 'fr',
    chapters: [
      { html: '<h1 id="c0-a">Start</h1><p>text</p><h2>Part one</h2><p>more</p>' },
      { html: '<p>Some words without any heading at all in this chapter</p>' },
      { html: '<h2>Last</h2>' },
    ],
    toc: [],
  };

  it('builds the index from the headings when the book has no contents', () => {
    open(noToc);
    expect(root.querySelector('.book-doc')!.getAttribute('lang')).toBe('fr');
    const entries = [...root.querySelectorAll<HTMLButtonElement>('.book-toc-entry')];
    expect(entries.map((e) => e.querySelector('.book-toc-label')!.textContent)).toEqual(['Start', 'Part one', 'Chapter 2', 'Last']);
    expect(entries.map((e) => e.style.getPropertyValue('--depth'))).toEqual(['0', '1', '0', '1']);
    expect(entries[2]!.querySelector('.book-toc-hint')!.textContent).toContain('Some words');
    entries[1]!.click();
    expect(scrolled.at(-1)!.tagName).toBe('H2');
    entries[2]!.click();
    expect(scrolled.at(-1)!.getAttribute('data-chapter')).toBe('1');
  });

  it('filters a long index', () => {
    const chapters = Array.from({ length: 20 }, (_, i) => ({ html: `<h1>${i % 2 ? 'Odd' : 'Even'} ${i}</h1>` }));
    open({ type: 'book', title: '', chapters, toc: [] });
    document.querySelector<HTMLButtonElement>(CONTENTS)!.click();
    const filter = root.querySelector<HTMLInputElement>('.side-filter')!;
    filter.value = 'odd';
    filter.dispatchEvent(new Event('input'));
    const shown = [...root.querySelectorAll<HTMLElement>('.side-index li')].filter((li) => !li.hidden);
    expect(shown).toHaveLength(10);
    filter.value = 'zzz';
    filter.dispatchEvent(new Event('input'));
    expect(root.querySelector<HTMLElement>('.side-empty[role="status"]')!.hidden).toBe(false);
  });
});

describe('book notes', () => {
  const open2 = () => {
    open();
    document.querySelector<HTMLButtonElement>(NOTES)!.click();
    return root.querySelector<HTMLElement>('.side-notes')!;
  };
  const add = (pane: HTMLElement, text: string) => {
    pane.querySelector<HTMLButtonElement>('.notes-add')!.click();
    const areas = [...pane.querySelectorAll<HTMLTextAreaElement>('.note-text')];
    const area = areas.find((a) => a === document.activeElement) ?? areas.at(-1)!;
    area.value = text;
    area.dispatchEvent(new Event('input'));
    area.dispatchEvent(new FocusEvent('blur')); // saves at once
    return area;
  };

  it('opens on its own tab and remembers it; the index tab stays reachable', () => {
    const pane = open2();
    expect(root.querySelector<HTMLElement>('.book-side')!.hidden).toBe(false);
    expect(viewState().bookSide).toBe('notes');
    expect(root.querySelector<HTMLElement>('.side-index')!.hidden).toBe(true);
    expect(pane.hidden).toBe(false);
    expect(pane.textContent).toContain('No notes yet');
    root.querySelectorAll<HTMLButtonElement>('.side-tab')[0]!.click();
    expect(viewState().bookSide).toBe('index');
    expect(document.querySelector(NOTES)!.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector(CONTENTS)!.getAttribute('aria-pressed')).toBe('true');
  });

  it('adds a note at the current chapter and passes it on', () => {
    const pane = open2();
    root.querySelectorAll<HTMLButtonElement>('.book-toc-entry')[2]!.click(); // chapter 3
    add(pane, 'Remember this');
    expect(getNotes()).toHaveLength(1);
    expect(getNotes()[0]).toMatchObject({ at: 2, text: 'Remember this', label: 'Chapter 3 · Three' });
    expect(saved.at(-1)).toEqual(getNotes());
    expect(pane.querySelector('.note-place')!.textContent).toBe('Chapter 3 · Three');
  });

  it('jumps to the chapter of a note', () => {
    const pane = open2();
    root.querySelectorAll<HTMLButtonElement>('.book-toc-entry')[2]!.click();
    add(pane, 'x');
    root.querySelectorAll<HTMLButtonElement>('.book-toc-entry')[0]!.click();
    pane.querySelector<HTMLButtonElement>('.note-place')!.click();
    expect(scrolled.at(-1)!.getAttribute('data-chapter')).toBe('2');
  });

  it('keeps notes in reading order, and loads the stored ones', () => {
    initNotes(
      [
        { id: 'b', at: 2, label: 'Chapter 3', text: 'later', time: 1 },
        { id: 'a', at: 0, label: 'Chapter 1', text: 'first', time: 2 },
      ],
      (n) => saved.push(n),
    );
    const pane = open2();
    expect([...pane.querySelectorAll<HTMLTextAreaElement>('.note-text')].map((t) => t.value)).toEqual(['first', 'later']);
  });

  it('asks twice before deleting a note that has text', () => {
    const pane = open2();
    add(pane, 'keep me');
    const del = pane.querySelector<HTMLButtonElement>('.note-del')!;
    del.click();
    expect(getNotes()).toHaveLength(1);
    expect(del.textContent).toBe('Delete?');
    del.click();
    expect(getNotes()).toHaveLength(0);
    expect(saved.at(-1)).toEqual([]);
    expect(pane.querySelector('.note')).toBeNull();
  });

  it('drops a note that was left empty when the tab is left', () => {
    const pane = open2();
    pane.querySelector<HTMLButtonElement>('.notes-add')!.click();
    expect(getNotes()).toHaveLength(1);
    document.querySelector<HTMLButtonElement>(NOTES)!.click(); // closes the sidebar
    expect(getNotes()).toHaveLength(0);
  });

  it('saves typing after a short pause', () => {
    vi.useFakeTimers();
    try {
      const pane = open2();
      pane.querySelector<HTMLButtonElement>('.notes-add')!.click();
      const area = pane.querySelector<HTMLTextAreaElement>('.note-text')!;
      area.value = 'typed';
      area.dispatchEvent(new Event('input'));
      expect(getNotes()[0]!.text).toBe('');
      vi.advanceTimersByTime(500);
      expect(getNotes()[0]!.text).toBe('typed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies all notes as text', async () => {
    const written: string[] = [];
    vi.stubGlobal('navigator', { clipboard: { writeText: async (t: string) => void written.push(t) } });
    try {
      const pane = open2();
      add(pane, 'a note');
      pane.querySelector<HTMLButtonElement>('.notes-copy')!.click();
      await Promise.resolve();
      expect(written[0]).toBe('Notes on My Book\n\nChapter 1 · One\na note\n');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('book paper view', () => {
  it('numbers the sheets and cycles the paper colour while paper view is on', () => {
    open();
    const tone = document.querySelector<HTMLButtonElement>(TONE)!;
    expect(tone.hidden).toBe(true);
    document.querySelector<HTMLButtonElement>(PAPER)!.click();
    expect(tone.hidden).toBe(false);
    const doc = root.querySelector<HTMLElement>('.book-doc')!;
    expect(doc.dataset['tone']).toBe('white');
    tone.click();
    expect(doc.dataset['tone']).toBe('cream');
    expect(viewState().paperTone).toBe('cream');
    expect(tone.title).toContain('Cream');
    tone.click();
    tone.click();
    expect(doc.dataset['tone']).toBe('white');
    expect([...root.querySelectorAll<HTMLElement>('.sheet-no')].map((n) => n.dataset['no'])).toEqual(['1 / 3', '2 / 3', '3 / 3']);
    // the sheet numbers are not text, so Find does not see them
    expect(root.querySelector('.sheet-no')!.textContent).toBe('');
  });

  it('starts with the remembered colour', () => {
    store = { paper: true, paperTone: 'sepia' };
    initViewState({ getState: () => store, setState: (s) => (store = s) });
    open();
    expect(root.querySelector<HTMLElement>('.book-doc')!.dataset['tone']).toBe('sepia');
    expect(document.querySelector<HTMLButtonElement>(TONE)!.hidden).toBe(false);
  });
});
