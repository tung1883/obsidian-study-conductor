import { RecallData } from '../types';
import type { ClaudeResult } from '../claude';

export interface RecallQuestion {
  question: string;
}

export interface RecallScore {
  score: number;
  feedback: string;
}

export function generateQuestions(content: string): RecallQuestion[] {
  const questions: RecallQuestion[] = [];
  const seen = new Set<string>();

  const addQ = (q: string) => {
    const key = q.toLowerCase().trim();
    if (!seen.has(key) && q.length > 10) {
      seen.add(key);
      questions.push({ question: q });
    }
  };

  // From headings: "Explain: <heading>"
  const headingRegex = /^#{1,6}\s+(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = headingRegex.exec(content)) !== null) {
    const heading = m[1].trim();
    addQ(`Explain: ${heading}`);
  }

  // From bold terms: "What is <term>?"
  const boldRegex = /\*\*([^*]{3,40})\*\*/g;
  while ((m = boldRegex.exec(content)) !== null) {
    const term = m[1].trim();
    if (!term.includes('\n')) {
      addQ(`What is ${term}?`);
    }
  }

  return questions.slice(0, 8);
}

export type ScoreOutcome =
  | { ok: true; score: RecallScore }
  | { ok: false; reason: 'claude'; result: ClaudeResult }
  | { ok: false; reason: 'parse'; raw: string };

export function recallPrompt(question: string, noteContext: string, answer: string): string {
  return `You are a strict but fair study coach scoring a student's answer to a question about their notes.

QUESTION: ${question}

NOTE (the source of truth):
${noteContext}

STUDENT ANSWER:
${answer}

How to judge:
- Score against what the note says. Credit only what the student actually wrote; do not fill in missing ideas for them.
- A vague, partial or hand-waving answer earns partial credit. An answer that contradicts the note scores low.
- Do not flatter.

Score bands: 0-29 wrong or misses the point; 30-59 partly right with key ideas missing; 60-79 mostly right with small gaps; 80-100 accurate and complete.

Return ONLY valid JSON, no other text:
{
  "score": <integer 0-100>,
  "feedback": "<2-3 sentences: what was right, and what was missing or wrong, naming the concept. Point to what the student should recall instead of restating the whole answer.>"
}`;
}

export async function scoreAnswer(
  question: string,
  noteContext: string,
  userAnswer: string,
  ask: (prompt: string) => Promise<ClaudeResult>,
): Promise<ScoreOutcome> {
  if (!userAnswer.trim()) {
    return { ok: true, score: { score: 0, feedback: 'No answer provided.' } };
  }

  const prompt = recallPrompt(question, noteContext, userAnswer);

  const result = await ask(prompt);
  if (!result.success) return { ok: false, reason: 'claude', result };

  try {
    const jsonMatch = result.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { ok: false, reason: 'parse', raw: result.text };
    const parsed = JSON.parse(jsonMatch[0]) as RecallScore;
    if (typeof parsed.score !== 'number') return { ok: false, reason: 'parse', raw: result.text };
    return {
      ok: true,
      score: {
        score: Math.max(0, Math.min(100, Math.round(parsed.score))),
        feedback: typeof parsed.feedback === 'string' ? parsed.feedback : '',
      },
    };
  } catch {
    return { ok: false, reason: 'parse', raw: result.text };
  }
}

export function computeRecallMastery(data: RecallData): number {
  if (data.questionsAnswered === 0) return 0;
  return Math.min(100, Math.round(data.lastScore));
}
