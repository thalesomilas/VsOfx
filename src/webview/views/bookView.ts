import type { BookModel } from '../../shared/model';
import { createToolbar, type Toolbar } from '../ui/toolbar';
import type { View } from './types';

/** E-book reader (read-only). STUB: implemented by the EPUB task. */
export function renderBookView(container: HTMLElement, model: BookModel, _tb: Toolbar = createToolbar()): View {
  container.replaceChildren();
  const p = document.createElement('p');
  p.textContent = `${model.title} (${model.chapters.length} chapters)`;
  container.appendChild(p);
  return { applyEdit() {}, dispose() {} };
}
