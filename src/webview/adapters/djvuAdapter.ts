import type { ApplyResult, Edit, PagesModel, RenderedPage } from '../../shared/model';
import type { FormatAdapter } from './Adapter';

/** DjVu viewer (read-only). STUB: implemented by the DjVu task. */
export class DjvuAdapter implements FormatAdapter {
  readonly readonly = true;
  private bytes: Uint8Array = new Uint8Array(0);

  async load(bytes: Uint8Array): Promise<PagesModel> {
    this.bytes = bytes;
    return { type: 'pages', pages: [] };
  }

  applyEdit(_edit: Edit): ApplyResult {
    throw new Error('DjVu documents are read-only');
  }

  async save(): Promise<Uint8Array> {
    return this.bytes;
  }

  async renderPage(_page: number, _dpi: number): Promise<RenderedPage> {
    throw new Error('not implemented');
  }
}
