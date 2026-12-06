// @vitest-environment jsdom
// Keyboard: Ctrl+Arrow, Home / End, Page Up / Down (K1) and fill down / right (K2), with the adapters, save and reload.
import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it } from 'vitest';
import { inverseEdit, isEdit, type ApplyResult, type Edit, type Format, type SheetModel } from '../src/shared/model.ts';
import { translateFormula } from '../src/shared/refShift.ts';
import { createAdapter } from '../src/webview/adapters/index.ts';
import { createToolbar, type Toolbar } from '../src/webview/ui/toolbar.ts';
import { renderSheetView } from '../src/webview/views/sheetView.ts';
import { zip } from './helpers/fixtures.ts';

let root: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
});

const enc = (s: string) => new TextEncoder().encode(s);

/** 6 rows, 4 columns; "x" is a filled cell. */
const NAV = [
  ['x', 'x', '', ''],
  ['x', '', 'x', ''],
  ['x', 'x', '', ''],
  ['', '', '', ''],
  ['x', '', 'x', ''],
  ['', '', '', 'x'],
];

async function navBytes(format: Format): Promise<Uint8Array> {
  if (format === 'csv') return enc(NAV.map((r) => r.join(',')).join('\n') + '\n');
  if (format === 'ods') return odsBytes(NAV);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('S');
  NAV.forEach((row, r) => row.forEach((v, c) => v !== '' && (ws.getCell(r + 1, c + 1).value = v)));
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

/** A one-sheet ODS file from text cells (the fixtures do not offer a generic one). */
function odsBytes(rows: string[][]): Uint8Array {
  const ns =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
    'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"';
  const mime = 'application/vnd.oasis.opendocument.spreadsheet';
  const cell = (v: string) => (v === '' ? '<table:table-cell/>' : `<table:table-cell office:value-type="string"><text:p>${v}</text:p></table:table-cell>`);
  const body = rows.map((row) => `<table:table-row>${row.map(cell).join('')}</table:table-row>`).join('');
  return zip(
    {
      mimetype: mime,
      'content.xml': `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${ns} office:version="1.3"><office:body><office:spreadsheet><table:table table:name="S">${body}</table:table></office:spreadsheet></office:body></office:document-content>`,
      'META-INF/manifest.xml': `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="${mime}"/></manifest:manifest>`,
    },
    ['content.xml', 'META-INF/manifest.xml', 'mimetype'],
  );
}

/** What a user would see / type in every cell of the first sheet. */
const grid = (m: SheetModel, sheet = 0) => {
  const s = m.sheets[sheet]!;
  return Array.from({ length: s.rowCount }, (_, r) => Array.from({ length: s.colCount }, (_, c) => s.rows[r]?.[c]?.input ?? s.rows[r]?.[c]?.text ?? ''));
};

/** A view wired to an adapter the way main.ts does it, with an undo stack. */
async function session(format: Format, bytes: Uint8Array, readonly = false) {
  const adapter = createAdapter(format);
  const model = (await adapter.load(bytes, [])) as SheetModel;
  const tb: Toolbar = createToolbar();
  document.body.append(tb.el);
  const done: Edit[] = [];
  const show = (e: Edit, res: ApplyResult): void => {
    if (e.kind === 'batch') e.edits.forEach((x, i) => show(x, res.batch?.[i] ?? {}));
    else view.applyEdit(e, res);
  };
  const run = (e: Edit) => show(e, adapter.applyEdit(e));
  const view = renderSheetView(
    root,
    model,
    readonly,
    (e) => {
      expect(isEdit(e)).toBe(true);
      done.push(e);
      run(e);
    },
    tb,
  );
  return {
    adapter,
    model,
    view,
    done,
    undo() {
      run(inverseEdit(done.pop()!));
    },
    async reload() {
      return (await createAdapter(format).load(await adapter.save(), [])) as SheetModel;
    },
  };
}

const td = (r: number, c: number) => root.querySelector<HTMLElement>(`td[data-r="${r}"][data-c="${c}"]`)!;
const mouse = (el: Element, type: string, init: MouseEventInit = {}) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, ...init }));
/** Mouse selection of a cell, or of a range (second corner with Shift). */
const selectCell = (r: number, c: number, r2 = r, c2 = c) => {
  mouse(td(r, c), 'mousedown');
  if (r !== r2 || c !== c2) mouse(td(r2, c2), 'mousedown', { shiftKey: true });
};

/** Dispatches a key on the grid (as the browser does) and returns the event to check preventDefault. */
function key(k: string, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean; alt?: boolean } = {}): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key: k,
    ctrlKey: !!mods.ctrl,
    metaKey: !!mods.meta,
    shiftKey: !!mods.shift,
    altKey: !!mods.alt,
    bubbles: true,
    cancelable: true,
  });
  root.querySelector('.grid-scroll')!.dispatchEvent(ev);
  return ev;
}

/** Active cell (0-based) and selected size, read from the name box ("B3  (2R × 3C)"). */
function cursor() {
  const m = /^([A-Z]+)(\d+)(?:\s+\((\d+)R × (\d+)C\))?/.exec(root.querySelector('.name-box')!.textContent!)!;
  return { c: m[1]!.charCodeAt(0) - 65, r: Number(m[2]) - 1, rows: Number(m[3] ?? 1), cols: Number(m[4] ?? 1) };
}
const at = (r: number, c: number) => ({ r, c, rows: 1, cols: 1 });

describe.each<Format>(['xlsx', 'ods', 'csv'])('%s: keyboard navigation (K1)', (format) => {
  it('Ctrl+Down stops at the end of a run, at the next filled cell, and at the last row', async () => {
    await session(format, await navBytes(format));
    selectCell(0, 0);
    key('ArrowDown', { ctrl: true });
    expect(cursor()).toEqual(at(2, 0)); // end of the run A1:A3
    key('ArrowDown', { ctrl: true });
    expect(cursor()).toEqual(at(4, 0)); // A3 is filled, A4 is empty: the next filled cell is A5
    key('ArrowDown', { ctrl: true });
    expect(cursor()).toEqual(at(5, 0)); // nothing below: the last row
    key('ArrowDown', { ctrl: true });
    expect(cursor()).toEqual(at(5, 0)); // stays at the edge
  });

  it('Ctrl+Up from an empty cell goes to the next filled cell above; at the top it stays', async () => {
    await session(format, await navBytes(format));
    selectCell(3, 0);
    key('ArrowUp', { ctrl: true });
    expect(cursor()).toEqual(at(2, 0));
    selectCell(5, 0);
    key('ArrowUp', { ctrl: true });
    expect(cursor()).toEqual(at(4, 0));
    selectCell(0, 0);
    key('ArrowUp', { ctrl: true });
    expect(cursor()).toEqual(at(0, 0));
  });

  it('Ctrl+Right and Ctrl+Left follow the same rules across columns', async () => {
    await session(format, await navBytes(format));
    selectCell(0, 0);
    key('ArrowRight', { ctrl: true });
    expect(cursor()).toEqual(at(0, 1)); // run A1:B1, C1 empty
    key('ArrowRight', { ctrl: true });
    expect(cursor()).toEqual(at(0, 3)); // no filled cell to the right: the last column
    key('ArrowLeft', { ctrl: true });
    expect(cursor()).toEqual(at(0, 1)); // D1 and C1 are empty: the filled B1
    key('ArrowLeft', { ctrl: true });
    expect(cursor()).toEqual(at(0, 0));
    selectCell(5, 0);
    key('ArrowRight', { ctrl: true });
    expect(cursor()).toEqual(at(5, 3)); // from an empty row start, the only filled cell
  });

  it('Ctrl+Shift+Down extends the selection from the active cell', async () => {
    await session(format, await navBytes(format));
    selectCell(0, 0);
    key('ArrowDown', { ctrl: true, shift: true });
    expect(cursor()).toEqual({ r: 0, c: 0, rows: 3, cols: 1 });
    key('ArrowDown', { ctrl: true, shift: true });
    expect(cursor()).toEqual({ r: 0, c: 0, rows: 5, cols: 1 });
  });

  it('uses Cmd (meta) like Ctrl and calls preventDefault on every handled key', async () => {
    await session(format, await navBytes(format));
    selectCell(0, 0);
    const ev = key('ArrowDown', { meta: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(cursor()).toEqual(at(2, 0));
    expect(key('ArrowRight', { ctrl: true }).defaultPrevented).toBe(true);
  });

  it('Home and End: row start, last used column of the row (0 for an empty row)', async () => {
    await session(format, await navBytes(format));
    selectCell(1, 2);
    key('Home');
    expect(cursor()).toEqual(at(1, 0));
    key('End');
    expect(cursor()).toEqual(at(1, 2)); // C2 is the last filled cell of row 2
    selectCell(0, 0);
    key('End');
    expect(cursor()).toEqual(at(0, 1));
    selectCell(3, 2);
    key('End');
    expect(cursor()).toEqual(at(3, 0)); // empty row
  });

  it('Shift+Home and Shift+End extend the selection', async () => {
    await session(format, await navBytes(format));
    selectCell(2, 1);
    key('Home', { shift: true });
    expect(cursor()).toEqual({ r: 2, c: 1, rows: 1, cols: 2 });
    selectCell(0, 0);
    key('End', { shift: true });
    expect(cursor()).toEqual({ r: 0, c: 0, rows: 1, cols: 2 });
  });

  it('Ctrl+Home goes to A1, Ctrl+End to the last row and column; Ctrl+Shift+End extends', async () => {
    await session(format, await navBytes(format));
    selectCell(4, 2);
    key('Home', { ctrl: true });
    expect(cursor()).toEqual(at(0, 0));
    key('End', { ctrl: true });
    expect(cursor()).toEqual(at(5, 3));
    key('Home', { ctrl: true, shift: true });
    expect(cursor()).toEqual({ r: 5, c: 3, rows: 6, cols: 4 });
    selectCell(0, 0);
    key('End', { ctrl: true, shift: true });
    expect(cursor()).toEqual({ r: 0, c: 0, rows: 6, cols: 4 });
  });

  it('Page Down / Up move 20 rows (the fallback without a scroll area size), Shift extends', async () => {
    await session(format, await navBytes(format));
    selectCell(0, 0);
    key('PageDown');
    expect(cursor()).toEqual(at(20, 0));
    key('PageUp');
    expect(cursor()).toEqual(at(0, 0));
    key('PageDown', { shift: true });
    expect(cursor()).toEqual({ r: 0, c: 0, rows: 21, cols: 1 });
  });

  it('leaves Ctrl+Page Up / Down to VS Code (switch editor tabs)', async () => {
    await session(format, await navBytes(format));
    selectCell(2, 1);
    const ev = key('PageDown', { ctrl: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(key('PageUp', { ctrl: true }).defaultPrevented).toBe(false);
    expect(cursor()).toEqual(at(2, 1));
  });

  it('does nothing while a cell is being edited', async () => {
    const s = await session(format, await navBytes(format));
    selectCell(0, 0);
    key('Enter'); // starts the edit of A1
    expect(root.querySelector('td.editing input')).not.toBeNull();
    key('ArrowDown', { ctrl: true });
    key('End', { ctrl: true });
    key('PageDown');
    expect(cursor()).toEqual(at(0, 0));
    expect(s.done).toHaveLength(0);
  });
});

describe('keyboard: fill down / right (K2)', () => {
  /** A1 `=B1*2+$B$1`, B1:B3 = 5, 6, 7; A4 `=A1*2+$B$1`. */
  async function formulaBytes(): Promise<Uint8Array> {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('S');
    ws.getCell('A1').value = { formula: 'B1*2+$B$1', result: 15 };
    ws.getCell('B1').value = 5;
    ws.getCell('B2').value = 6;
    ws.getCell('B3').value = 7;
    ws.getCell('A4').value = { formula: 'A1*2+$B$1', result: 35 };
    return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  }
  const col = (m: SheetModel, c: number) => grid(m).map((row) => row[c] ?? '');

  it('Ctrl+D over A1:A3 copies the top cell down with shifted references; one undo step restores', async () => {
    const s = await session('xlsx', await formulaBytes());
    const before = grid(s.model);
    selectCell(0, 0, 2, 0);
    const ev = key('d', { ctrl: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(s.model.sheets[0]!.rows[1]![0]!.input).toBe('=B2*2+$B$1');
    expect(s.model.sheets[0]!.rows[2]![0]!.input).toBe('=B3*2+$B$1');
    expect(s.done).toHaveLength(1);
    expect(s.done[0]!.kind).toBe('batch');
    if (s.done[0]!.kind === 'batch') expect(s.done[0]!.edits).toHaveLength(2);
    s.undo();
    expect(grid(s.model)).toEqual(before);
    expect(col(s.model, 0)).toEqual(['=B1*2+$B$1', '', '', '=A1*2+$B$1']);
  });

  it('saves and reloads the filled formulas', async () => {
    const s = await session('xlsx', await formulaBytes());
    selectCell(0, 0, 2, 0);
    key('d', { ctrl: true });
    const saved = await s.reload();
    expect(saved.sheets[0]!.rows[1]![0]!.formula).toBe('B2*2+$B$1');
    expect(saved.sheets[0]!.rows[2]![0]!.formula).toBe('B3*2+$B$1');
    expect(saved.sheets[0]!.rows[0]![0]!.formula).toBe('B1*2+$B$1');
  });

  it('a single selected cell copies from the cell above', async () => {
    const s = await session('xlsx', await formulaBytes());
    selectCell(1, 0);
    key('d', { ctrl: true });
    expect(s.model.sheets[0]!.rows[1]![0]!.input).toBe('=B2*2+$B$1');
    expect(s.done).toHaveLength(1);
  });

  it('on the first row there is nothing above: no edit, but the key is taken', async () => {
    const s = await session('xlsx', await formulaBytes());
    selectCell(0, 0);
    expect(key('d', { ctrl: true }).defaultPrevented).toBe(true);
    expect(s.done).toHaveLength(0);
  });

  it('Ctrl+R over A4:C4 copies the left cell right; $B$1 stays', async () => {
    const s = await session('xlsx', await formulaBytes());
    const before = grid(s.model);
    selectCell(3, 0, 3, 2);
    expect(key('r', { ctrl: true }).defaultPrevented).toBe(true);
    expect(s.model.sheets[0]!.rows[3]![1]!.input).toBe('=B1*2+$B$1');
    expect(s.model.sheets[0]!.rows[3]![2]!.input).toBe('=C1*2+$B$1');
    expect(s.done).toHaveLength(1);
    s.undo();
    // the sheet may have grown by a column (C4); the values are back
    expect(grid(s.model).map((row) => row.slice(0, 2))).toEqual(before.map((row) => row.slice(0, 2)));
    expect(col(s.model, 2)).toEqual(['', '', '', '']);
  });

  it('a single selected cell copies from the column on its left (Ctrl+R); column A has nothing to its left', async () => {
    const s = await session('xlsx', await formulaBytes());
    selectCell(3, 1); // B4 from A4
    key('r', { ctrl: true });
    expect(s.model.sheets[0]!.rows[3]![1]!.input).toBe('=B1*2+$B$1');
    expect(s.done).toHaveLength(1);
    selectCell(0, 0);
    key('r', { ctrl: true });
    expect(s.done).toHaveLength(1);
  });

  it('a multi-row selection copies its top row into the rows below (not the row above it)', async () => {
    const s = await session('xlsx', await formulaBytes());
    selectCell(0, 1, 2, 1); // B1:B3 = 5, 6, 7
    key('d', { ctrl: true });
    expect(col(s.model, 1)).toEqual(['5', '5', '5', '']); // row 4 (A4 is in it) is not touched
    expect(grid(await s.reload()).map((row) => row[1])).toEqual(['5', '5', '5', '']);
  });

  it('does nothing in a read-only view', async () => {
    const s = await session('xlsx', await formulaBytes(), true);
    selectCell(0, 0, 2, 0);
    key('d', { ctrl: true });
    expect(s.done).toHaveLength(0);
  });

  it('CSV: copies the text as it is, without shifting', async () => {
    const s = await session('csv', enc('a,=B1*2\n,\n,\n'));
    selectCell(0, 1, 2, 1);
    key('d', { ctrl: true });
    expect(col(s.model, 1)).toEqual(['=B1*2', '=B1*2', '=B1*2']);
    expect(s.done).toHaveLength(1);
    expect(grid(await s.reload())[2]![1]).toBe('=B1*2');
  });
});

describe('translateFormula', () => {
  it('moves relative references by the distance', () => {
    expect(translateFormula('B1*2', 1, 0)).toBe('B2*2');
    expect(translateFormula('B1*2', 0, 2)).toBe('D1*2');
    expect(translateFormula('SUM(B2:B4)', 1, 0)).toBe('SUM(B3:B5)');
    expect(translateFormula('AA10+Z9', 2, 1)).toBe('AB12+AA11');
  });

  it('keeps $-anchored parts (absolute column, absolute row, both)', () => {
    expect(translateFormula('$B$1+B1', 1, 0)).toBe('$B$1+B2');
    expect(translateFormula('$A1', 3, 2)).toBe('$A4');
    expect(translateFormula('A$1', 3, 1)).toBe('B$1');
    expect(translateFormula('SUM($B2:B$4)', 1, 1)).toBe('SUM($B3:C$4)');
  });

  it('shifts sheet-qualified references, quoted sheet names included', () => {
    expect(translateFormula("Other!B2+'My Sheet'!C3", 1, 0)).toBe("Other!B3+'My Sheet'!C4");
  });

  it('does not touch text in double quotes', () => {
    expect(translateFormula('"B1"&B1', 1, 0)).toBe('"B1"&B2');
    expect(translateFormula('"say ""A1"""&A1', 1, 0)).toBe('"say ""A1"""&A2');
  });

  it('leaves whole-column and whole-row references and function names alone', () => {
    expect(translateFormula('SUM(A:A)+SUM(1:1)', 1, 1)).toBe('SUM(A:A)+SUM(1:1)');
    expect(translateFormula('LOG10(B1)', 1, 0)).toBe('LOG10(B2)');
  });

  it('becomes #REF! when the reference would leave the sheet', () => {
    expect(translateFormula('B1', -1, 0)).toBe('#REF!');
    expect(translateFormula('A2', 0, -1)).toBe('#REF!');
    expect(translateFormula('SUM(B1:B2)', -1, 0)).toBe('SUM(#REF!)');
    expect(translateFormula('B2', -1, 0)).toBe('B1');
  });

  it('returns the formula unchanged for a zero move', () => {
    expect(translateFormula('$A$1+B1', 0, 0)).toBe('$A$1+B1');
  });
});
