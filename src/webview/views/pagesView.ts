import type { PagesModel, RenderedPage } from '../../shared/model';
import { createToolbar, type Toolbar } from '../ui/toolbar';
import type { View } from './types';

/** Asks the worker to draw one page (0-based) at a resolution. */
export type PageRenderer = (page: number, dpi: number) => Promise<RenderedPage>;

/** Viewer for scanned page formats such as DjVu (read-only). STUB: implemented by the DjVu task. */
export function renderPagesView(container: HTMLElement, model: PagesModel, _tb: Toolbar = createToolbar(), _render?: PageRenderer): View {
  container.replaceChildren();
  const p = document.createElement('p');
  p.textContent = `${model.pages.length} pages`;
  container.appendChild(p);
  return { applyEdit() {}, dispose() {} };
}
