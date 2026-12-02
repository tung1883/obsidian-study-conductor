import { askClaude } from '../claude';

export interface SummaryResult {
  markdown: string;
  success: boolean;
}

export async function summarizeNote(
  noteContent: string,
  claudePath: string,
): Promise<SummaryResult> {
  const prompt = `Summarize the following note. Return ONLY valid markdown, no extra commentary.

Use this exact structure:
## Summary
2-4 sentence overview.

### Key Concepts
- 3-7 most important concepts or facts as bullets

### Key Takeaways
- 2-4 actionable or memorable insights as bullets

NOTE:
${noteContent.slice(0, 4000)}`;

  const result = await askClaude(prompt, claudePath);
  if (!result.success || !result.text) return { markdown: '', success: false };
  return { markdown: result.text, success: true };
}
