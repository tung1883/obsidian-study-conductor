import type { ClaudeResult } from '../claude';
import type { NoteDigest } from './digest';
import { buildDigest, digestSections, noteHash } from './digest';
import { batchSections, Section } from './chunk';

export const DIRECT_LIMIT = 40000;
const READ_BUDGET = 30000;
const PART_BATCH = 15000;
const MAX_PICK = 14;
const PART_OUT_MAX = 4500;

export type DigestMode = 'auto' | 'always';

export interface StepHandle {
  meta(text: string): void;
  done(meta?: string): void;
  fail(meta?: string): void;
}

export interface Reporter {
  step(label: string): StepHandle;
}

export type AskStep = (prompt: string, step?: StepHandle) => Promise<ClaudeResult>;

export interface DigestCache {
  get(path: string, hash: string): NoteDigest | undefined;
  set(path: string, digest: NoteDigest): Promise<void>;
}

export interface SourceNote {
  path: string;
  title: string;
  content: string;
  mtime: number;
}

export interface ExplainInput {
  concept: string;
  notes: SourceNote[];
  pasted: string;
  digestMode: DigestMode;
  digests: DigestCache;
  reporter: Reporter;
  ask: AskStep;
}

export interface ExplainOutput {
  markdown: string;
  usedDigest: boolean;
  sectionsRead: number;
  sectionsTotal: number;
}

export class ClaudeFailure extends Error {
  constructor(public result: ClaudeResult) {
    super(result.detail || result.error || 'Claude failed');
  }
}

export class ParseFailure extends Error {
  constructor(public raw: string, what: string) {
    super(`Could not read Claude's reply while ${what}`);
  }
}

const must = (r: ClaudeResult): ClaudeResult => {
  if (!r.success) throw new ClaudeFailure(r);
  return r;
};

const fmt = (n: number) => n.toLocaleString('en-US');

export const VISUAL_RULES = `Visuals: pick the 1-3 visuals that best fit the content and put each right where it helps understanding.
- Mermaid diagrams in a \`\`\`mermaid block. Match type to content: flowchart TD or LR for processes and decisions; sequenceDiagram for interactions over time; stateDiagram-v2 for states and transitions; classDiagram for structure and relationships; mindmap for topic overviews; timeline for history or ordered phases.
- Mermaid syntax rules: the first line is the diagram type. Node ids are plain letters or numbers (A, B1) with the label in brackets, like A[Fetch]. Wrap any label that contains parentheses, commas, colons, slashes, quotes or symbols in double quotes, like A["Fetch (IF)"]. No HTML or markdown inside labels. No semicolons. At most 12 nodes per diagram.
- After each diagram add one sentence on how to read it.
- Use a markdown table whenever you compare three or more things across attributes.
- Use callouts for emphasis: > [!tip], > [!warning], > [!example].`;

function explainPrompt(concept: string, material: string, label: string): string {
  const hasMaterial = material.trim() !== '';
  let task: string;
  if (!concept) {
    task = 'Explain the notes below as a whole: what they cover, how the ideas connect, and the important details. Cover every major section.';
  } else if (hasMaterial) {
    task = `Explain this concept: "${concept}". Treat the material below as the main reference and stay consistent with it. Add general knowledge only where it helps understanding, and say so when you do.`;
  } else {
    task = `Explain this concept: "${concept}". No reference material was provided, so explain it accurately from your own knowledge.`;
  }
  return `You are an expert teacher writing a visually rich study note in Obsidian-flavored Markdown.

${task}

Structure:
1. A short overview of 2-3 sentences inside a > blockquote
2. ## Key Components (or ## Main Ideas): the parts or ideas, each explained in 1-3 sentences
3. ## Analogy: one vivid real-world analogy
4. ## Diagram: the visuals described below
5. ## Key Takeaways: 3-5 points inside a > [!tip] callout

${VISUAL_RULES}

Output ONLY the markdown. No preamble and do not wrap the whole answer in a code fence.${hasMaterial ? `

${label}:
${material}` : ''}`;
}

export function cleanMarkdown(text: string): string {
  let t = text.trim();
  const wrapped = t.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  if (wrapped && !wrapped[1].includes('\n```\n')) t = wrapped[1].trim();
  return t;
}

function joinNotes(notes: SourceNote[], pasted: string): string {
  const parts = notes.map(n => `### NOTE: ${n.title}\n${n.content}`);
  if (pasted.trim()) parts.push(`### PASTED MATERIAL\n${pasted.trim()}`);
  return parts.join('\n\n');
}

// Returns the saved digest for a note, building and saving it first when it is missing or the note changed.
export async function ensureDigest(note: SourceNote, digests: DigestCache, ask: AskStep, reporter?: Reporter): Promise<NoteDigest> {
  const cached = digests.get(note.path, noteHash(note.content));
  if (cached) return cached;

  const step = reporter?.step(`Build digest: ${note.title}`);
  const t0 = Date.now();
  const res = await buildDigest(
    note.content, note.title, note.mtime,
    (prompt) => ask(prompt, step),
    (done, total) => step?.meta(`part ${Math.min(done + 1, total)} of ${total}`),
  );
  if (res.ok === false) {
    step?.fail();
    if (res.reason === 'claude') throw new ClaudeFailure(res.result);
    throw new ParseFailure(res.raw, `summarizing "${note.title}"`);
  }
  await digests.set(note.path, res.digest);
  step?.done(`${res.digest.sections.length} sections, ${Math.round((Date.now() - t0) / 1000)}s`);
  return res.digest;
}

interface Prepared {
  note: SourceNote;
  digest: NoteDigest;
  sections: Section[];
}

async function prepareDigests(input: ExplainInput): Promise<Prepared[]> {
  const { notes, digests, reporter, ask } = input;
  const hashes = notes.map(n => noteHash(n.content));
  const cached = notes.map((n, i) => digests.get(n.path, hashes[i]));
  const check = reporter.step('Check saved digests');
  check.done(`${cached.filter(Boolean).length} of ${notes.length} ready`);

  const out: Prepared[] = [];
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    const digest = cached[i] ?? await ensureDigest(note, digests, ask, reporter);
    out.push({ note, digest, sections: digestSections(note.content, note.title) });
  }
  return out;
}

function parsePicks(text: string): string[] | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    return Array.isArray(j.sections) ? j.sections.map(String) : null;
  } catch {
    return null;
  }
}

async function selectSections(input: ExplainInput, prepared: Prepared[]): Promise<{ picked: Array<{ title: string; text: string }>; total: number }> {
  const step = input.reporter.step('Pick sections relevant to the concept');
  const total = prepared.reduce((s, p) => s + p.sections.length, 0);

  const catalog = prepared.map((p, i) => {
    const lines = p.digest.sections.map((s, j) => `${i + 1}.${j + 1} [${fmt(s.chars)} chars] ${s.title}: ${s.summary}`);
    return `NOTE ${i + 1}: ${p.note.title}\nOverview: ${p.digest.overview}\n${lines.join('\n')}`;
  }).join('\n\n');

  const res = must(await input.ask(
    `Concept to explain: "${input.concept}"

Below are digests of the user's notes. Choose which sections should be read in full to explain the concept well. Prefer sections that directly cover it, plus any that give needed background. At most ${MAX_PICK} sections.
Return ONLY JSON, no other text: {"sections": ["1.2", "2.1"]}

${catalog}`, step));
  const ids = parsePicks(res.text);
  if (!ids) { step.fail(); throw new ParseFailure(res.text, 'choosing sections'); }

  const picked: Array<{ title: string; text: string }> = [];
  let chars = 0;
  const take = (i: number, j: number) => {
    const sec = prepared[i]?.sections[j];
    if (!sec || chars + sec.text.length > READ_BUDGET) return;
    chars += sec.text.length;
    picked.push({ title: `${prepared[i].note.title} > ${sec.title}`, text: sec.text });
  };
  for (const id of ids) {
    const m = id.match(/^(\d+)\.(\d+)$/);
    if (m) take(Number(m[1]) - 1, Number(m[2]) - 1);
  }
  if (picked.length === 0) {
    // Claude picked nothing usable: fall back to reading in order until the budget is full.
    prepared.forEach((p, i) => p.sections.forEach((_, j) => take(i, j)));
  }
  step.done(`${picked.length} of ${total} sections, ${fmt(chars)} chars`);
  return { picked, total };
}

async function explainWholeParts(input: ExplainInput, prepared: Prepared[]): Promise<{ material: string; label: string; total: number }> {
  const all: Array<{ title: string; text: string }> = [];
  for (const p of prepared) for (const s of p.sections) all.push({ title: `${p.note.title} > ${s.title}`, text: s.text });
  if (input.pasted.trim()) all.push({ title: 'Pasted material', text: input.pasted.trim() });

  const overviews = prepared.map(p => `${p.note.title}: ${p.digest.overview}`).join('\n');
  const batches = batchSections(all, PART_BATCH);
  if (batches.length <= 1) {
    return { material: `NOTE OVERVIEWS:\n${overviews}\n\nFULL TEXT:\n${all.map(s => `### ${s.title}\n${s.text}`).join('\n\n')}`, label: 'MATERIAL', total: all.length };
  }

  let partials: string[] = [];
  for (let k = 0; k < batches.length; k++) {
    const step = input.reporter.step(`Explain part ${k + 1} of ${batches.length}`);
    const body = batches[k].map(s => `### ${s.title}\n${s.text}`).join('\n\n');
    const res = must(await input.ask(
      `Explain this part of the user's notes as compact plain Markdown with short headings and bullets. Keep the key facts, terms, formulas and examples, but be concise: at most ${PART_OUT_MAX} characters. No diagrams and no preamble.\n\n${body}`, step));
    partials.push(res.text.trim());
    step.done(`${fmt(res.text.length)} chars`);
  }

  // Merge in groups until the combined explanations fit one final call. Each merge shrinks its group,
  // and the loop stops if a round cannot group anything together.
  for (let round = 0; round < 4 && partials.join('\n\n').length > READ_BUDGET; round++) {
    const groups = batchSections(partials.map(text => ({ text })), PART_BATCH);
    if (groups.length >= partials.length) break;
    const merged: string[] = [];
    for (let g = 0; g < groups.length; g++) {
      if (groups[g].length === 1) { merged.push(groups[g][0].text); continue; }
      const step = input.reporter.step(`Combine explanations ${g + 1} of ${groups.length}`);
      const res = must(await input.ask(
        `Combine these partial explanations into one coherent, compact Markdown explanation of at most ${PART_OUT_MAX} characters. Keep the key facts. No diagrams and no preamble.\n\n${groups[g].map(x => x.text).join('\n\n')}`, step));
      merged.push(res.text.trim());
      step.done(`${fmt(res.text.length)} chars`);
    }
    partials = merged;
  }
  return { material: `NOTE OVERVIEWS:\n${overviews}\n\nDETAILED EXPLANATIONS OF EACH PART:\n${partials.join('\n\n')}`, label: 'MATERIAL', total: all.length };
}

export interface GatheredMaterial {
  material: string;
  label: string;
  usedDigest: boolean;
  sectionsRead: number;
  sectionsTotal: number;
}

// Reads the user's sources into the text Claude will work from: everything directly when it is short, otherwise
// through digests (relevant sections for a concept, or explained parts for whole sources).
export async function gatherMaterial(input: ExplainInput): Promise<GatheredMaterial> {
  const concept = input.concept.trim();
  const pasted = input.pasted.slice(0, DIRECT_LIMIT);
  const total = input.notes.reduce((s, n) => s + n.content.length, 0) + pasted.length;
  const useDigest = input.notes.length > 0 && (input.digestMode === 'always' || total > DIRECT_LIMIT);

  let material: string;
  let label = 'MATERIAL';
  let sectionsRead = 0;
  let sectionsTotal = 0;

  if (!useDigest) {
    material = joinNotes(input.notes, pasted);
    sectionsRead = sectionsTotal = input.notes.length + (pasted.trim() ? 1 : 0);
  } else {
    const prepared = await prepareDigests(input);
    if (concept) {
      const { picked, total: t } = await selectSections(input, prepared);
      const overviews = prepared.map(p => `${p.note.title}: ${p.digest.overview}`).join('\n');
      const body = picked.map(s => `### ${s.title}\n${s.text}`).join('\n\n');
      material = `NOTE OVERVIEWS:\n${overviews}\n\nSECTIONS READ IN FULL:\n${body}${pasted.trim() ? `\n\n### PASTED MATERIAL\n${pasted.trim()}` : ''}`;
      sectionsRead = picked.length;
      sectionsTotal = t;
    } else {
      const whole = await explainWholeParts({ ...input, pasted }, prepared);
      material = whole.material;
      label = whole.label;
      sectionsRead = sectionsTotal = whole.total;
    }
  }

  return { material, label, usedDigest: useDigest, sectionsRead, sectionsTotal };
}

export async function explain(input: ExplainInput): Promise<ExplainOutput> {
  const concept = input.concept.trim();
  const gathered = await gatherMaterial(input);
  const step = input.reporter.step('Write explanation with diagrams');
  const res = must(await input.ask(explainPrompt(concept, gathered.material, gathered.label), step));
  step.done(`${fmt(res.text.length)} chars`);
  return { markdown: cleanMarkdown(res.text), usedDigest: gathered.usedDigest, sectionsRead: gathered.sectionsRead, sectionsTotal: gathered.sectionsTotal };
}
