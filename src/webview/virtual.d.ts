declare module 'virtual:worker-source' {
  /** dist/worker-<family>.raw.js as a JavaScript string (inlined by esbuild.mjs). */
  const source: string;
  export default source;
}

declare module 'djvu-rs-wasm' {
  /** WebAssembly binary inlined as bytes by esbuild (alias of djvu-rs/scalar/djvu_rs_bg.wasm, loader 'binary', djvu worker only). */
  const bytes: Uint8Array<ArrayBuffer>;
  export default bytes;
}

declare module 'virtual:pdf-worker-source' {
  /** pdfjs-dist/legacy/build/pdf.worker.min.mjs as a JavaScript string (inlined by esbuild.mjs). */
  const source: string;
  export default source;
}
