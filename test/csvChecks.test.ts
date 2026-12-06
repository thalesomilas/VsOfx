// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import type { Edit, SheetData, SheetModel } from '../src/shared/model.ts';
import { CsvAdapter, findRagged } from '../src/webview/adapters/csvAdapter.ts';
import { createToolbar } from '../src/webview/ui/toolbar.ts';
import { csvStatusText, renderSheetView } from '../src/webview/views/sheetView.ts';
import { setStatusSink } from '../src/webview/viewState.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const utf16le = (s: string, bom = true) => {
  const b = new Uint8Array((bom ? 2 : 0) + s.length * 2);
  if (bom) b.set([0xff, 0xfe]);
  const off = bom ? 2 : 0;
  for (let i = 0; i < s.length; i++) {
    b[off + i * 2] = s.charCodeAt(i) & 0xff;
    b[off + i * 2 + 1] = s.charCodeAt(i) >> 8;
  }
  return b;
};

async function load(bytes: Uint8Array, edits: Edit[] = []): Promise<{ model: SheetModel; sheet: SheetData; adapter: CsvAdapter }> {
  const adapter = new CsvAdapter();
  const model = (await adapter.load(bytes, edits)) as SheetModel;
  return { model, sheet: model.sheets[0]!, adapter };
}

const utf16be = (s: string) => {
  const b = new Uint8Array(2 + s.length * 2);
  b.set([0xfe, 0xff]);
  for (let i = 0; i < s.length; i++) {
    b[2 + i * 2] = s.charCodeAt(i) >> 8;
    b[3 + i * 2] = s.charCodeAt(i) & 0xff;
  }
  return b;
};

let root: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
  setStatusSink(undefined);
});

const td = (r: number, c: number) => root.querySelector<HTMLElement>(`td[data-r="${r}"][data-c="${c}"]`)!;
const status = () => root.querySelector('.sheet-status')!.textContent;
const rowHead = (r: number) => root.querySelector<HTMLElement>(`th.rowhead[data-r="${r}"]`)!;
const colHead = (c: number) => root.querySelector<HTMLElement>(`th.colhead[data-c="${c}"]`)!;
/** Click the first cell, then shift-click the other corner (mouse selection of a range). */
function select(r1: number, c1: number, r2 = r1, c2 = c1) {
  td(r1, c1).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
  if (r1 !== r2 || c1 !== c2) td(r2, c2).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, shiftKey: true }));
}

describe('CSV status details', () => {
  const cases: [string, Uint8Array, string][] = [
    ['comma, UTF-8, LF', enc('a,b\n1,2\n'), 'Comma · UTF-8 · LF'],
    ['semicolon, UTF-8 BOM, CRLF', enc('﻿a;b\r\n1;2\r\n'), 'Semicolon · UTF-8 BOM · CRLF'],
    ['tab, UTF-8, LF', enc('a\tb\n1\t2\n'), 'Tab · UTF-8 · LF'],
    ['pipe, UTF-8, CR', enc('a|b\r1|2\r'), 'Pipe · UTF-8 · CR'],
    ['comma, UTF-16 LE, CRLF', utf16le('a,b\r\n1,2\r\n'), 'Comma · UTF-16 LE · CRLF'],
    ['comma, UTF-16 BE, LF', utf16be('a,b\n1,2\n'), 'Comma · UTF-16 BE · LF'],
  ];

  it.each(cases)('the adapter describes the file (%s)', async (_name, bytes, text) => {
    const { model } = await load(bytes);
    expect(csvStatusText(model.text!)).toBe(text);
  });

  it.each(cases)('the status line shows the file details (%s)', async (_name, bytes, text) => {
    const { model } = await load(bytes);
    renderSheetView(root, model, false, () => {}, createToolbar());
    expect(status()).toBe(text); // no selection: the details alone
    select(0, 0, 0, 1);
    expect(status()).toBe(`Count: 2 · ${text}`);
  });

  it('the VS Code status bar gets the same details', async () => {
    const sent: string[] = [];
    setStatusSink((t) => sent.push(t));
    const { model } = await load(enc('a;b\r\n1;2\r\n'));
    renderSheetView(root, model, false, () => {}, createToolbar());
    expect(sent).toEqual(['Semicolon · UTF-8 · CRLF']);
  });

  it('xlsx / ods (no file details): the status line is unchanged and nothing goes to the status bar', () => {
    const sent: string[] = [];
    setStatusSink((t) => sent.push(t));
    const model: SheetModel = {
      type: 'sheet',
      sheets: [{ name: 'S', rows: [[{ text: '1' }, { text: '2' }]], rowCount: 1, colCount: 2, merges: [], colWidths: [], truncated: false }],
    };
    renderSheetView(root, model, false, () => {}, createToolbar());
    select(0, 0, 0, 1);
    expect(status()).toBe('Average: 1.5   Count: 2   Sum: 3');
    select(0, 0);
    expect(status()).toBe('');
    expect(sent).toEqual([]);
  });
});

describe('ragged rows', () => {
  it('finds rows shorter and longer than the first row', () => {
    expect(findRagged([['a', 'b', 'c'], ['1', '2'], ['4', '5', '6'], ['7', '8', '9', '10']])).toEqual([1, 3]);
    expect(findRagged([['a'], ['1', '2']])).toEqual([1]);
    expect(findRagged([['a', 'b']])).toEqual([]);
  });

  it('counts quoted fields with delimiters or line breaks inside as one field', async () => {
    const { sheet } = await load(enc('a,b\n"x,y",z\n"line\nbreak",q\n"",""\n'));
    expect(sheet.ragged).toEqual([]);
  });

  it('ignores a final empty line', async () => {
    expect((await load(enc('a,b\n1,2\n'))).sheet.ragged).toEqual([]);
    expect((await load(enc('a,b\n1,2\n\n'))).sheet.ragged).toEqual([]);
    expect((await load(enc('a,b\n1,2'))).sheet.ragged).toEqual([]); // no final line break
    expect((await load(enc('a,b\n1,2\n3'))).sheet.ragged).toEqual([2]); // no final line break, short last row
  });

  it('follows the current rows: an edit that fills the missing field clears the mark', async () => {
    const edit: Edit = { kind: 'cell', sheet: 0, row: 1, col: 2, value: 'x', old: '' };
    const { sheet } = await load(enc('a,b,c\n1,2\n4,5,6\n7\n'), [edit]);
    expect(sheet.ragged).toEqual([3]);
  });

  it('caps the list at 10,000 rows and the status says so', () => {
    const rows = [['a', 'b'], ...Array.from({ length: 10_500 }, () => ['x'])];
    expect(findRagged(rows)).toHaveLength(10_000);
    expect(csvStatusText({ delimiter: ',', encoding: 'UTF-8', eol: 'LF' }, findRagged(rows))).toBe('Comma · UTF-8 · LF · 10,000+ rows with a different number of fields');
  });

  it('the status text adds the count of ragged rows', () => {
    const text = { delimiter: ';', encoding: 'UTF-8', eol: 'LF' } as const;
    expect(csvStatusText(text, [])).toBe('Semicolon · UTF-8 · LF');
    expect(csvStatusText(text, [4])).toBe('Semicolon · UTF-8 · LF · 1 row with a different number of fields');
    expect(csvStatusText(text, [1, 2, 9])).toBe('Semicolon · UTF-8 · LF · 3 rows with a different number of fields');
  });

  it('the view shows the count in the status line', async () => {
    const { model } = await load(enc('a,b\n1\n2,3,4\n'));
    renderSheetView(root, model, false, () => {}, createToolbar());
    expect(status()).toBe('Comma · UTF-8 · LF · 2 rows with a different number of fields');
  });

  it('marks the row headers with a tooltip giving both field counts', async () => {
    const { model } = await load(enc('a,b,c\n1,2\n4,5,6\n7,8,9,10\n'));
    renderSheetView(root, model, false, () => {}, createToolbar());
    expect(root.querySelectorAll('th.rowhead.ragged')).toHaveLength(2);
    expect(rowHead(1).classList.contains('ragged')).toBe(true);
    expect(rowHead(1).title).toBe('This row has 2 fields, the first row has 3');
    expect(rowHead(2).classList.contains('ragged')).toBe(false);
    expect(rowHead(2).title).toBe('');
    expect(rowHead(3).title).toBe('This row has 4 fields, the first row has 3');
  });

  it('marks rows in a big (virtual) sheet too', async () => {
    const lines = ['a,b'];
    for (let i = 1; i < 1500; i++) lines.push(i === 5 ? '1' : `${i},x`);
    const { model } = await load(enc(lines.join('\n') + '\n'));
    expect(model.sheets[0]!.rowCount).toBe(1500);
    renderSheetView(root, model, false, () => {}, createToolbar());
    expect(root.querySelector('table.grid')).not.toBeNull();
    expect(rowHead(5).classList.contains('ragged')).toBe(true);
    expect(rowHead(5).title).toBe('This row has 1 fields, the first row has 2');
  });

  it('the file keeps its bytes when nothing was edited', async () => {
    const src = enc('﻿a,b,c\r\n1,2\r\n"x;y",2,3,4\r\n\r\n');
    const { adapter } = await load(src);
    expect(await adapter.save()).toEqual(src);
  });
});

describe('column header tooltip', () => {
  it('shows the header text for CSV', async () => {
    const { model } = await load(enc('id,name,email\n1,Ann,ann@x\n'));
    renderSheetView(root, model, false, () => {}, createToolbar());
    expect(colHead(2).title.startsWith('C: email\n')).toBe(true);
    expect(colHead(0).title.startsWith('A: id\n')).toBe(true);
  });

  it('is updated when the header cell is edited', async () => {
    const { model } = await load(enc('id,email\n1,2\n'));
    const view = renderSheetView(root, model, false, () => {}, createToolbar());
    const edit: Edit = { kind: 'cell', sheet: 0, row: 0, col: 1, value: 'mail', old: 'email' };
    view.applyEdit(edit, { cell: { text: 'mail', style: { bold: true } } });
    expect(colHead(1).title.startsWith('B: mail\n')).toBe(true);
  });

  it('shows no header text for other sheets (xlsx / ods)', () => {
    const model: SheetModel = {
      type: 'sheet',
      sheets: [{ name: 'S', rows: [[{ text: 'email' }]], rowCount: 1, colCount: 1, merges: [], colWidths: [], truncated: false }],
    };
    renderSheetView(root, model, false, () => {}, createToolbar());
    expect(colHead(0).title).not.toContain('email');
    expect(colHead(0).title.startsWith('Click to select the column')).toBe(true);
  });
});
