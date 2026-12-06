import type { Format } from '../shared/model';

/** Which format worker (dist/worker-<family>.js) opens a format. */
export type WorkerFamily = 'sheet' | 'doc' | 'pdf' | 'djvu';
/** Every family; esbuild.mjs builds one worker per entry (test/packaging.test.ts keeps both lists in step). */
export const WORKER_FAMILIES: readonly WorkerFamily[] = ['sheet', 'doc', 'pdf', 'djvu'];

export function workerFamily(format: Format): WorkerFamily {
  switch (format) {
    case 'xlsx':
    case 'ods':
    case 'csv':
      return 'sheet';
    case 'pdf':
      return 'pdf';
    case 'djvu':
      return 'djvu';
    default:
      return 'doc';
  }
}
