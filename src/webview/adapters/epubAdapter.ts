import { fromByteArray } from '../../shared/base64';
import type { ApplyResult, BookModel, Edit } from '../../shared/model';
import { BOOK_TAGS, parseHtmlFragment, sanitizeChildren } from '../sanitize';
import type { FormatAdapter } from './Adapter';
import { parseXml } from './xml';
import { isZip, optionalText, readZip, type ZipEntries } from './zip';

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_TOTAL = 40 * 1024 * 1024;
const XLINK = 'http://www.w3.org/1999/xlink';
const FONT_OBFUSCATION = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']);
const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const IMAGE_TYPES = new Set(Object.values(IMAGE_MIME));
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

interface Item {
  href: string;
  type: string;
  properties: string[];
}

/** E-book reader (read-only): chapters as sanitized HTML, table of contents from the nav document or NCX. */
export class EpubAdapter implements FormatAdapter {
  readonly readonly = true;
  private bytes: Uint8Array = new Uint8Array(0);

  async load(bytes: Uint8Array): Promise<BookModel> {
    this.bytes = bytes;
    if (!isZip(bytes)) throw new Error('This file is not a valid EPUB e-book.');
    const entries = readZip(bytes);
    checkEncryption(entries);

    const container = optionalText(entries, 'META-INF/container.xml');
    if (!container) throw new Error('This EPUB is damaged: META-INF/container.xml is missing.');
    const rootfile = all(parseXml(container), 'rootfile')[0]?.getAttribute('full-path');
    if (!rootfile) throw new Error('This EPUB is damaged: the container names no package document.');
    const opfPath = normalize(safeDecode(rootfile));
    const opfText = optionalText(entries, opfPath);
    if (!opfText) throw new Error(`This EPUB is damaged: the package document "${opfPath}" is missing.`);
    const opf = parseXml(opfText);

    const manifest = new Map<string, Item>();
    for (const it of all(opf, 'item')) {
      const id = it.getAttribute('id');
      const href = it.getAttribute('href');
      if (id && href) {
        manifest.set(id, {
          href: resolve(opfPath, href),
          type: (it.getAttribute('media-type') ?? '').toLowerCase(),
          properties: (it.getAttribute('properties') ?? '').split(/\s+/).filter(Boolean),
        });
      }
    }
    const mediaByPath = new Map<string, string>();
    for (const it of manifest.values()) mediaByPath.set(it.href, it.type);

    const metadata = all(opf, 'metadata')[0];
    const meta = (name: string) => (metadata ? all(metadata, name)[0]?.textContent?.replace(/\s+/g, ' ').trim() : undefined) || undefined;

    // spine: readable documents that exist in the archive, in order (linear="no" included)
    const chapterPaths: string[] = [];
    for (const ref of all(opf, 'itemref')) {
      const item = manifest.get(ref.getAttribute('idref') ?? '');
      if (!item || !entries[item.href]) continue;
      if (item.type && !/^(application\/xhtml\+xml|text\/html|image\/svg\+xml|application\/xml|text\/xml)$/.test(item.type)) continue;
      chapterPaths.push(item.href);
    }
    const chapterOf = new Map<string, number>();
    chapterPaths.forEach((p, i) => chapterOf.set(p, i));

    const images = new ImageLoader(entries, mediaByPath);
    const chapters = chapterPaths.map((path, i) => ({ html: chapterHtml(entries, path, i, chapterOf, images) }));
    const toc = tableOfContents(entries, opf, manifest, chapterOf);

    const model: BookModel = { type: 'book', title: meta('title') ?? '', chapters, toc };
    const author = meta('creator');
    if (author) model.author = author;
    const language = meta('language');
    if (language && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(language)) model.language = language;
    return model;
  }

  applyEdit(_edit: Edit): ApplyResult {
    throw new Error('E-books are read-only');
  }

  async save(): Promise<Uint8Array> {
    return this.bytes;
  }
}

// ---- helpers ----------------------------------------------------------------

/** All descendant elements with this (lower-case) local name, in any namespace. */
function all(root: Document | Element, local: string): Element[] {
  const out: Element[] = [];
  const list = root.getElementsByTagName('*');
  for (let i = 0; i < list.length; i++) {
    const e = list[i]!;
    if ((e.localName || e.nodeName).toLowerCase() === local) out.push(e);
  }
  return out;
}

function children(el: Element, local: string): Element[] {
  const out: Element[] = [];
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && ((n as Element).localName || n.nodeName).toLowerCase() === local) out.push(n as Element);
  }
  return out;
}

const squash = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '..') parts.pop();
    else if (seg !== '.' && seg !== '') parts.push(seg);
  }
  return parts.join('/');
}

/** Resolves an href relative to the part that contains it; query and fragment are dropped. */
function resolve(fromPart: string, href: string): string {
  const path = safeDecode(href.replace(/[?#].*$/, ''));
  if (path.startsWith('/')) return normalize(path);
  return normalize(fromPart.split('/').slice(0, -1).join('/') + '/' + path);
}

function fragmentOf(href: string): string {
  const i = href.indexOf('#');
  return i < 0 ? '' : safeDecode(href.slice(i + 1));
}

function checkEncryption(entries: ZipEntries): void {
  const xml = optionalText(entries, 'META-INF/encryption.xml');
  if (!xml) return;
  let doc: Document;
  try {
    doc = parseXml(xml);
  } catch {
    return;
  }
  for (const m of all(doc, 'encryptionmethod')) {
    if (!FONT_OBFUSCATION.has(m.getAttribute('Algorithm') ?? '')) throw new Error('This e-book is protected (DRM) and cannot be shown.');
  }
}

class ImageLoader {
  private total = 0;
  private cache = new Map<string, string | null>();
  constructor(
    private entries: ZipEntries,
    private media: Map<string, string>,
  ) {}

  /** Data URI for the image at `href` (relative to `from`), or null when missing, unsupported or over the limits. */
  load(from: string, href: string): string | null {
    const path = resolve(from, href);
    const hit = this.cache.get(path);
    if (hit !== undefined) return hit;
    let uri: string | null = null;
    const data = this.entries[path];
    if (data && data.length <= MAX_IMAGE_BYTES && this.total + data.length <= MAX_IMAGE_TOTAL) {
      const declared = this.media.get(path) ?? '';
      const mime = IMAGE_TYPES.has(declared) ? declared : IMAGE_MIME[path.split('.').pop()?.toLowerCase() ?? ''];
      if (mime) {
        this.total += data.length;
        uri = `data:${mime};base64,${fromByteArray(data)}`;
      }
    }
    this.cache.set(path, uri);
    return uri;
  }
}

/** Replaces images and SVG cover pages by `<img>` with a data URI, or by their alt text. Works on the parsed tree. */
function prepareTree(root: Element, path: string, images: ImageLoader): void {
  const doc = root.ownerDocument;
  for (const img of Array.from(root.getElementsByTagName('img'))) {
    const src = (img.getAttribute('src') ?? '').trim();
    if (/^data:/i.test(src)) continue; // checked by the sanitizer
    const uri = src && !SCHEME.test(src) && !src.startsWith('//') ? images.load(path, src) : null;
    if (uri) img.setAttribute('src', uri);
    else {
      const alt = img.getAttribute('alt') ?? '';
      if (alt) img.parentNode?.replaceChild(doc.createTextNode(`[${alt}]`), img);
      else img.parentNode?.removeChild(img);
    }
  }
  for (const svg of Array.from(root.getElementsByTagName('svg'))) {
    const image = all(svg, 'image')[0];
    const href = image && (image.getAttributeNS(XLINK, 'href') || image.getAttribute('xlink:href') || image.getAttribute('href'));
    const uri = href && !SCHEME.test(href) && !href.startsWith('//') ? images.load(path, href) : null;
    if (uri) {
      const img = doc.createElement('img');
      img.setAttribute('src', uri);
      img.setAttribute('alt', svg.getAttribute('aria-label') ?? '');
      svg.parentNode?.replaceChild(img, svg);
    } else svg.parentNode?.removeChild(svg);
  }
  // anchors that only carry an id become spans, so the id survives the sanitizer
  for (const a of Array.from(root.getElementsByTagName('a'))) {
    if (a.hasAttribute('href') || !a.getAttribute('id')) continue;
    const span = doc.createElement('span');
    span.setAttribute('id', a.getAttribute('id')!);
    while (a.firstChild) span.appendChild(a.firstChild);
    a.parentNode?.replaceChild(span, a);
  }
}

function chapterHtml(entries: ZipEntries, path: string, index: number, chapterOf: Map<string, number>, images: ImageLoader): string {
  const source = new TextDecoder('utf-8')
    .decode(entries[path]!)
    .replace(/^﻿/, '')
    .replace(/<\?xml[^>]*\?>/i, '')
    .replace(/<!DOCTYPE[^>]*>/i, '');
  const root = parseHtmlFragment(source);
  const body = root.getElementsByTagName('body')[0] ?? all(root, 'body')[0] ?? root;
  if (/<(img|svg|a)\b/i.test(source)) prepareTree(body, path, images); // plain text chapters need no tree pass
  const prefix = `c${index}-`;
  return sanitizeChildren(body, {
    extraTags: BOOK_TAGS,
    attrs(el) {
      const id = el.getAttribute('id');
      return id ? { id: prefix + id } : undefined;
    },
    internalLink(el) {
      const href = (el.getAttribute('href') ?? '').trim();
      if (!href || /^(https?:\/\/|mailto:)/i.test(href)) return undefined; // external: the sanitizer keeps it as data-href
      const target = SCHEME.test(href) ? undefined : href.startsWith('#') ? index : chapterOf.get(resolve(path, href));
      if (target === undefined) return ''; // not a place in this book: the link becomes plain text
      const frag = fragmentOf(href);
      return frag ? `${target}#c${target}-${frag}` : String(target);
    },
  });
}

// ---- table of contents ------------------------------------------------------

type TocEntry = BookModel['toc'][number];

function tableOfContents(entries: ZipEntries, opf: Document, manifest: Map<string, Item>, chapterOf: Map<string, number>): TocEntry[] {
  try {
    const nav = [...manifest.values()].find((m) => m.properties.includes('nav') && entries[m.href]);
    if (nav) {
      const toc = navToc(optionalText(entries, nav.href) ?? '', nav.href, chapterOf);
      if (toc.length) return toc;
    }
    const spineToc = all(opf, 'spine')[0]?.getAttribute('toc');
    const ncx = (spineToc ? manifest.get(spineToc) : undefined) ?? [...manifest.values()].find((m) => m.type === 'application/x-dtbncx+xml');
    if (ncx && entries[ncx.href]) return ncxToc(optionalText(entries, ncx.href) ?? '', ncx.href, chapterOf);
  } catch {
    /* a damaged contents list is not worth failing the book */
  }
  return [];
}

function entryFor(label: string, href: string, from: string, depth: number, chapterOf: Map<string, number>): TocEntry | undefined {
  const chapter = chapterOf.get(resolve(from, href));
  if (chapter === undefined || !label) return undefined;
  const frag = fragmentOf(href);
  const e: TocEntry = { label, depth, chapter };
  if (frag) e.anchor = `c${chapter}-${frag}`;
  return e;
}

function navToc(source: string, path: string, chapterOf: Map<string, number>): TocEntry[] {
  const root = parseHtmlFragment(source.replace(/<\?xml[^>]*\?>/i, '').replace(/<!DOCTYPE[^>]*>/i, ''));
  const navs = all(root, 'nav');
  const nav = navs.find((n) => (n.getAttribute('epub:type') ?? n.getAttribute('type') ?? '').split(/\s+/).includes('toc')) ?? navs[0];
  const out: TocEntry[] = [];
  const walkList = (list: Element, depth: number) => {
    for (const li of children(list, 'li')) {
      const link = children(li, 'a')[0];
      const label = squash((link ?? children(li, 'span')[0])?.textContent);
      const href = link?.getAttribute('href');
      const e = href ? entryFor(label, href, path, depth, chapterOf) : undefined;
      if (e) out.push(e);
      for (const sub of [...children(li, 'ol'), ...children(li, 'ul')]) walkList(sub, depth + 1);
    }
  };
  if (nav) for (const list of [...children(nav, 'ol'), ...children(nav, 'ul')]) walkList(list, 0);
  return out;
}

function ncxToc(source: string, path: string, chapterOf: Map<string, number>): TocEntry[] {
  const map = all(parseXml(source), 'navmap')[0];
  const out: TocEntry[] = [];
  const walk = (parent: Element, depth: number) => {
    for (const point of children(parent, 'navpoint')) {
      const label = squash(children(point, 'navlabel')[0]?.textContent);
      const src = children(point, 'content')[0]?.getAttribute('src');
      const e = src ? entryFor(label, src, path, depth, chapterOf) : undefined;
      if (e) out.push(e);
      walk(point, depth + 1);
    }
  };
  if (map) walk(map, 0);
  return out;
}
