import { strToU8, zipSync, type Zippable } from 'fflate';
import { describe, expect, it } from 'vitest';
import { EpubAdapter } from '../src/webview/adapters/epubAdapter.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const CONTAINER = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
const xhtml = (body: string) => `<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>x</title><style>p{color:red}</style><script>alert(1)</script></head><body>${body}</body></html>`;

function zip(files: Record<string, string | Uint8Array>): Uint8Array {
  const z: Zippable = {};
  for (const [k, v] of Object.entries(files)) z[k] = typeof v === 'string' ? strToU8(v) : v;
  return zipSync(z);
}

function epub3(extra: Record<string, string | Uint8Array> = {}): Uint8Array {
  return zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': CONTAINER,
    'OEBPS/content.opf': `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>My Book</dc:title><dc:creator>Ann Author</dc:creator><dc:creator>Other</dc:creator></metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/><item id="c3" href="text/ch3.xhtml" media-type="application/xhtml+xml"/><item id="img" href="images/pic.png" media-type="image/png"/></manifest>
<spine><itemref idref="c1"/><itemref idref="c2" linear="no"/><itemref idref="c3"/></spine></package>`,
    'OEBPS/nav.xhtml': xhtml(`<nav epub:type="toc"><ol><li><a href="text/ch%201.xhtml">One</a><ol><li><a href="text/ch%201.xhtml#sec">Section</a></li></ol></li><li><a href="text/ch2.xhtml">Two</a></li><li><a href="elsewhere.xhtml">Gone</a></li></ol></nav>`),
    'OEBPS/text/ch 1.xhtml': xhtml(
      `<h1 id="top" onclick="evil()" style="color:red">One</h1><p id="sec" class="x">Hello <b>bold</b> <a href="ch2.xhtml#target">next</a> <a href="#top">up</a> <a href="https://example.org/a">web</a> <a href="javascript:alert(1)">js</a> <a href="missing.xhtml">miss</a></p><img src="../images/pic.png" alt="A pic"/><img src="http://evil.example/x.png" alt="remote"/><blockquote>Quote</blockquote><script>alert(2)</script><svg><script>x</script></svg>`,
    ),
    'OEBPS/text/ch2.xhtml': xhtml(`<p>Two</p><p id="target">Target</p>`),
    'OEBPS/text/ch3.xhtml': xhtml(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="../images/pic.png" width="10" height="10"/></svg>`),
    'OEBPS/images/pic.png': PNG,
    ...extra,
  });
}

describe('EpubAdapter', () => {
  it('reads metadata, spine order and sanitized chapters (EPUB 3)', async () => {
    const bytes = epub3();
    const a = new EpubAdapter();
    const m = await a.load(bytes);
    expect(m.type).toBe('book');
    expect(m.title).toBe('My Book');
    expect(m.author).toBe('Ann Author');
    expect(m.chapters).toHaveLength(3);
    const c0 = m.chapters[0]!.html;
    expect(c0).toContain('<h1 id="c0-top">One</h1>');
    expect(c0).toContain('id="c0-sec"');
    expect(c0).toContain('<blockquote>Quote</blockquote>');
    expect(m.chapters[1]!.html).toContain('id="c1-target"');
    // links
    expect(c0).toContain('<a data-target="1#c1-target">next</a>');
    expect(c0).toContain('<a data-target="0#c0-top">up</a>');
    expect(c0).toContain('data-href="https://example.org/a"');
    expect(c0).not.toContain('javascript');
    expect(c0).not.toMatch(/ href=/);
    expect(c0).toContain('miss</');
    expect(c0).not.toContain('missing.xhtml');
    // images
    expect(c0).toContain('<img src="data:image/png;base64,iVBORwECAwQ=" alt="A pic">');
    expect(c0).not.toContain('evil.example');
    expect(c0).toContain('[remote]');
    expect(m.chapters[2]!.html).toContain('<img src="data:image/png;base64,');
    // stripped
    for (const html of m.chapters.map((c) => c.html)) {
      expect(html).not.toMatch(/<script|<style|<svg|onclick|style=|alert|class=/i);
    }
    // read-only, unchanged bytes
    expect(a.readonly).toBe(true);
    expect(() => a.applyEdit({ kind: 'text', op: 'noop' } as never)).toThrow(/read-only/);
    expect(await a.save()).toBe(bytes);
  });

  it('builds the table of contents from the nav document', async () => {
    const m = await new EpubAdapter().load(epub3());
    expect(m.toc).toEqual([
      { label: 'One', depth: 0, chapter: 0 },
      { label: 'Section', depth: 1, chapter: 0, anchor: 'c0-sec' },
      { label: 'Two', depth: 0, chapter: 1 },
    ]);
  });

  it('reads an EPUB 2 book with nested NCX navPoints', async () => {
    const bytes = zip({
      'META-INF/container.xml': CONTAINER,
      'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Old</dc:title></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="a" href="a.html" media-type="application/xhtml+xml"/><item id="b" href="b.html" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="a"/><itemref idref="b"/></spine></package>`,
      'OEBPS/toc.ncx': `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap><navPoint id="1"><navLabel><text>Part</text></navLabel><content src="a.html"/><navPoint id="2"><navLabel><text>Sub</text></navLabel><content src="b.html#s"/></navPoint></navPoint></navMap></ncx>`,
      'OEBPS/a.html': '<html><body><p>A &nbsp; text<br></p></body></html>',
      'OEBPS/b.html': xhtml('<h2 id="s">B</h2>'),
    });
    const m = await new EpubAdapter().load(bytes);
    expect(m.title).toBe('Old');
    expect(m.author).toBeUndefined();
    expect(m.chapters).toHaveLength(2);
    expect(m.chapters[0]!.html).toContain('A');
    expect(m.toc).toEqual([
      { label: 'Part', depth: 0, chapter: 0 },
      { label: 'Sub', depth: 1, chapter: 1, anchor: 'c1-s' },
    ]);
  });

  it('has an empty contents list without nav or NCX', async () => {
    const bytes = zip({
      'META-INF/container.xml': CONTAINER,
      'OEBPS/content.opf': `<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>`,
      'OEBPS/a.xhtml': xhtml('<p>x</p>'),
    });
    const m = await new EpubAdapter().load(bytes);
    expect(m.toc).toEqual([]);
    expect(m.title).toBe('');
  });

  it('skips images over the size limit and keeps the alt text', async () => {
    const big = new Uint8Array(4 * 1024 * 1024 + 1);
    const m = await new EpubAdapter().load(epub3({ 'OEBPS/images/pic.png': big }));
    expect(m.chapters[0]!.html).toContain('[A pic]');
    expect(m.chapters[0]!.html).not.toContain('<img');
  });

  it('refuses DRM-protected books but accepts obfuscated fonts', async () => {
    const enc = (alg: string) =>
      `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="${alg}"/><enc:CipherData><enc:CipherReference URI="OEBPS/f.otf"/></enc:CipherData></enc:EncryptedData></encryption>`;
    await expect(new EpubAdapter().load(epub3({ 'META-INF/encryption.xml': enc('http://www.w3.org/2001/04/xmlenc#aes128-cbc') }))).rejects.toThrow('This e-book is protected (DRM) and cannot be shown.');
    const ok = await new EpubAdapter().load(epub3({ 'META-INF/encryption.xml': enc('http://www.idpf.org/2008/embedding') }));
    expect(ok.chapters).toHaveLength(3);
  });

  it('reports damaged files clearly', async () => {
    await expect(new EpubAdapter().load(zip({ 'a.txt': 'x' }))).rejects.toThrow(/container\.xml is missing/);
    await expect(new EpubAdapter().load(zip({ 'META-INF/container.xml': CONTAINER }))).rejects.toThrow(/package document/);
    await expect(new EpubAdapter().load(new Uint8Array([1, 2, 3, 4, 5]))).rejects.toThrow('This file is not a valid EPUB e-book.');
  });

  it('loads a large novel quickly', async () => {
    const para = '<p>' + 'Lorem ipsum dolor sit amet, <em>consectetur</em> adipiscing elit. '.repeat(10) + '</p>';
    const files: Record<string, string | Uint8Array> = { 'META-INF/container.xml': CONTAINER };
    let manifest = '';
    let spine = '';
    for (let i = 0; i < 40; i++) {
      files[`OEBPS/c${i}.xhtml`] = xhtml(para.repeat(200));
      manifest += `<item id="i${i}" href="c${i}.xhtml" media-type="application/xhtml+xml"/>`;
      spine += `<itemref idref="i${i}"/>`;
    }
    files['OEBPS/content.opf'] = `<package xmlns="http://www.idpf.org/2007/opf"><manifest>${manifest}</manifest><spine>${spine}</spine></package>`;
    const bytes = zip(files);
    const t = performance.now();
    const m = await new EpubAdapter().load(bytes);
    expect(m.chapters).toHaveLength(40);
    expect(performance.now() - t).toBeLessThan(10000);
  });
});
