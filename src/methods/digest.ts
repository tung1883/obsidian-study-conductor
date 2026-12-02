import { askClaude, ClaudeResult } from '../claude';
import { Section, splitNote, batchSections, hashText, stripFrontmatter } from './chunk';

export const SECTION_MAX = 12000;
const BATCH_MAX = 15000;

export interface DigestSection {
  title: string;
  summary: string;
  chars: number;
}

export interface NoteDigest {
  hash: string;
  mtime: number;
  overview: string;
  sections: DigestSection[];
  builtAt: number;
}

export type DigestResult =
  | { ok: true; digest: NoteDigest }
  | { ok: false; reason: 'claude'; result: ClaudeResult }
  | { ok: false; reason: 'parse'; raw: string };

export type Ask = (prompt: string, step?: string) => Promise<ClaudeResult>;

export function digestSections(content: string, noteTitle: string): Section[] {
  return splitNote(content, SECTION_MAX, { splitTop: true }, noteTitle);
}

export function noteHash(content: string): string {
  return hashText(stripFrontmatter(content));
}

function extractJson(text: string): any | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

export async function buildDigest(
  content: string,
  noteTitle: string,
  mtime: number,
  ask: Ask,
  onProgress?: (done: number, total: number) => void,
): Promise<DigestResult> {
  const sections = digestSections(content, noteTitle);
  const hash = noteHash(content);
  if (sections.length === 0) {
    return { ok: true, digest: { hash, mtime, overview: '', sections: [], builtAt: Date.now() } };
  }

  const batches = batchSections(sections, BATCH_MAX);
  const summaries = new Map<Section, string>();
  let overview = '';
  let done = 0;
  onProgress?.(0, batches.length);

  for (const batch of batches) {
    const single = batches.length === 1;
    const listed = batch.map((s, i) => `[${i + 1}] ${s.title}\n${s.text}`).join('\n\n');
    const prompt = `Summarize each numbered section of a study note. For each section write 1-2 sentences capturing its key facts, terms, names and numbers. Be specific, not vague.${single ? ' Also write a 2-3 sentence overview of the whole note.' : ''}

Return ONLY valid JSON, no other text:
{${single ? '"overview": "...", ' : ''}"sections": [{"n": 1, "summary": "..."}]}

SECTIONS:
${listed}`;
    const res = await ask(prompt, `Digest part ${done + 1} of ${batches.length}`);
    if (!res.success) return { ok: false, reason: 'claude', result: res };
    const json = extractJson(res.text);
    if (!json || !Array.isArray(json.sections)) return { ok: false, reason: 'parse', raw: res.text };
    batch.forEach((s, i) => {
      const found = json.sections.find((x: any) => x && x.n === i + 1);
      summaries.set(s, typeof found?.summary === 'string' ? found.summary.trim() : '');
    });
    if (single && typeof json.overview === 'string') overview = json.overview.trim();
    done += 1;
    onProgress?.(done, batches.length);
  }

  if (!overview) {
    const list = sections.map(s => `- ${s.title}: ${summaries.get(s) ?? ''}`).join('\n');
    const res = await ask(`Write a 2-3 sentence overview of a study note from its section summaries. Return only the overview text.\n\n${list}`, 'Digest overview');
    if (!res.success) return { ok: false, reason: 'claude', result: res };
    overview = res.text.trim();
  }

  return {
    ok: true,
    digest: {
      hash,
      mtime,
      overview,
      sections: sections.map(s => ({ title: s.title, summary: summaries.get(s) ?? '', chars: s.text.length })),
      builtAt: Date.now(),
    },
  };
}
