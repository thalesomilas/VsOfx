import type { ApplyResult, BookModel, Edit } from '../../shared/model';
import type { FormatAdapter } from './Adapter';

/** E-book reader (read-only). STUB: implemented by the EPUB task. */
export class EpubAdapter implements FormatAdapter {
  readonly readonly = true;
  private bytes: Uint8Array = new Uint8Array(0);

  async load(bytes: Uint8Array): Promise<BookModel> {
    this.bytes = bytes;
    return { type: 'book', title: '', chapters: [], toc: [] };
  }

  applyEdit(_edit: Edit): ApplyResult {
    throw new Error('E-books are read-only');
  }

  async save(): Promise<Uint8Array> {
    return this.bytes;
  }
}
