import type { QuizQuestion } from './quiz';

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];

export function sanitizeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Untitled';
}

export function timestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// How a source is written in frontmatter: vault notes and PDFs as links, web pages as their address.
export function sourceRef(path: string): string {
  return /^https?:\/\//.test(path) || path.startsWith('pdf:') ? path : `[[${path.replace(/\.md$/, '')}]]`;
}

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim();
const wikiLink = (path: string) => JSON.stringify(`[[${path.replace(/\.md$/, '')}]]`);

// A quiz as a study sheet: questions with options, and each answer folded away in a callout.
export function quizNoteContent(
  title: string,
  sourcePath: string,
  questions: QuizQuestion[],
  score: { correct: number; total: number } | null,
  stamp = timestamp(),
): string {
  const front = [
    '---',
    'type: quiz',
    `source: ${wikiLink(sourcePath)}`,
    `generated: ${JSON.stringify(stamp)}`,
    score ? `score: ${JSON.stringify(`${score.correct}/${score.total}`)}` : null,
    '---',
  ].filter((l): l is string => l !== null).join('\n');

  const body = questions.map((q, i) => {
    const options = q.options.map((o, j) => `- **${LETTERS[j] ?? j + 1}.** ${oneLine(o)}`).join('\n');
    const letter = LETTERS[q.answer] ?? String(q.answer + 1);
    const answer = [
      '> [!success]- Answer',
      `> **${letter}.** ${oneLine(q.options[q.answer] ?? '')}`,
      '>',
      `> ${oneLine(q.explanation)}`,
    ].join('\n');
    return `## ${i + 1}. ${oneLine(q.question)}\n\n${options}\n\n${answer}`;
  }).join('\n\n');

  return `${front}\n\n# ${title} quiz\n\n${body}\n`;
}

// Starting content for a note that only holds flashcards; appendCardsToNote adds the "## Flashcards" section.
export function flashcardsNoteSkeleton(title: string, sourcePath: string, stamp = timestamp()): string {
  return [
    '---',
    'type: flashcards',
    `source: ${wikiLink(sourcePath)}`,
    `generated: ${JSON.stringify(stamp)}`,
    '---',
    '',
    `# ${title} flashcards`,
    '',
  ].join('\n');
}
