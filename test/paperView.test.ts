// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import type { SlidesModel, TextModel } from '../src/shared/model.ts';
import { createToolbar } from '../src/webview/ui/toolbar.ts';
import { renderSlidesView } from '../src/webview/views/slidesView.ts';
import { renderTextView } from '../src/webview/views/textView.ts';
import { initViewState, viewState } from '../src/webview/viewState.ts';

const model = (rich: boolean): TextModel => ({ type: 'text', html: '<p data-p="0">Hello</p>', rich });
let root: HTMLElement;
let store: unknown;
const TITLE = 'Paper view: show the page as white paper';
const paperBtn = () => document.querySelector<HTMLButtonElement>(`button[title="${TITLE}"]`);
const page = () => root.querySelector('.page')!;

function open(m: TextModel, readonly = false) {
  const tb = createToolbar();
  document.body.prepend(tb.el);
  renderTextView(root, m, readonly, () => {}, tb);
}

beforeEach(() => {
  document.body.innerHTML = '<div id="root"></div>';
  root = document.getElementById('root')!;
  store = undefined;
  initViewState({ getState: () => store, setState: (s) => (store = s) });
});

describe('paper view', () => {
  for (const [name, rich] of [['Word (rich)', true], ['Writer (rich)', true], ['read-only text', false]] as const) {
    it(`${name}: off by default, the toggle adds and removes the class`, () => {
      open(model(rich), !rich);
      expect(paperBtn()).not.toBeNull();
      expect(paperBtn()!.getAttribute('aria-pressed')).toBe('false');
      expect(page().classList.contains('paper')).toBe(false);
      paperBtn()!.click();
      expect(page().classList.contains('paper')).toBe(true);
      expect(paperBtn()!.getAttribute('aria-pressed')).toBe('true');
      paperBtn()!.click();
      expect(page().classList.contains('paper')).toBe(false);
    });
  }

  it('is remembered in the view state and restored on re-render', () => {
    open(model(true));
    paperBtn()!.click();
    expect(viewState().paper).toBe(true);
    document.body.innerHTML = '<div id="root"></div>';
    root = document.getElementById('root')!;
    open(model(true));
    expect(page().classList.contains('paper')).toBe(true);
    expect(paperBtn()!.getAttribute('aria-pressed')).toBe('true');
    paperBtn()!.click();
    expect(viewState().paper).toBe(false);
    expect(store).toMatchObject({ paper: false });
  });

  it('does not touch the content that is saved or printed', () => {
    open(model(true));
    const before = page().innerHTML;
    paperBtn()!.click();
    expect(page().innerHTML).toBe(before);
  });

  it('slides have no paper button', () => {
    const tb = createToolbar();
    document.body.prepend(tb.el);
    renderSlidesView(root, { type: 'slides', slides: [] } as unknown as SlidesModel, tb);
    expect(paperBtn()).toBeNull();
  });
});
