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

export async function scoreAnswer(
  question: string,
  sourceNote: string,
  userAnswer: string,
  ask: (prompt: string) => Promise<ClaudeResult>,
): Promise<ScoreOutcome> {
  if (!userAnswer.trim()) {
    return { ok: true, score: { score: 0, feedback: 'No answer provided.' } };
  }

  const prompt = `You are a study coach scoring a student's answer.

QUESTION: ${question}

SOURCE MATERIAL:
${sourceNote.slice(0, 1500)}

STUDENT ANSWER:
${userAnswer}

Score the answer and return ONLY valid JSON:
{
  "score": <integer 0-100>,
  "feedback": "<2-3 sentence constructive feedback>"
}

Rules:
- score 0-100 for conceptual accuracy against the source
- Do not include any text outside the JSON`;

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
