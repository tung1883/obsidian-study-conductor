import { FeynmanData } from '../types';
import type { ClaudeResult } from '../claude';

export interface Gap {
  severity: 'critical' | 'moderate' | 'ok';
  text: string;
}

export interface FeynmanAnalysis {
  clarityScore: number;
  gaps: Gap[];
  feedback: string;
}

export type AnalyzeOutcome =
  | { ok: true; analysis: FeynmanAnalysis }
  | { ok: false; reason: 'claude'; result: ClaudeResult }
  | { ok: false; reason: 'parse'; raw: string };

const SEVERITIES = ['critical', 'moderate', 'ok'];

export function feynmanPrompt(noteContext: string, explanation: string): string {
  return `You are a strict but fair study coach evaluating a student's Feynman-technique explanation. The student explained the note below in their own words, as if teaching a beginner.

NOTE (the source of truth):
${noteContext}

STUDENT EXPLANATION:
${explanation}

How to judge:
- Compare the explanation with the note's key ideas. Credit only what the student actually wrote. Do not fill in ideas they did not express, even if they are implied.
- A vague or partly correct statement earns partial credit, not full. A statement that contradicts the note is a critical gap.
- Judge clarity for a beginner: are terms defined, are the steps in a sensible order, is there a concrete example or analogy?
- Do not flatter. Say plainly what is right and what is missing.

Score bands for clarityScore: 0-29 mostly wrong or off-topic; 30-59 some correct ideas but major gaps or errors; 60-79 mostly accurate with a few gaps or unclear parts; 80-100 accurate, complete and clear for a beginner.

Return ONLY valid JSON, no other text:
{
  "clarityScore": <integer 0-100>,
  "gaps": [ { "severity": "critical" | "moderate" | "ok", "text": "<one specific sentence that names the concept>" } ],
  "feedback": "<2-3 sentences. End with ONE question that would lead the student to discover their biggest gap. Do not answer it.>"
}

Gaps: 2 to 5 items. "critical" is a missing central idea or an error. "moderate" is a missing detail or an unclear part. "ok" is something the student explained correctly (refer to their wording). Be specific and name the concept from the note. Never write generic advice such as "add more detail".`;
}

export async function analyzeFeynman(
  noteContext: string,
  userExplanation: string,
  ask: (prompt: string) => Promise<ClaudeResult>,
): Promise<AnalyzeOutcome> {
  const prompt = feynmanPrompt(noteContext, userExplanation);

  const result = await ask(prompt);
  if (!result.success) return { ok: false, reason: 'claude', result };

  try {
    const jsonMatch = result.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return { ok: false, reason: 'parse', raw: result.text };
    const parsed = JSON.parse(jsonMatch[0]) as FeynmanAnalysis;
    if (typeof parsed.clarityScore !== 'number' || !Array.isArray(parsed.gaps)) {
      return { ok: false, reason: 'parse', raw: result.text };
    }
    const gaps = parsed.gaps
      .filter(g => g && typeof g.text === 'string')
      .map(g => ({ severity: SEVERITIES.includes(g.severity) ? g.severity : 'moderate', text: g.text }));
    return {
      ok: true,
      analysis: {
        clarityScore: Math.max(0, Math.min(100, Math.round(parsed.clarityScore))),
        gaps,
        feedback: typeof parsed.feedback === 'string' ? parsed.feedback : '',
      },
    };
  } catch {
    return { ok: false, reason: 'parse', raw: result.text };
  }
}

export function computeFeynmanMastery(data: FeynmanData): number {
  if (data.attempts === 0) return 0;
  // Blend last clarity score with an attempt bonus (more attempts = more engagement)
  const attemptBonus = Math.min(10, data.attempts * 2);
  return Math.min(100, Math.round(data.lastClarityScore * 0.9 + attemptBonus));
}
