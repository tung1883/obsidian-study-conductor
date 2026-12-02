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

export async function analyzeFeynman(
  sourceNote: string,
  userExplanation: string,
  ask: (prompt: string) => Promise<ClaudeResult>,
): Promise<AnalyzeOutcome> {
  const prompt = `You are a study coach evaluating a student's Feynman-technique explanation.

SOURCE NOTE:
${sourceNote.slice(0, 2000)}

STUDENT EXPLANATION:
${userExplanation}

Evaluate how well the explanation captures the source material. Return ONLY valid JSON in this exact shape:
{
  "clarityScore": <integer 0-100>,
  "gaps": [
    { "severity": "critical" | "moderate" | "ok", "text": "<one sentence describing a gap or strength>" }
  ],
  "feedback": "<2-3 sentence overall feedback>"
}

Rules:
- clarityScore 0-100 reflects conceptual accuracy and completeness
- gaps: list 2-5 items; use "ok" severity for things the student got right
- Do not include any text outside the JSON`;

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
