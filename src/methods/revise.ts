import type { ClaudeResult } from '../claude';
import type { Mistake, MistakeKind, Verdict } from '../tracking/mistakes';

export type Ask = (prompt: string) => Promise<ClaudeResult>;

export interface ReviseItem {
  mistake: Mistake;
  question: string;
  ideal: string;
}

export const KIND_LABEL: Record<MistakeKind, string> = {
  quiz: 'a quiz question you missed',
  recall: 'a recall question you scored low on',
  feynman: 'a gap in your Feynman explanation',
  socratic: 'a misconception the tutor found',
};

export function generationPrompt(noteTitle: string, context: string, mistakes: Mistake[]): string {
  const items = mistakes.map((m, i) => {
    const lines = [`[${i + 1}] ${KIND_LABEL[m.kind]}`, `What went wrong: ${m.text}`];
    if (m.wrong) lines.push(`The student's wrong answer: ${m.wrong}`);
    if (m.key) lines.push(`What is right: ${m.key}`);
    return lines.join('\n');
  }).join('\n\n');

  return `You are helping a student revise mistakes they made while studying the note "${noteTitle}". For each numbered item, write ONE new question that tests the exact idea that went wrong, approached from a different angle. Stay on that idea: do not drift to a neighbouring topic. Do not reuse the original wording and do not make the answer obvious from the question. Each question must be answerable in 1 to 3 sentences, using only what the note says. Also write the ideal answer, at most 40 words, taken from the note.

NOTE (the source of truth):
${context}

ITEMS:
${items}

Return ONLY a JSON array, no other text: [{"n": 1, "question": "...", "ideal": "..."}]`;
}

export function parseGenerated(text: string, mistakes: Mistake[]): ReviseItem[] {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    const raw = JSON.parse(m[0]) as unknown;
    if (!Array.isArray(raw)) return [];
    const items: ReviseItem[] = [];
    for (const r of raw as any[]) {
      const mistake = mistakes[Number(r?.n) - 1];
      if (mistake && typeof r.question === 'string' && r.question.trim() && typeof r.ideal === 'string') {
        items.push({ mistake, question: r.question.trim(), ideal: r.ideal.trim() });
      }
    }
    return items;
  } catch {
    return [];
  }
}

export type GenerateOutcome =
  | { ok: true; items: ReviseItem[] }
  | { ok: false; reason: 'claude'; result: ClaudeResult }
  | { ok: false; reason: 'parse'; raw: string };

export async function generateRevisionQuestions(noteTitle: string, context: string, mistakes: Mistake[], ask: Ask): Promise<GenerateOutcome> {
  const res = await ask(generationPrompt(noteTitle, context, mistakes));
  if (!res.success) return { ok: false, reason: 'claude', result: res };
  const items = parseGenerated(res.text, mistakes);
  if (items.length === 0) return { ok: false, reason: 'parse', raw: res.text };
  return { ok: true, items };
}

export function judgePrompt(item: ReviseItem, answer: string): string {
  return `You are a strict but fair tutor judging a student's answer in a revision session. The student previously made this mistake: ${item.mistake.text}

QUESTION: ${item.question}
IDEAL ANSWER (from the note): ${item.ideal}
STUDENT ANSWER: ${answer}

Judge only what the student wrote and do not fill in missing ideas for them.
- "correct": captures the key idea of the ideal answer and does not repeat the original mistake.
- "partial": goes the right direction but is vague or misses a key part.
- "wrong": incorrect, misses the point, or repeats the original mistake.
Do not flatter.

Return ONLY valid JSON, no other text: {"verdict": "correct" | "partial" | "wrong", "feedback": "<1-2 sentences naming what is right and what is missing>"}`;
}

export type JudgeOutcome =
  | { ok: true; verdict: Verdict; feedback: string }
  | { ok: false; reason: 'claude'; result: ClaudeResult }
  | { ok: false; reason: 'parse'; raw: string };

export async function judgeAnswer(item: ReviseItem, answer: string, ask: Ask): Promise<JudgeOutcome> {
  if (!answer.trim()) return { ok: true, verdict: 'wrong', feedback: 'No answer given.' };
  const res = await ask(judgePrompt(item, answer));
  if (!res.success) return { ok: false, reason: 'claude', result: res };
  const m = res.text.match(/\{[\s\S]*\}/);
  if (!m) return { ok: false, reason: 'parse', raw: res.text };
  try {
    const j = JSON.parse(m[0]);
    if (!['correct', 'partial', 'wrong'].includes(j.verdict)) return { ok: false, reason: 'parse', raw: res.text };
    return { ok: true, verdict: j.verdict as Verdict, feedback: typeof j.feedback === 'string' ? j.feedback.trim() : '' };
  } catch {
    return { ok: false, reason: 'parse', raw: res.text };
  }
}
