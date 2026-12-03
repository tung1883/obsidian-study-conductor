import type { SourceNote } from './explain';

export const MAX_SOURCE_CHARS = 400000;
const MIN_READABLE = 200;

export interface PageFetch {
  status: number;
  text: string;
  contentType: string;
}

export type FetchPage = (url: string) => Promise<PageFetch>;

export class SourceError extends Error {}

export function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const DROP = 'script,style,noscript,svg,iframe,form,nav,footer,aside,button,select,input,textarea,template,[role="navigation"],[role="banner"],[aria-hidden="true"]';
const BLOCKS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'BLOCKQUOTE', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY', 'UL', 'OL', 'DL', 'DD', 'DT', 'HEADER']);

function walk(node: Node, out: string[]) {
  if (node.nodeType === 3) { out.push((node.textContent ?? '').replace(/\s+/g, ' ')); return; }
  if (node.nodeType !== 1) return;
  const el = node as Element;
  const tag = el.tagName;

  if (/^H[1-6]$/.test(tag)) {
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text) out.push(`\n\n${'#'.repeat(Math.min(6, Number(tag[1])))} ${text}\n\n`);
    return;
  }
  if (tag === 'PRE') { out.push(`\n\n\`\`\`\n${(el.textContent ?? '').replace(/\n+$/, '')}\n\`\`\`\n\n`); return; }
  if (tag === 'BR') { out.push('\n'); return; }
  if (tag === 'TR') {
    const cells = Array.from(el.querySelectorAll('th,td')).map(c => (c.textContent ?? '').replace(/\s+/g, ' ').trim());
    out.push(`\n${cells.join(' | ')}\n`);
    return;
  }
  if (tag === 'LI') {
    out.push('\n- ');
    el.childNodes.forEach(c => walk(c, out));
    out.push('\n');
    return;
  }
  const block = BLOCKS.has(tag);
  if (block) out.push('\n\n');
  el.childNodes.forEach(c => walk(c, out));
  if (block) out.push('\n\n');
}

function tidy(text: string): string {
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^(- .*)\n\n(?=- )/gm, '$1\n')
    .trim();
}

// Turns an HTML page into readable markdown-like text: headings, paragraphs, lists, code and tables.
export function htmlToText(html: string, parse: (html: string) => Document): { title: string; text: string } {
  const doc = parse(html);
  const title = (doc.querySelector('meta[property="og:title"]')?.getAttribute('content')
    ?? doc.querySelector('title')?.textContent
    ?? doc.querySelector('h1')?.textContent
    ?? '').replace(/\s+/g, ' ').trim();

  doc.querySelectorAll(DROP).forEach(el => el.remove());

  // Prefer the main article; fall back to the largest block of text.
  const candidates = Array.from(doc.querySelectorAll('article, main, [role="main"]'));
  let root: Element = doc.body ?? doc.documentElement;
  if (candidates.length) {
    root = candidates.reduce((best, el) => ((el.textContent ?? '').length > (best.textContent ?? '').length ? el : best));
    if ((root.textContent ?? '').length < MIN_READABLE) root = doc.body ?? doc.documentElement;
  }

  const out: string[] = [];
  walk(root, out);
  return { title, text: tidy(out.join('')) };
}

export async function fetchUrlSource(url: string, fetchPage: FetchPage, parse: (html: string) => Document, now = Date.now()): Promise<SourceNote> {
  const clean = url.trim();
  if (!isHttpUrl(clean)) throw new SourceError('Enter a full web address starting with http:// or https://.');

  let page: PageFetch;
  try {
    page = await fetchPage(clean);
  } catch (e) {
    throw new SourceError(`Could not reach that address: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (page.status >= 400) throw new SourceError(`The site answered with an error (status ${page.status}).`);

  const type = page.contentType.toLowerCase();
  if (type.includes('pdf')) throw new SourceError('That address is a PDF. Download it and add it as a PDF instead.');

  let title: string;
  let text: string;
  if (type.includes('text/plain') || type.includes('markdown')) {
    title = clean;
    text = page.text.trim();
  } else {
    ({ title, text } = htmlToText(page.text, parse));
  }
  if (text.length < MIN_READABLE) {
    throw new SourceError('That page has very little readable text. It may need JavaScript, a login, or block automated requests.');
  }

  const host = new URL(clean).hostname.replace(/^www\./, '');
  return { path: clean, title: title ? `${title} (${host})` : host, content: text.slice(0, MAX_SOURCE_CHARS), mtime: now };
}

// ---- PDF ----

interface PdfItem { str: string; transform: number[]; width: number; height: number; hasEOL?: boolean }
interface PdfPage { getTextContent(): Promise<{ items: PdfItem[] }> }
interface PdfDoc { numPages: number; getPage(n: number): Promise<PdfPage>; getMetadata?(): Promise<{ info?: { Title?: string } }> }
export interface PdfJsLike { getDocument(src: { data: ArrayBuffer | Uint8Array }): { promise: Promise<PdfDoc> } }

interface Line { text: string; height: number; y: number }

function pageLines(items: PdfItem[]): Line[] {
  const lines: Line[] = [];
  let cur: { parts: string[]; height: number; y: number; endX: number } | null = null;
  const flush = () => {
    if (cur) {
      const text = cur.parts.join('').replace(/\s+/g, ' ').trim();
      if (text) lines.push({ text, height: cur.height, y: cur.y });
    }
    cur = null;
  };
  for (const it of items) {
    if (typeof it.str !== 'string') continue;
    const x = it.transform[4];
    const y = it.transform[5];
    const h = it.height || Math.abs(it.transform[3]) || 10;
    if (!cur || Math.abs(y - cur.y) > Math.max(1.5, h * 0.4)) {
      flush();
      cur = { parts: [], height: h, y, endX: x };
    }
    const gap = x - cur.endX;
    const prev = cur.parts[cur.parts.length - 1] ?? '';
    if (cur.parts.length && gap > h * 0.15 && !prev.endsWith(' ') && !it.str.startsWith(' ')) cur.parts.push(' ');
    cur.parts.push(it.str);
    cur.height = Math.max(cur.height, h);
    cur.endX = x + (it.width || 0);
    if (it.hasEOL) flush();
  }
  flush();
  return lines;
}

// Extracts a PDF's text. Lines set noticeably larger than the body text become headings, so the digest and the
// splitter get real structure. Page markers are kept as plain lines.
export async function extractPdfText(
  pdfjs: PdfJsLike,
  data: ArrayBuffer | Uint8Array,
  fallbackTitle: string,
  onProgress?: (page: number, total: number) => void,
): Promise<{ title: string; text: string; pages: number }> {
  const doc = await pdfjs.getDocument({ data }).promise;
  const pages: Line[][] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    pages.push(pageLines(content.items));
    onProgress?.(p, doc.numPages);
  }

  // Body text size = the height that covers the most characters.
  const weight = new Map<number, number>();
  for (const lines of pages) for (const l of lines) {
    const key = Math.round(l.height * 2) / 2;
    weight.set(key, (weight.get(key) ?? 0) + l.text.length);
  }
  const body = [...weight.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;

  const out: string[] = [];
  pages.forEach((lines, i) => {
    out.push(`\n\n(page ${i + 1})\n\n`);
    let prevY: number | null = null;
    let prevH = body;
    let para = '';
    const endPara = () => { if (para) { out.push(`${para}\n\n`); para = ''; } };
    for (const l of lines) {
      const isHeading = l.height >= body * 1.18 && l.text.length <= 120 && /[A-Za-z]/.test(l.text);
      if (isHeading) {
        endPara();
        out.push(`\n## ${l.text}\n\n`);
      } else {
        if (prevY !== null && Math.abs(prevY - l.y) > prevH * 1.7) endPara();
        para = para.endsWith('-') ? para.slice(0, -1) + l.text : (para ? `${para} ${l.text}` : l.text);
      }
      prevY = l.y;
      prevH = l.height;
    }
    endPara();
  });

  let title = fallbackTitle;
  try {
    const meta = await doc.getMetadata?.();
    if (meta?.info?.Title?.trim()) title = meta.info.Title.trim();
  } catch { /* title is optional */ }

  const text = tidy(out.join(''));
  if (text.replace(/\(page \d+\)/g, '').trim().length < MIN_READABLE) {
    throw new SourceError('This PDF has no readable text. It may be a scan, which needs OCR.');
  }
  return { title, text: text.slice(0, MAX_SOURCE_CHARS), pages: doc.numPages };
}
