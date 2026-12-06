// The reader's notes on the open e-book (kept by the host, see shared/notes.ts). Plain data; every change
// goes to the host through the sink that main.ts sets.
import { sanitizeNotes, type Note } from '../shared/notes';

let notes: Note[] = [];
let sink: ((notes: Note[]) => void) | undefined;

export function initNotes(list: unknown, save: ((notes: Note[]) => void) | undefined): void {
  notes = sanitizeNotes(list);
  sink = save;
}

export const getNotes = (): readonly Note[] => notes;

/** Replaces the notes and tells the host. */
export function setNotes(next: Note[]): void {
  notes = next;
  sink?.(next);
}

export function newNoteId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID?.() ?? `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}
