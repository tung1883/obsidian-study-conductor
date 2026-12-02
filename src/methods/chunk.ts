export interface Section {
  title: string;
  text: string;
}

export interface SplitOptions {
  // Split at the shallowest heading level even when the note is short (used for digests).
  splitTop?: boolean;
}

const FENCE = /^\s*(```|~~~)/;

export function stripFrontmatter(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

export function hashText(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16) + ':' + s.length;
}

interface Piece { heading: string | null; text: string }

// Splits text at headings of exactly `level`, ignoring headings inside code fences.
function splitAtLevel(text: string, level: number): Piece[] | null {
  const re = new RegExp(`^#{${level}}\\s+(.*)$`);
  const lines = text.split('\n');
  const pieces: Piece[] = [];
  let cur: string[] = [];
  let curHeading: string | null = null;
  let inFence = false;
  let found = false;

  const flush = () => {
    const body = cur.join('\n');
    if (body.trim() !== '' || curHeading !== null) pieces.push({ heading: curHeading, text: body });
    cur = [];
  };

  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    const m = !inFence ? line.match(re) : null;
    if (m) {
      found = true;
      flush();
      curHeading = m[1].trim();
      cur.push(line);
    } else {
      cur.push(line);
    }
  }
  flush();
  return found ? pieces : null;
}

// Splits into blocks separated by blank lines; a fenced code block or table stays one block.
function toBlocks(text: string): string[] {
  const blocks: string[] = [];
  let cur: string[] = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) inFence = !inFence;
    if (!inFence && line.trim() === '' && !FENCE.test(line)) {
      if (cur.length) { blocks.push(cur.join('\n')); cur = []; }
    } else {
      cur.push(line);
    }
  }
  if (cur.length) blocks.push(cur.join('\n'));
  return blocks;
}

function hardSplit(block: string, max: number): string[] {
  const out: string[] = [];
  let rest = block;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf('. ', max) + 1;
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

function splitByParagraphs(title: string, text: string, max: number): Section[] {
  const parts: string[] = [];
  let cur = '';
  for (const block of toBlocks(text)) {
    for (const piece of block.length > max ? hardSplit(block, max) : [block]) {
      if (cur && cur.length + piece.length + 2 > max) { parts.push(cur); cur = ''; }
      cur = cur ? `${cur}\n\n${piece}` : piece;
    }
  }
  if (cur) parts.push(cur);
  if (parts.length <= 1) return [{ title, text: parts[0] ?? text }];
  return parts.map((p, i) => ({ title: `${title} (part ${i + 1} of ${parts.length})`, text: p }));
}

function splitSection(title: string, text: string, max: number, fromLevel: number, force: boolean): Section[] {
  if (!force && text.length <= max) return [{ title, text }];

  for (let level = fromLevel; level <= 6; level++) {
    const pieces = splitAtLevel(text, level);
    if (!pieces) continue;
    const hasBody = (p: Piece) => p.text.split('\n').some(l => l.trim() !== '' && !/^#{1,6}\s/.test(l));
    const useful = pieces.filter(p => p.heading !== null || hasBody(p));
    if (useful.length < 2) continue;
    const out: Section[] = [];
    for (const p of useful) {
      const t = p.heading === null ? (title ? `${title} (intro)` : 'Intro') : (title ? `${title} > ${p.heading}` : p.heading);
      out.push(...splitSection(t, p.text, max, level + 1, false));
    }
    return out;
  }
  return splitByParagraphs(title, text, max);
}

export function splitNote(content: string, maxChars: number, opts: SplitOptions = {}, noteTitle = ''): Section[] {
  const body = stripFrontmatter(content).replace(/\r\n/g, '\n').trim();
  if (!body) return [];
  return splitSection(noteTitle, body, maxChars, 1, opts.splitTop === true);
}

// Groups consecutive sections into batches whose total size stays under maxChars.
export function batchSections<T extends { text: string }>(sections: T[], maxChars: number): T[][] {
  const batches: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const s of sections) {
    if (cur.length && size + s.text.length > maxChars) { batches.push(cur); cur = []; size = 0; }
    cur.push(s);
    size += s.text.length;
  }
  if (cur.length) batches.push(cur);
  return batches;
}
