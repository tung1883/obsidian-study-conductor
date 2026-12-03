import { askClaude } from '../claude';

export interface GeneratedCard {
  front: string;
  back: string;
}

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, ' ').trim();

export function parseGeneratedCards(text: string): GeneratedCard[] {
  const match = text.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const raw = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((c): c is GeneratedCard =>
        !!c && typeof c.front === 'string' && typeof c.back === 'string' && c.front.trim() !== '' && c.back.trim() !== '')
      .map(c => ({ front: oneLine(c.front), back: oneLine(c.back) }));
  } catch {
    return [];
  }
}

export async function generateFlashcards(noteContext: string, claudePath: string, existingFronts: string[] = []): Promise<GeneratedCard[]> {
  const existing = existingFronts.length
    ? `\nThe note already has cards with these fronts. Do not repeat or rephrase them, cover other material:\n${existingFronts.slice(0, 60).map(f => `- ${f}`).join('\n')}\n`
    : '';
  const prompt = `Create spaced-repetition flashcards from the note below.

Rules:
- 5 to 12 cards covering the most important facts, definitions, and relationships
- Each front is a specific question that has one clear answer; each back is a short answer (under 30 words)
- One idea per card, no yes/no questions, and each card must make sense on its own without the note
- Return ONLY a JSON array, no other text: [{"front": "...", "back": "..."}]
${existing}
NOTE:
${noteContext}`;

  const result = await askClaude(prompt, claudePath);
  if (!result.success || !result.text) return [];
  return parseGeneratedCards(result.text);
}

// Appends new cards under a "## Flashcards" heading, skipping fronts already in the note.
export function appendCardsToNote(content: string, cards: GeneratedCard[]): { content: string; added: number } {
  const existingFronts = new Set(
    [...content.matchAll(/^Q::\s*(.+)$/gm)].map(m => m[1].trim().toLowerCase()),
  );
  const fresh = cards.filter(c => !existingFronts.has(c.front.toLowerCase()));
  if (fresh.length === 0) return { content, added: 0 };

  const block = fresh.map(c => `Q:: ${c.front}\nA:: ${c.back}`).join('\n\n');
  const hasHeading = /^## Flashcards\s*$/m.test(content);
  const next = hasHeading
    ? `${content.trimEnd()}\n\n${block}\n`
    : `${content.trimEnd()}\n\n## Flashcards\n\n${block}\n`;
  return { content: next, added: fresh.length };
}
