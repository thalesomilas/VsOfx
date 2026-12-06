/**
 * Reader notes on an e-book (EPUB, DjVu). The book itself is never changed: the host keeps the notes in
 * VS Code's own storage, per file, on this computer. Both sides run every list through `sanitizeNotes`.
 */
export interface Note {
  id: string;
  /** Chapter (EPUB) or page (DjVu) the note belongs to, 0-based. */
  at: number;
  /** EPUB: how far into the chapter, 0 to 1. */
  frac?: number;
  /** Where it was taken, for example "Chapter 3 · The Whale" or "Page 12". */
  label: string;
  text: string;
  /** Milliseconds since the epoch. */
  time: number;
}

export const MAX_NOTES = 200;
export const MAX_NOTE_CHARS = 10_000;
export const MAX_NOTE_LABEL = 120;
const MAX_ID = 64;

/** The valid notes of an untrusted value (host storage, a webview message): bad entries are dropped, sizes are capped. */
export function sanitizeNotes(value: unknown): Note[] {
  if (!Array.isArray(value)) return [];
  const out: Note[] = [];
  const seen = new Set<string>();
  for (const v of value) {
    if (out.length >= MAX_NOTES) break;
    if (typeof v !== 'object' || v === null) continue;
    const n = v as Record<string, unknown>;
    const { id, at, frac, label, text, time } = n;
    if (typeof id !== 'string' || !id || id.length > MAX_ID || seen.has(id)) continue;
    if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at > 1_000_000) continue;
    if (typeof text !== 'string') continue;
    seen.add(id);
    const note: Note = {
      id,
      at,
      label: typeof label === 'string' ? label.slice(0, MAX_NOTE_LABEL) : '',
      text: text.slice(0, MAX_NOTE_CHARS),
      time: typeof time === 'number' && Number.isFinite(time) ? time : 0,
    };
    if (typeof frac === 'number' && Number.isFinite(frac) && frac > 0) note.frac = Math.min(1, frac);
    out.push(note);
  }
  return out;
}

/** Notes in reading order: by place, then by when they were written. */
export const sortNotes = (notes: readonly Note[]): Note[] =>
  [...notes].sort((a, b) => a.at - b.at || (a.frac ?? 0) - (b.frac ?? 0) || a.time - b.time);

/** Plain text of all notes, for copying out of the reader. */
export function notesAsText(notes: readonly Note[], heading: string): string {
  const parts = sortNotes(notes).map((n) => `${n.label || `Place ${n.at + 1}`}\n${n.text.trim()}`);
  return [heading, ...parts].filter(Boolean).join('\n\n') + '\n';
}
