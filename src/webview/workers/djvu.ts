// Worker of the DjVu family (djvu-rs, WebAssembly). The WebAssembly binary is embedded in this bundle by esbuild
// (loader 'binary'): the CSP has connect-src 'none', so nothing could be fetched.
import type { Format } from '../../shared/model';
import type { FormatAdapter } from '../adapters/Adapter';
import { DjvuAdapter } from '../adapters/djvuAdapter';
import wasm from 'djvu-rs-wasm';
import { runWorker } from './core';

runWorker((format: Format): FormatAdapter => {
  if (format !== 'djvu') throw new Error(`The DjVu worker cannot open ${format} files.`);
  return new DjvuAdapter(wasm);
});
