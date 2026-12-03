import { askClaude } from '../claude';

export interface SummaryResult {
  markdown: string;
  success: boolean;
}

export async function summarizeNote(
  noteContext: string,
  claudePath: string,
): Promise<SummaryResult> {
  const prompt = `Summarize the following note. Return ONLY valid markdown, no extra commentary.

Use this exact structure:
## Summary
2-4 sentence overview of what the note covers and its main point.

### Key Concepts
- 3-7 most important concepts or facts as bullets, each with the specific term, name or number from the note

### Key Takeaways
- 2-4 insights worth remembering as bullets

Stay faithful to the note: do not add facts it does not contain. If the input is an overview with section summaries, summarize the whole note from them.

NOTE:
${noteContext}`;

  const result = await askClaude(prompt, claudePath);
  if (!result.success || !result.text) return { markdown: '', success: false };
  return { markdown: result.text, success: true };
}
