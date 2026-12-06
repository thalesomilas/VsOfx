// @vitest-environment jsdom
// Find & replace in spreadsheets (Ctrl+H, Replace, Replace all) and the sheet zoom.
import { beforeEach, describe, expect, it } from 'vitest';
import type { CellView, Edit, SheetData, SheetModel } from '../src/shared/model.ts';
import { createFindBar, domFinder } from '../src/webview/ui/findBar.ts';
import { createToolbar, type Toolbar } from '../src/webview/ui/toolbar.ts';
import { patchViewState, viewState } from '../src/webview/viewState.ts';
import { renderSheetView } from '../src/webview/views/sheetView.ts';

let root: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
  patchViewState({ zoom: undefined }); // the saved zoom is module state: every test starts at 100 %
});

/** A sheet from rows of cell texts (`null` = empty); a cell may be given as a CellView (formulas). */
const sheetOf = (name: string, rows: (string | CellView | null)[][]): SheetData => {
  const r = rows.map((row) => row.map((c) => (c === null ? null : typeof c === 'string' ? { text: c } : c)));
  return { name, rows: r, rowCount: r.length, colCount: Math.max(0, ...r.map((x) => x.length)), merges: [], colWidths: [], truncated: false };
};
const workbook = (...sheets: SheetData[]): SheetModel => ({ type: 'sheet', sheetOps: true, sheets });

function setup(model: SheetModel, readonly = false) {
  const tb: Toolbar = createToolbar();
  const edits: Edit[] = [];
  const view = renderSheetView(root, model, readonly, (e) => edits.push(e), tb);
  const q = <T extends Element = HTMLElement>(sel: string) => tb.el.querySelector<T>(sel);
  const findInput = () => q<HTMLInputElement>('.findbar > .findbar-row input')!;
  const replInput = () => q<HTMLInputElement>('.findbar-replace input')!;
  const button = (label: string) => [...tb.el.querySelectorAll<HTMLButtonElement>('.findbar button')].find((b) => b.textContent === label)!;
  const search = (text: string) => {
    findInput().value = text;
    findInput().dispatchEvent(new Event('input'));
  };
  const ctrl = (key: string, extra: KeyboardEventInit = {}) => document.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, ...extra }));
  const status = () => q('.find-status')!.textContent;
  const td = (r: number, c: number) => root.querySelector<HTMLElement>(`td[data-r="${r}"][data-c="${c}"]`)!;
  return { view, tb, edits, q, findInput, replInput, button, search, ctrl, status, td };
}

const cellEdits = (edits: Edit[]) => edits.flatMap((e) => (e.kind === 'batch' ? e.edits : [e]));

describe('sheet find & replace', () => {
  it('Ctrl+H opens the replace row; Escape closes the bar', () => {
    const s = setup(workbook(sheetOf('S', [['Apple']])));
    s.ctrl('f');
    expect(s.q<HTMLElement>('.findbar')!.hidden).toBe(false);
    expect(s.q<HTMLElement>('.findbar-replace')!.hidden).toBe(true);
    s.ctrl('h');
    expect(s.q<HTMLElement>('.findbar-replace')!.hidden).toBe(false);
    expect(s.q('.findbar-toggle')!.getAttribute('aria-expanded')).toBe('true');
    s.replInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(s.q<HTMLElement>('.findbar')!.hidden).toBe(true);
  });

  it('the chevron shows and hides the replace row', () => {
    const s = setup(workbook(sheetOf('S', [['Apple']])));
    s.ctrl('f');
    s.q<HTMLButtonElement>('.findbar-toggle')!.click();
    expect(s.q<HTMLElement>('.findbar-replace')!.hidden).toBe(false);
    s.q<HTMLButtonElement>('.findbar-toggle')!.click();
    expect(s.q<HTMLElement>('.findbar-replace')!.hidden).toBe(true);
  });

  it('a read-only sheet has no replace row and Ctrl+H opens nothing', () => {
    const s = setup(workbook(sheetOf('S', [['Apple']])), true);
    s.ctrl('h');
    expect(s.q<HTMLElement>('.findbar')!.hidden).toBe(true);
    expect(s.q('.findbar-replace')).toBeNull();
    expect(s.q('.findbar-toggle')).toBeNull();
  });

  it('a text target gets no replace toggle or row', () => {
    const page = document.createElement('div');
    page.textContent = 'Apple pie';
    const tb = createToolbar();
    const finder = createFindBar(tb.extra, domFinder(page));
    finder.open(true);
    expect(finder.isOpen()).toBe(true);
    expect(tb.el.querySelector('.findbar-toggle')).toBeNull();
    expect(tb.el.querySelector('.findbar-replace')).toBeNull();
  });

  it('Replace changes one cell with one edit, and the next match becomes current', () => {
    const s = setup(workbook(sheetOf('S', [['10', 'Apple'], ['pineapple', 'x']])));
    s.ctrl('h');
    s.search('apple');
    expect(s.status()).toBe('1 of 2');
    s.replInput().value = 'pear';
    s.button('Replace').click();
    expect(s.edits).toEqual([{ kind: 'cell', sheet: 0, row: 0, col: 1, value: 'pear', old: 'Apple' }]);
    expect(s.status()).toBe('Replaced 1');
    expect(s.td(0, 1).textContent).toBe('pear');
    s.replInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); // Enter in the replace input: Replace
    expect(s.edits).toHaveLength(2);
    expect(s.edits[1]).toEqual({ kind: 'cell', sheet: 0, row: 1, col: 0, value: 'pinepear', old: 'pineapple' });
    expect(s.status()).toBe('Replaced 1');
  });

  it('Replace all emits ONE batch with every match, across all sheets', () => {
    const s = setup(
      workbook(sheetOf('S', [['x1', 'a'], ['b', 'X']]), sheetOf('T', [['xx']])),
    );
    s.ctrl('h');
    s.search('x');
    expect(s.status()).toBe('1 of 3');
    s.replInput().value = 'y';
    s.button('Replace all').click();
    expect(s.edits).toHaveLength(1);
    expect(s.edits[0]).toEqual({
      kind: 'batch',
      edits: [
        { kind: 'cell', sheet: 0, row: 0, col: 0, value: 'y1', old: 'x1' },
        { kind: 'cell', sheet: 0, row: 1, col: 1, value: 'y', old: 'X' },
        { kind: 'cell', sheet: 1, row: 0, col: 0, value: 'yy', old: 'xx' },
      ],
    });
    expect(s.status()).toBe('Replaced 3');
    expect(s.td(0, 0).textContent).toBe('y1');
  });

  it('formula text is found and replaced (=A1*2 becomes =B1*2)', () => {
    const s = setup(workbook(sheetOf('S', [['1', { text: '20', input: '=A1*2', formula: 'A1*2' }]])));
    s.ctrl('h');
    s.search('A1');
    expect(s.status()).toBe('1 of 1');
    s.replInput().value = 'B1';
    s.button('Replace').click();
    expect(s.edits).toEqual([{ kind: 'cell', sheet: 0, row: 0, col: 1, value: '=B1*2', old: '=A1*2' }]);
  });

  it('matches and replaces case-insensitively; Ctrl+Alt+Enter replaces all', () => {
    const s = setup(workbook(sheetOf('S', [['APPLE pie']])));
    s.ctrl('h');
    s.search('apple');
    expect(s.status()).toBe('1 of 1');
    s.replInput().value = 'pear';
    s.replInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, altKey: true, bubbles: true }));
    expect(cellEdits(s.edits)).toEqual([{ kind: 'cell', sheet: 0, row: 0, col: 0, value: 'pear pie', old: 'APPLE pie' }]);
    expect(s.edits[0]!.kind).toBe('batch');
    expect(s.status()).toBe('Replaced 1');
  });

  it('an empty query does nothing', () => {
    const s = setup(workbook(sheetOf('S', [['a']])));
    s.ctrl('h');
    s.replInput().value = 'b';
    s.button('Replace all').click();
    s.button('Replace').click();
    expect(s.edits).toEqual([]);
    expect(s.status()).toBe('');
  });

  it('refuses a Replace all above 100,000 cells with a message and changes nothing', () => {
    const rows = Array.from({ length: 10_000 }, () => Array.from({ length: 11 }, () => 'x'));
    const s = setup(workbook(sheetOf('Big', rows)));
    s.ctrl('h');
    s.search('x');
    s.replInput().value = 'y';
    s.button('Replace all').click();
    expect(s.edits).toEqual([]);
    expect(root.querySelector('.banner')!.textContent).toContain('Too many cells');
    expect(s.status()).toBe('Nothing replaced');
  });

  it('zoom sets --zoom, scales the columns and the rows of a big virtual sheet', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [String(i)]);
    const s = setup(workbook(sheetOf('Long', rows)));
    const grid = () => root.querySelector<HTMLElement>('.sheet')!;
    const drawn = () => root.querySelectorAll('tbody tr[data-r]').length;
    const bottomSpacer = () => root.querySelector<HTMLElement>('tbody tr.spacer td')!.style.height;
    // 100 %: 22 px rows, 600 px viewport (jsdom has no layout) + 20 buffer rows
    expect(drawn()).toBe(48);
    expect(bottomSpacer()).toBe(`${(2000 - 48) * 22}px`);
    const zoomIn = s.tb.el.querySelector<HTMLButtonElement>('button[title^="Zoom in"]')!;
    for (let i = 0; i < 5; i++) zoomIn.click(); // 110, 125, 150, 175, 200 %
    expect(grid().style.getPropertyValue('--zoom')).toBe('2');
    expect(viewState().zoom).toBe(2);
    expect(drawn()).toBe(Math.ceil(600 / 44) + 20); // 44 px rows
    expect(bottomSpacer()).toBe(`${(2000 - 34) * 44}px`);
    expect(root.querySelectorAll<HTMLElement>('colgroup col')[1]!.style.width).toBe('180px'); // 90 px column
    s.tb.el.querySelector<HTMLButtonElement>('button[title^="Reset zoom"]')!.click();
    expect(grid().style.getPropertyValue('--zoom')).toBe('1');
    expect(drawn()).toBe(48);
  });

  it('Page Down moves by the rows on screen at the current zoom', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => [String(i)]);
    const s = setup(workbook(sheetOf('Long', rows)));
    const scroller = root.querySelector<HTMLElement>('.grid-scroll')!;
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 440 });
    const pageDown = () => scroller.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    const activeRow = () => root.querySelector<HTMLElement>('td.sel')!.dataset['r'];
    pageDown();
    expect(activeRow()).toBe('20'); // 440 / 22 rows
    s.tb.el.querySelector<HTMLButtonElement>('button[title^="Reset zoom"]')!.click();
    s.tb.el.querySelector<HTMLButtonElement>('button[title^="Zoom in"]')!.click(); // 110 %: 24 px rows
    scroller.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', ctrlKey: true, bubbles: true }));
    pageDown();
    expect(activeRow()).toBe(String(Math.floor(440 / 24))); // 18
  });
});
