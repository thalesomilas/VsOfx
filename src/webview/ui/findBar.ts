import { icon, type IconName } from './toolbar';

/** Something that can be searched: a document, a sheet ... */
export interface FindTarget {
  /** Runs a search and returns the number of matches. */
  find(query: string): number;
  /** Shows match `index` (0-based). */
  reveal(index: number): void;
  clear(): void;
  /**
   * Replaces the text of match `index` with `replacement` (the query of the last find) and returns the new match count.
   * Optional: a target without replace gets no replace row.
   */
  replace?(index: number, replacement: string): number;
  /** Replaces the text of every match; returns how many matches changed. Optional, given together with `replace`. */
  replaceAll?(replacement: string): number;
}

export interface FindBar {
  /** Opens the bar; `withReplace` also opens the replace row (only for targets that can replace). */
  open(withReplace?: boolean): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
}

export function createFindBar(slot: HTMLElement, target: FindTarget): FindBar {
  const canReplace = !!target.replace && !!target.replaceAll;
  const bar = document.createElement('div');
  bar.className = 'findbar';
  bar.hidden = true;
  const row = document.createElement('div');
  row.className = 'findbar-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Find';
  input.setAttribute('aria-label', 'Find');
  input.spellcheck = false;
  const status = document.createElement('span');
  status.className = 'find-status';
  status.setAttribute('aria-live', 'polite');
  const mk = (ic: IconName, title: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tb-btn icon-only';
    b.appendChild(icon(ic));
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', fn);
    return b;
  };
  let count = 0;
  let current = -1;
  let replaceOpen = false;

  const show = (note?: string) => {
    status.textContent = note ?? (input.value ? (count ? `${current + 1} of ${count}` : 'No results') : '');
    if (count && current >= 0) target.reveal(current);
  };
  const run = () => {
    if (!input.value) {
      target.clear();
      count = 0;
      current = -1;
      show();
      return;
    }
    count = target.find(input.value);
    current = count ? 0 : -1;
    show();
  };
  const step = (d: number) => {
    if (!count) return;
    current = (current + d + count) % count;
    show();
  };
  const close = () => {
    bar.hidden = true;
    target.clear();
    count = 0;
    current = -1;
  };

  // ---- replace row (only for targets with replace) ----
  const replRow = document.createElement('div');
  replRow.className = 'findbar-row findbar-replace';
  replRow.hidden = true;
  const replInput = document.createElement('input');
  replInput.type = 'text';
  replInput.placeholder = 'Replace';
  replInput.setAttribute('aria-label', 'Replace');
  replInput.spellcheck = false;
  const textBtn = (label: string, title: string, fn: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tb-btn';
    b.textContent = label;
    b.title = title;
    b.addEventListener('click', fn);
    return b;
  };
  /** Replaces the current match; the next match becomes current (the same index when the match is gone). */
  const replaceOne = () => {
    if (!target.replace || !input.value || current < 0) return;
    const before = count;
    const at = current;
    const n = target.replace(at, replInput.value);
    count = n;
    current = n ? (n === before ? (at + 1) % n : at % n) : -1;
    show('Replaced 1');
  };
  const replaceEverything = () => {
    if (!target.replaceAll || !input.value) return;
    const changed = target.replaceAll(replInput.value);
    count = target.find(input.value);
    current = count ? 0 : -1;
    show(changed ? `Replaced ${changed}` : 'Nothing replaced');
  };
  replRow.append(
    replInput,
    textBtn('Replace', 'Replace the current match (Enter)', replaceOne),
    textBtn('Replace all', 'Replace all matches (Ctrl+Alt+Enter)', replaceEverything),
  );
  const setReplaceOpen = (on: boolean) => {
    if (!canReplace) return;
    replaceOpen = on;
    replRow.hidden = !on;
    toggleBtn.setAttribute('aria-expanded', String(on));
    toggleBtn.title = on ? 'Hide replace' : 'Show replace (Ctrl+H)';
    toggleBtn.setAttribute('aria-label', toggleBtn.title);
  };
  const toggleBtn = mk('chevronRight', 'Show replace (Ctrl+H)', () => setReplaceOpen(!replaceOpen));
  toggleBtn.classList.add('findbar-toggle');
  toggleBtn.setAttribute('aria-expanded', 'false');

  const onKey = (fromReplace: boolean) => (ev: KeyboardEvent) => {
    ev.stopPropagation();
    const mod = (ev.ctrlKey || ev.metaKey) && !ev.altKey;
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && ev.altKey && replaceOpen) {
      ev.preventDefault();
      replaceEverything();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (fromReplace) replaceOne();
      else step(ev.shiftKey ? -1 : 1);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    } else if (mod && ev.key.toLowerCase() === 'h' && canReplace) {
      ev.preventDefault();
      setReplaceOpen(true);
    }
  };

  input.addEventListener('input', run);
  input.addEventListener('keydown', onKey(false));
  replInput.addEventListener('keydown', onKey(true));
  if (canReplace) row.appendChild(toggleBtn);
  row.append(
    input,
    status,
    mk('arrowUp', 'Previous match (Shift+Enter)', () => step(-1)),
    mk('arrowDown', 'Next match (Enter)', () => step(1)),
    mk('close', 'Close (Escape)', close),
  );
  bar.appendChild(row);
  if (canReplace) bar.appendChild(replRow);
  slot.appendChild(bar);

  return {
    open(withReplace = false) {
      bar.hidden = false;
      if (withReplace) setReplaceOpen(true);
      input.focus();
      input.select();
      if (input.value) run();
    },
    close,
    toggle() {
      if (bar.hidden) this.open();
      else close();
    },
    isOpen: () => !bar.hidden,
  };
}

/** Finds text inside a DOM subtree and marks it with the CSS Custom Highlight API (no DOM changes). */
export function domFinder(root: HTMLElement): FindTarget {
  type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void };
  const registry = (): HighlightRegistry | undefined => (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  let ranges: Range[] = [];

  const paint = (currentIndex: number) => {
    const reg = registry();
    if (!reg || !HighlightCtor) return;
    reg.set('vsofx-find', new HighlightCtor(...ranges));
    const cur = ranges[currentIndex];
    if (cur) reg.set('vsofx-find-current', new HighlightCtor(cur));
  };

  return {
    find(query) {
      ranges = [];
      const needle = query.toLowerCase();
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = (n.nodeValue ?? '').toLowerCase();
        for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) {
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + needle.length);
          ranges.push(r);
        }
      }
      paint(-1);
      return ranges.length;
    },
    reveal(index) {
      paint(index);
      ranges[index]?.startContainer.parentElement?.scrollIntoView?.({ block: 'center' });
    },
    clear() {
      ranges = [];
      registry()?.delete('vsofx-find');
      registry()?.delete('vsofx-find-current');
    },
  };
}
