// Worker of the DjVu family (djvu-rs, WebAssembly).
import type { Format } from '../../shared/model';
import type { FormatAdapter } from '../adapters/Adapter';
import { DjvuAdapter } from '../adapters/djvuAdapter';
import { runWorker } from './core';

runWorker((format: Format): FormatAdapter => {
  if (format !== 'djvu') throw new Error(`The DjVu worker cannot open ${format} files.`);
  return new DjvuAdapter();
});
