import type { ClaudeResult } from '../claude';
import type { SocraticData, SocraticPhase, SocraticSkill, SocraticTurn } from '../types';

export const DEFAULT_TARGET = 4;
const MAX_HISTORY = 14;
const MAX_DIAGNOSTIC = 5;
const PROMPT_HISTORY = 8;

export type SocraticCommand = 'tell' | 'harder' | 'easier';
export type Ask = (prompt: string) => Promise<ClaudeResult>;

export type TurnOutcome =
  | { ok: true; state: SocraticData; feedback: string; question: string }
  | { ok: false; reason: 'claude'; result: ClaudeResult }
  | { ok: false; reason: 'parse'; raw: string };

interface RawResponse {
  verdict: string;
  feedback: string;
  answer: string;
  skills: Array<{ name: string; level: number; checks?: number }>;
  focus: string;
  phase: string;
  question: string;
  misconceptions: string[];
}

const PHASES: SocraticPhase[] = ['diagnostic', 'teaching', 'assessment', 'complete'];

export function overallPercent(skills: SocraticSkill[]): number {
  if (skills.length === 0) return 0;
  return Math.round(skills.reduce((s, k) => s + k.level, 0) / (skills.length * 5) * 100);
}

export function socraticMastery(data: SocraticData): number {
  return overallPercent(data.skills);
}

export function allAtTarget(skills: SocraticSkill[], target: number): boolean {
  return skills.length > 0 && skills.every(s => s.level >= target);
}

const RULES = (target: number, failed: number, phase: SocraticPhase = 'teaching') => `You are a Socratic tutor. Teach the student the note below by asking questions that make them reason, predict and explain, not by lecturing.

RULES
- Ask exactly ONE question per turn. It is the last thing you write. Never add hints, example answers or teaching after it, and never reveal the answer inside the question (for example by offering the two options with one of them marked by a quote from the note).
- Good questions make the student predict an outcome, explain why, find the flaw in a plausible but wrong claim, apply an idea to a new case, or connect two ideas. Ground every question in the note. Never ask about things the note does not cover.
${phase === 'diagnostic'
    ? `- DIAGNOSTIC (this is the diagnostic phase). Ask about a DIFFERENT subskill with each question, easy to hard, 3 to 5 questions in total. Do not teach, explain or hint during the diagnostic, and do not dwell on one idea even if the student is wrong. But always judge the answer: set the verdict, and write "feedback" as one short plain sentence such as "That is correct." or "That is not quite right." with no explanation. Put the correct answer in the "answer" field instead. Record any misunderstanding under misconceptions. When you have asked enough, set a starting level for EVERY subskill from what you saw (estimate subskills you did not ask about from related answers) and switch the phase to "teaching".`
    : `- When the student's answer is wrong or vague, do not give the answer. Ask a narrower question that exposes the contradiction in their reasoning. ${failed >= 2
      ? `The student has now failed ${failed} attempts on this idea, so this turn explain it directly in a few sentences, then re-test the same idea from a different angle.`
      : 'Only explain directly after 2 or 3 failed attempts on the same idea.'}`}
- Update the skill levels on EVERY turn from the evidence so far, including during the diagnostic. A subskill the student clearly knows should be placed at a matching level (for example 3) as soon as you see it. Never leave it at 0.
- Always set the verdict for the student's last answer. Whenever the verdict is "partial" or "wrong", also fill the "answer" field with the correct answer to the question you asked, in 1 or 2 sentences taken from the note. The student only sees that field if they ask for it, so do not let your "feedback" or your next question give it away.
- When the answer is right, sometimes play devil's advocate ("are you sure? what about ...?") so the student has to defend it.
- Give a short explanation (a few sentences) only for new material the student could not work out themselves, then return to questions.
- Be strict. Credit only what the student actually wrote. A vague or partly correct answer is not correct: say plainly what is right and what is missing. Never flatter or say things like "Great job".
- Skill levels: 0 unaware, 1 heard of it, 2 can follow along, 3 can do with help, 4 can do independently, 5 can teach it and handle edge cases. Raise a level only after 2 or more independent checks, at least one of them unprompted recall (not right after you told the student the answer). Move a level by at most 1 per turn. Lower it if the student fails a later review. Level 5 needs an edge case or adversarial question plus a clear explanation.
- Now and then re-test an earlier subskill without warning (spaced review).
- Phases: "diagnostic" is the first 3 to 5 questions, with no teaching, to place the starting level of each subskill. "teaching" is the normal loop. "assessment" starts when every subskill has reached level ${target}: a final mixed assessment with at least one question per subskill and one integrative problem. "complete" means the assessment is passed and you ask no further question.`;

const SCHEMA = `Return ONLY valid JSON, no other text:
{
  "verdict": "correct" | "partial" | "wrong" | "none",
  "feedback": "<your reaction to the student's last answer in 1-3 sentences, plus a short explanation only when the rules allow it. Empty on the first turn.>",
  "answer": "<the correct answer to the question you last asked, 1-2 sentences from the note. Empty when the verdict is correct or none.>",
  "skills": [ { "name": "<subskill>", "level": <0-5>, "checks": <independent checks passed at the current level> } ],
  "focus": "<the subskill you are testing next>",
  "phase": "diagnostic" | "teaching" | "assessment" | "complete",
  "question": "<exactly one question, or empty only when phase is complete>",
  "misconceptions": ["<short description of each misunderstanding the student has shown>"]
}`;

export function planPrompt(title: string, material: string, target: number): string {
  return `${RULES(target, 0, 'diagnostic')}

NOTE "${title}":
${material}

This is the start of the session. Break the note into 4 to 10 concrete subskills (fewer for a short note), all at level 0 and checks 0. Tell the student in one sentence that you will start with a few questions to see what they already know. Then begin the diagnostic: ask your first question, the easiest one. Use verdict "none" and phase "diagnostic".

${SCHEMA}`;
}

function formatHistory(history: SocraticTurn[]): string {
  return history.slice(-PROMPT_HISTORY).map(t => `${t.role === 'tutor' ? 'Tutor' : 'Student'}: ${t.text}`).join('\n\n');
}

const COMMANDS: Record<SocraticCommand, string> = {
  tell: 'The student asked you to just tell them. Answer your last question directly and briefly, then ask a new question that re-tests that idea from a different angle.',
  harder: 'The student asked for harder questions. Make your next question harder.',
  easier: 'The student asked for easier questions. Make your next question easier and more concrete.',
};

export function turnPrompt(title: string, material: string, state: SocraticData, answer: string, command?: SocraticCommand): string {
  const compact = {
    phase: state.phase,
    focus: state.focus,
    diagnosticQuestionsAsked: state.diagnosticAsked,
    failedAttemptsOnThisIdea: state.failedAttempts,
    skills: state.skills,
    misconceptionsSoFar: state.misconceptions,
  };
  return `${RULES(state.target, state.failedAttempts, state.phase)}

NOTE "${title}" (the source of truth; this may be an excerpt chosen for the current topic):
${material}

SESSION STATE:
${JSON.stringify(compact)}

RECENT CONVERSATION:
${formatHistory(state.history)}

THE STUDENT'S LATEST ANSWER TO YOUR LAST QUESTION:
${answer || '(none)'}
${command ? `\nSTUDENT COMMAND: ${COMMANDS[command]}\n` : ''}
Judge the answer by the rules, update the skills (return ALL subskills), and ask your next question.

${SCHEMA}`;
}

export function parseResponse(text: string): RawResponse | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (!j || !Array.isArray(j.skills)) return null;
    const skills = j.skills
      .filter((s: any) => s && typeof s.name === 'string' && s.name.trim() && Number.isFinite(Number(s.level)))
      .map((s: any) => ({ name: s.name.trim(), level: Number(s.level), checks: Number.isFinite(Number(s.checks)) ? Number(s.checks) : undefined }));
    if (skills.length === 0) return null;
    return {
      verdict: typeof j.verdict === 'string' ? j.verdict : 'none',
      feedback: typeof j.feedback === 'string' ? j.feedback.trim() : '',
      answer: typeof j.answer === 'string' ? j.answer.trim() : '',
      skills,
      focus: typeof j.focus === 'string' ? j.focus.trim() : '',
      phase: typeof j.phase === 'string' ? j.phase : 'teaching',
      question: typeof j.question === 'string' ? j.question.trim() : '',
      misconceptions: Array.isArray(j.misconceptions) ? j.misconceptions.filter((x: unknown) => typeof x === 'string') : [],
    };
  } catch {
    return null;
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(n)));

// Turns Claude's reply into the next session state. The rules that matter are enforced here as well as in the prompt:
// levels move at most one step per turn once placed, and a session is only complete when every subskill is at target.
export function applyResponse(prev: SocraticData | null, raw: RawResponse, answer: string | null, command?: SocraticCommand): SocraticData {
  const placing = !prev || prev.phase === 'diagnostic';
  const prevSkills = prev?.skills ?? [];

  const skills: SocraticSkill[] = raw.skills.map(r => {
    const old = prevSkills.find(s => s.name.toLowerCase() === r.name.toLowerCase());
    let level = clamp(r.level, 0, 5);
    if (old && !placing) level = clamp(level, old.level - 1, old.level + 1);
    const changed = old ? level !== old.level : false;
    const checks = changed ? 0 : clamp(r.checks ?? old?.checks ?? 0, 0, 5);
    return { name: old?.name ?? r.name, level, checks };
  });
  for (const old of prevSkills) {
    if (!skills.some(s => s.name.toLowerCase() === old.name.toLowerCase())) skills.push(old);
  }

  const target = prev?.target ?? DEFAULT_TARGET;
  let phase: SocraticPhase = (PHASES as string[]).includes(raw.phase) ? raw.phase as SocraticPhase : (prev?.phase ?? 'diagnostic');
  const atTarget = allAtTarget(skills, target);
  if (phase === 'complete' && !atTarget) phase = 'assessment';
  if (phase === 'assessment' && !atTarget) phase = 'teaching';
  if (phase === 'diagnostic' && (prev?.diagnosticAsked ?? 0) >= MAX_DIAGNOSTIC) phase = 'teaching';
  if (prev && prev.phase !== 'diagnostic' && phase === 'diagnostic') phase = 'teaching';

  const focus = raw.focus || prev?.focus || skills[0]?.name || '';
  let failedAttempts = prev?.failedAttempts ?? 0;
  if (command === 'tell' || raw.verdict === 'correct') failedAttempts = 0;
  else if (raw.verdict === 'wrong' || raw.verdict === 'partial') failedAttempts = prev && prev.focus === focus ? failedAttempts + 1 : 1;

  const question = phase === 'complete' ? '' : raw.question;
  const tutorText = [raw.feedback, question].filter(Boolean).join('\n\n');
  const history: SocraticTurn[] = [...(prev?.history ?? [])];
  if (answer) history.push({ role: 'student', text: answer });
  if (tutorText) {
    // The verdict and the hidden correct answer belong to the turn that judged the student's answer.
    const verdict = answer && (raw.verdict === 'correct' || raw.verdict === 'partial' || raw.verdict === 'wrong') ? raw.verdict : undefined;
    history.push({
      role: 'tutor',
      text: tutorText,
      ...(verdict ? { verdict } : {}),
      ...(verdict && verdict !== 'correct' && raw.answer ? { answer: raw.answer } : {}),
    });
  }

  const misconceptions = [...new Set([...(prev?.misconceptions ?? []), ...raw.misconceptions.map(m => m.trim()).filter(Boolean)])].slice(-10);

  return {
    skills,
    phase,
    focus,
    question,
    misconceptions,
    history: history.slice(-MAX_HISTORY),
    failedAttempts,
    diagnosticAsked: (prev?.diagnosticAsked ?? 0) + (phase === 'diagnostic' && question ? 1 : 0),
    turns: (prev?.turns ?? 0) + 1,
    sessions: prev?.sessions ?? 1,
    target,
    lastStudied: Date.now(),
  };
}

async function run(prompt: string, ask: Ask, prev: SocraticData | null, answer: string | null, command?: SocraticCommand): Promise<TurnOutcome> {
  const res = await ask(prompt);
  if (!res.success) return { ok: false, reason: 'claude', result: res };
  const raw = parseResponse(res.text);
  if (!raw || (!raw.question && raw.phase !== 'complete')) return { ok: false, reason: 'parse', raw: res.text };
  const state = applyResponse(prev, raw, answer, command);
  return { ok: true, state, feedback: raw.feedback, question: state.question };
}

export function startSession(title: string, material: string, ask: Ask, sessions = 1): Promise<TurnOutcome> {
  return run(planPrompt(title, material, DEFAULT_TARGET), ask, null, null).then(out => {
    if (out.ok === true) out.state.sessions = sessions;
    return out;
  });
}

export function answerTurn(title: string, material: string, state: SocraticData, answer: string, ask: Ask, command?: SocraticCommand): Promise<TurnOutcome> {
  return run(turnPrompt(title, material, state, answer, command), ask, state, answer, command);
}
