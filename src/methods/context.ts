import type { NoteDigest } from './digest';
import { digestSections, noteHash } from './digest';
import { stripFrontmatter, Section } from './chunk';
import { ensureDigest } from './explain';
import type { AskStep, DigestCache, Reporter, SourceNote } from './explain';

// Notes up to this size are sent whole. Longer ones go through their digest.
export const SMALL_NOTE = 12000;
const FOCUS_BUDGET = 14000;
const COVERAGE_BUDGET = 10000;

export interface ContextDeps {
  digests: DigestCache;
  ask: AskStep;
  reporter?: Reporter;
}

export function isLargeNote(content: string): boolean {
  return stripFrontmatter(content).trim().length > SMALL_NOTE;
}

export function hasFreshDigest(note: SourceNote, digests: DigestCache): boolean {
  return !!digests.get(note.path, noteHash(note.content));
}

const STOPWORDS = new Set((
  'the and for are but not you all any can had her was one our out has his how its may new now old see two way who did ' +
  'let put say she too use that with have this will your from they know want been good much some time very when come ' +
  'here just like long make many over such take than them well were what why which about after again also because ' +
  'before being between both could does doing down each even first into more most other should their there these ' +
  'those through under until where while would explain describe question answer note'
).split(' '));

export function tokenize(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return words.filter(w => !STOPWORDS.has(w));
}

// Ranks sections by how well they match the query: tf-idf over the text, with matches in the title weighted extra.
// Returns section indexes, best first. Sections with no match are left out.
export function rankSections(query: string, sections: Array<{ title: string; body: string }>): number[] {
  const q = [...new Set(tokenize(query))];
  if (q.length === 0 || sections.length === 0) return [];

  const counts = sections.map(s => {
    const map = new Map<string, number>();
    for (const t of tokenize(s.body)) map.set(t, (map.get(t) ?? 0) + 1);
    return map;
  });
  const titles = sections.map(s => new Set(tokenize(s.title)));
  const n = sections.length;

  const scored = sections.map((_, i) => {
    let score = 0;
    for (const term of q) {
      const df = counts.filter(c => c.has(term)).length;
      const idf = Math.log(1 + n / Math.max(1, df));
      const tf = counts[i].get(term) ?? 0;
      if (tf > 0) score += (1 + Math.log(tf)) * idf;
      if (titles[i].has(term)) score += 3 * idf;
    }
    return { i, score };
  });
  return scored.filter(s => s.score > 0).sort((a, b) => b.score - a.score || a.i - b.i).map(s => s.i);
}

function overviewBlock(digest: NoteDigest): string {
  const summaries = digest.sections.map(s => `- ${s.title}: ${s.summary}`).join('\n');
  return `NOTE OVERVIEW: ${digest.overview}\n\nSECTION SUMMARIES (whole note):\n${summaries}`;
}

function fullTextBlock(label: string, sections: Section[], indexes: number[]): string {
  const body = [...indexes].sort((a, b) => a - b).map(i => `### ${sections[i].title}\n${sections[i].text}`).join('\n\n');
  return `${label}:\n${body}`;
}

// What to show Claude when the user's own words (an explanation, an answer) are being judged against the note.
export async function focusedContext(note: SourceNote, query: string, deps: ContextDeps, budget = FOCUS_BUDGET): Promise<string> {
  const body = stripFrontmatter(note.content).trim();
  if (body.length <= SMALL_NOTE) return body;

  const digest = await ensureDigest(note, deps.digests, deps.ask, deps.reporter);
  const sections = digestSections(note.content, note.title);
  const ranked = rankSections(query, sections.map((s, i) => ({ title: s.title, body: `${s.text} ${digest.sections[i]?.summary ?? ''}` })));

  const picked: number[] = [];
  let used = 0;
  for (const i of ranked) {
    if (picked.length > 0 && used + sections[i].text.length > budget) continue;
    picked.push(i);
    used += sections[i].text.length;
  }
  if (picked.length === 0) {
    // Nothing matched: read from the start so Claude still has real text to work with.
    for (let i = 0; i < sections.length && (picked.length === 0 || used + sections[i].text.length <= budget); i++) {
      picked.push(i);
      used += sections[i].text.length;
    }
  }
  return `${overviewBlock(digest)}\n\n${fullTextBlock('FULL TEXT OF THE MOST RELEVANT SECTIONS', sections, picked)}`;
}

const rounds = new Map<string, number>();

// What to show Claude when it should write questions or cards. Each call starts further into the note,
// so repeated quizzes and card runs cover different sections instead of the same opening.
export async function coverageContext(note: SourceNote, deps: ContextDeps, budget = COVERAGE_BUDGET): Promise<string> {
  const body = stripFrontmatter(note.content).trim();
  if (body.length <= SMALL_NOTE) return body;

  const digest = await ensureDigest(note, deps.digests, deps.ask, deps.reporter);
  const sections = digestSections(note.content, note.title);

  const round = rounds.get(note.path) ?? 0;
  const start = sections.length ? (round * 2) % sections.length : 0;
  rounds.set(note.path, round + 1);

  const picked: number[] = [];
  let used = 0;
  for (let k = 0; k < sections.length; k++) {
    const i = (start + k) % sections.length;
    if (picked.length > 0 && used + sections[i].text.length > budget) break;
    picked.push(i);
    used += sections[i].text.length;
  }
  return `${overviewBlock(digest)}\n\n${fullTextBlock('FULL TEXT OF THE SECTIONS TO USE', sections, picked)}`;
}

// What to show Claude when it should summarize the whole note: the digest itself already covers every section.
export async function summaryContext(note: SourceNote, deps: ContextDeps): Promise<string> {
  const body = stripFrontmatter(note.content).trim();
  if (body.length <= SMALL_NOTE) return body;
  const digest = await ensureDigest(note, deps.digests, deps.ask, deps.reporter);
  return overviewBlock(digest);
}
