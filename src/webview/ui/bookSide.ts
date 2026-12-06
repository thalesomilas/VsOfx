import { MAX_NOTES, notesAsText, sortNotes, type Note } from '../../shared/notes';
import { getNotes, newNoteId, setNotes } from '../notes';
import { patchViewState, viewState } from '../viewState';
import type { Toolbar } from './toolbar';
import '../side.css';

/** One line of the index: where to go and how it is shown. */
export interface IndexEntry {
  label: string;
  /** Secondary text (the first words of a page). */
  hint?: string;
  depth: number;
  /** Chapter or page (0-based) the entry belongs to; the entry of the place being read is marked. */
  at: number;
  go(): void;
}

/** Where the reader is, for a new note. */
export interface Here {
  at: number;
  frac?: number;
  label: string;
}

export interface BookSideOptions {
  tb: Toolbar;
  /** Index lines (contents, headings, pages). Without any, the sidebar has the notes only. */
  entries: IndexEntry[];
  /** Title of the book, for the heading of copied notes. */
  title: string;
  here(): Here;
  /** Brings a place into view (a note was clicked). */
  jump(at: number, frac?: number): void;
}

export interface BookSide {
  /** The sidebar; the view puts it next to the reading area. */
  el: HTMLElement;
  /** The place being read changed: marks its index entry. */
  setCurrent(at: number): void;
  dispose(): void;
}

type Tab = 'index' | 'notes';
const SAVE_DELAY_MS = 400;
/** The index gets a filter box above this many lines. */
const FILTER_FROM = 12;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/**
 * The reader's sidebar for e-books: an Index tab (navigation) and an optional Notes tab. The notes belong to the
 * reader, not to the book: they are kept by the host next to the extension's own data and never written into the file.
 */
export function createBookSide(o: BookSideOptions): BookSide {
  const hasIndex = o.entries.length > 0;
  const side = el('aside', 'book-side');
  side.setAttribute('aria-label', hasIndex ? 'Index and notes' : 'Notes');
  side.hidden = true;

  const tabBar = el('div', 'side-tabs');
  tabBar.setAttribute('role', 'tablist');
  const tabButtons = new Map<Tab, HTMLButtonElement>();
  const panes = new Map<Tab, HTMLElement>();
  const addTab = (tab: Tab, name: string): HTMLElement => {
    const b = el('button', 'side-tab', name);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.addEventListener('click', () => show(tab));
    tabBar.appendChild(b);
    tabButtons.set(tab, b);
    const pane = el('div', `side-pane side-${tab}`);
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-label', name);
    panes.set(tab, pane);
    return pane;
  };
  const indexPane = hasIndex ? addTab('index', 'Index') : undefined;
  const notesPane = addTab('notes', 'Notes');
  side.append(tabBar, ...panes.values());

  // ---- toolbar buttons ----
  const pressed = (b: HTMLButtonElement, on: boolean) => b.setAttribute(b.hasAttribute('aria-checked') ? 'aria-checked' : 'aria-pressed', String(on));
  const indexBtn = hasIndex ? o.tb.toggle('', 'Index', (on) => show(on ? 'index' : ''), 'sidebar') : undefined;
  const notesBtn = o.tb.toggle('', 'Notes', (on) => show(on ? 'notes' : ''), 'note');

  // ---- index ----
  const entryButtons: HTMLButtonElement[] = [];
  let filter: HTMLInputElement | undefined;
  let noMatch: HTMLElement | undefined;
  if (indexPane) {
    if (o.entries.length > FILTER_FROM) {
      filter = el('input', 'side-filter');
      filter.type = 'search';
      filter.placeholder = 'Filter the index';
      filter.setAttribute('aria-label', 'Filter the index');
      filter.addEventListener('input', applyFilter);
      indexPane.appendChild(filter);
    }
    const nav = document.createElement('nav');
    nav.setAttribute('aria-label', 'Index');
    const list = document.createElement('ul');
    for (const e of o.entries) {
      const li = document.createElement('li');
      const b = el('button', 'book-toc-entry');
      b.type = 'button';
      b.appendChild(el('span', 'book-toc-label', e.label));
      b.title = e.hint ? `${e.label}: ${e.hint}` : e.label;
      b.style.setProperty('--depth', String(e.depth));
      if (e.hint) b.appendChild(el('span', 'book-toc-hint', e.hint));
      b.addEventListener('click', () => e.go());
      li.appendChild(b);
      list.appendChild(li);
      entryButtons.push(b);
    }
    nav.appendChild(list);
    noMatch = el('p', 'side-empty', 'Nothing matches.');
    noMatch.hidden = true;
    noMatch.setAttribute('role', 'status');
    indexPane.append(nav, noMatch);
  }

  function applyFilter(): void {
    const q = (filter?.value ?? '').trim().toLowerCase();
    let shown = 0;
    o.entries.forEach((e, i) => {
      const li = entryButtons[i]!.parentElement!;
      li.hidden = q !== '' && !`${e.label} ${e.hint ?? ''}`.toLowerCase().includes(q);
      if (!li.hidden) shown++;
    });
    if (noMatch) noMatch.hidden = shown > 0;
  }

  let markedAt = -1;
  function setCurrent(at: number): void {
    markedAt = at;
    let best = -1;
    let bestAt = -1;
    o.entries.forEach((e, k) => {
      if (e.at <= at && e.at > bestAt) {
        bestAt = e.at;
        best = k;
      }
    });
    entryButtons.forEach((b, k) => {
      if (k === best) b.setAttribute('aria-current', 'location');
      else b.removeAttribute('aria-current');
    });
    const b = entryButtons[best];
    const pane = indexPane;
    if (b && pane && !side.hidden && !pane.hidden && b.offsetHeight) {
      if (b.offsetTop < pane.scrollTop) pane.scrollTop = b.offsetTop;
      else if (b.offsetTop + b.offsetHeight > pane.scrollTop + pane.clientHeight) pane.scrollTop = b.offsetTop + b.offsetHeight - pane.clientHeight;
    }
  }

  // ---- notes ----
  const bar = el('div', 'notes-bar');
  const addBtn = el('button', 'notes-add', 'Add note here');
  addBtn.type = 'button';
  addBtn.title = 'Write a note at the place you are reading';
  const copyBtn = el('button', 'notes-copy', 'Copy all');
  copyBtn.type = 'button';
  copyBtn.title = 'Copy all notes as text';
  bar.append(addBtn, copyBtn);
  const intro = el('p', 'side-empty', 'No notes yet. Notes stay on this computer, in VS Code’s own storage. The book file is never changed.');
  const noteList = el('ul', 'notes-list');
  notesPane.append(bar, intro, noteList);

  const timers = new Map<string, { timer: number; text: string }>();
  let copyTimer = 0;

  const update = (id: string, text: string) => setNotes(getNotes().map((n) => (n.id === id ? { ...n, text } : n)));

  function flush(): void {
    for (const [id, p] of timers) {
      clearTimeout(p.timer);
      update(id, p.text);
    }
    timers.clear();
  }

  /** Notes that were added and left empty are not worth keeping. */
  function purgeEmpty(except?: string): void {
    flush();
    const keep = getNotes().filter((n) => n.text.trim() !== '' || n.id === except);
    if (keep.length !== getNotes().length) setNotes(keep);
  }

  function renderNotes(focusId?: string): void {
    const notes = sortNotes(getNotes());
    noteList.replaceChildren(...notes.map(noteItem));
    intro.hidden = notes.length > 0;
    copyBtn.disabled = notes.length === 0;
    addBtn.disabled = notes.length >= MAX_NOTES;
    addBtn.title = addBtn.disabled ? `At most ${MAX_NOTES} notes per book` : 'Write a note at the place you are reading';
    if (focusId) {
      for (const li of noteList.children) if ((li as HTMLElement).dataset['note'] === focusId) li.querySelector('textarea')?.focus();
    }
  }

  function noteItem(n: Note): HTMLElement {
    const li = document.createElement('li');
    li.className = 'note';
    li.dataset['note'] = n.id;
    const head = el('div', 'note-head');
    const place = el('button', 'note-place', n.label || `Place ${n.at + 1}`);
    place.type = 'button';
    place.title = 'Go to this place';
    place.addEventListener('click', () => o.jump(n.at, n.frac));
    const del = el('button', 'note-del', '×');
    del.type = 'button';
    del.title = 'Delete note';
    del.setAttribute('aria-label', 'Delete note');
    let armed = 0;
    del.addEventListener('click', () => {
      const text = timers.get(n.id)?.text ?? getNotes().find((x) => x.id === n.id)?.text ?? '';
      if (text.trim() && !armed) {
        // a note with text needs a second click
        del.textContent = 'Delete?';
        del.classList.add('armed');
        del.setAttribute('aria-label', 'Confirm: delete note');
        armed = window.setTimeout(() => {
          armed = 0;
          del.textContent = '×';
          del.classList.remove('armed');
          del.setAttribute('aria-label', 'Delete note');
        }, 3000);
        return;
      }
      clearTimeout(armed);
      const p = timers.get(n.id);
      if (p) clearTimeout(p.timer);
      timers.delete(n.id);
      setNotes(getNotes().filter((x) => x.id !== n.id));
      renderNotes();
      notesBtn.focus();
    });
    head.append(place, del);
    const text = el('textarea', 'note-text');
    text.value = n.text;
    text.rows = 3;
    text.maxLength = 10_000;
    text.placeholder = 'Write a note…';
    text.setAttribute('aria-label', `Note at ${n.label || `place ${n.at + 1}`}`);
    text.addEventListener('input', () => {
      const prev = timers.get(n.id);
      if (prev) clearTimeout(prev.timer);
      timers.set(n.id, { text: text.value, timer: window.setTimeout(flush, SAVE_DELAY_MS) });
    });
    text.addEventListener('blur', flush);
    li.append(head, text);
    return li;
  }

  addBtn.addEventListener('click', () => {
    if (getNotes().length >= MAX_NOTES) return;
    purgeEmpty();
    const h = o.here();
    const note: Note = { id: newNoteId(), at: h.at, label: h.label, text: '', time: Date.now() };
    if (h.frac && h.frac > 0) note.frac = Math.min(1, h.frac);
    setNotes([...getNotes(), note]);
    renderNotes(note.id);
  });

  copyBtn.addEventListener('click', () => {
    flush();
    const text = notesAsText(getNotes(), o.title ? `Notes on ${o.title}` : 'Notes');
    const done = (label: string) => {
      copyBtn.textContent = label;
      clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => (copyBtn.textContent = 'Copy all'), 1500);
    };
    const clip = (navigator as { clipboard?: { writeText(t: string): Promise<void> } }).clipboard;
    if (!clip) return done('Cannot copy');
    clip.writeText(text).then(
      () => done('Copied'),
      () => done('Cannot copy'),
    );
  });

  // ---- showing and hiding ----
  let tab: Tab | '' = '';
  function show(next: Tab | ''): void {
    if (next === 'index' && !hasIndex) next = 'notes';
    if (tab === 'notes' && next !== 'notes') purgeEmpty();
    tab = next;
    side.hidden = next === '';
    for (const [t, b] of tabButtons) {
      b.setAttribute('aria-selected', String(t === next));
      b.tabIndex = t === next ? 0 : -1;
      panes.get(t)!.hidden = t !== next;
    }
    tabBar.hidden = !hasIndex; // a single tab needs no tab bar
    if (indexBtn) pressed(indexBtn, next === 'index');
    pressed(notesBtn, next === 'notes');
    patchViewState({ bookSide: next });
    if (next === 'notes') renderNotes();
    else if (next === 'index' && markedAt >= 0) setCurrent(markedAt);
  }

  const onKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      const btn = tab === 'notes' ? notesBtn : (indexBtn ?? notesBtn);
      show('');
      btn.focus();
    } else if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && ev.target instanceof HTMLButtonElement && ev.target.classList.contains('book-toc-entry')) {
      let sib = ev.key === 'ArrowDown' ? ev.target.parentElement?.nextElementSibling : ev.target.parentElement?.previousElementSibling;
      while (sib instanceof HTMLElement && sib.hidden) sib = ev.key === 'ArrowDown' ? sib.nextElementSibling : sib.previousElementSibling;
      const b = sib?.querySelector('button');
      if (b) {
        ev.preventDefault();
        b.focus();
      }
    } else if ((ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') && hasIndex && ev.target instanceof HTMLButtonElement && ev.target.classList.contains('side-tab')) {
      ev.preventDefault();
      show(tab === 'index' ? 'notes' : 'index');
      tabButtons.get(tab as Tab)?.focus();
    }
  };
  side.addEventListener('keydown', onKey);

  const saved = viewState().bookSide;
  if (saved === 'index' || saved === 'notes') show(saved);
  else show('');

  return {
    el: side,
    setCurrent,
    dispose() {
      flush();
      purgeEmpty();
      clearTimeout(copyTimer);
      side.removeEventListener('keydown', onKey);
    },
  };
}
