import { askClaude } from '../claude';

export interface QuizQuestion {
  question: string;
  options: string[];
  answer: number;
  explanation: string;
}

export function parseQuiz(text: string): QuizQuestion[] {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const raw = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((q): q is QuizQuestion =>
      !!q &&
      typeof q.question === 'string' &&
      Array.isArray(q.options) &&
      q.options.length >= 2 &&
      q.options.every((o: unknown) => typeof o === 'string') &&
      Number.isInteger(q.answer) &&
      q.answer >= 0 &&
      q.answer < q.options.length &&
      typeof q.explanation === 'string',
    );
  } catch {
    return [];
  }
}

export async function generateQuiz(noteContent: string, claudePath: string): Promise<QuizQuestion[]> {
  const prompt = `Write a 5-question multiple-choice quiz testing understanding of the note below.

Rules:
- Each question has exactly 4 options with one correct answer
- Wrong options must be plausible (common misconceptions), not silly
- Test understanding and application, not just word recall
- "answer" is the 0-based index of the correct option
- "explanation" is 1-2 sentences on why the answer is correct
- Return ONLY a JSON array, no other text:
[{"question": "...", "options": ["...", "...", "...", "..."], "answer": 0, "explanation": "..."}]

NOTE:
${noteContent.slice(0, 5000)}`;

  const result = await askClaude(prompt, claudePath);
  if (!result.success || !result.text) return [];
  return parseQuiz(result.text);
}
