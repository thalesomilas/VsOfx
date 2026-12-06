import { describe, expect, it } from 'vitest';
import { MAX_NOTE_CHARS, MAX_NOTES, notesAsText, sanitizeNotes, sortNotes } from '../src/shared/notes.ts';

const note = (over: Record<string, unknown> = {}) => ({ id: 'a', at: 1, label: 'Chapter 2', text: 'hi', time: 5, ...over });

describe('sanitizeNotes', () => {
  it('keeps valid notes and drops everything else', () => {
    expect(sanitizeNotes([note(), null, 3, 'x', note({ id: '' }), note({ id: 'b', at: -1 }), note({ id: 'c', at: 1.5 }), note({ id: 'd', text: 5 })])).toEqual([
      { id: 'a', at: 1, label: 'Chapter 2', text: 'hi', time: 5 },
    ]);
    expect(sanitizeNotes(undefined)).toEqual([]);
    expect(sanitizeNotes({ length: 3 })).toEqual([]);
  });

  it('drops duplicate ids, caps sizes and the count', () => {
    expect(sanitizeNotes([note(), note({ text: 'again' })])).toHaveLength(1);
    const long = sanitizeNotes([note({ text: 'x'.repeat(MAX_NOTE_CHARS + 50), label: 'y'.repeat(500) })])[0]!;
    expect(long.text).toHaveLength(MAX_NOTE_CHARS);
    expect(long.label.length).toBeLessThan(200);
    const many = Array.from({ length: MAX_NOTES + 20 }, (_, i) => note({ id: `n${i}` }));
    expect(sanitizeNotes(many)).toHaveLength(MAX_NOTES);
  });

  it('keeps a position inside the chapter only when it is a usable number', () => {
    expect(sanitizeNotes([note({ frac: 0.4 })])[0]!.frac).toBe(0.4);
    expect(sanitizeNotes([note({ frac: 7 })])[0]!.frac).toBe(1);
    expect(sanitizeNotes([note({ frac: -1 })])[0]).not.toHaveProperty('frac');
    expect(sanitizeNotes([note({ frac: 'x' })])[0]).not.toHaveProperty('frac');
    expect(sanitizeNotes([note({ time: Number.NaN })])[0]!.time).toBe(0);
  });
});

describe('sorting and copying', () => {
  it('orders by place, position and time', () => {
    const list = sanitizeNotes([note({ id: 'a', at: 2 }), note({ id: 'b', at: 1, frac: 0.5 }), note({ id: 'c', at: 1, frac: 0.1 }), note({ id: 'd', at: 1, time: 1 })]);
    expect(sortNotes(list).map((n) => n.id)).toEqual(['d', 'c', 'b', 'a']);
  });

  it('writes plain text', () => {
    expect(notesAsText(sanitizeNotes([note({ text: ' hello \n' })]), 'Notes on X')).toBe('Notes on X\n\nChapter 2\nhello\n');
  });
});
