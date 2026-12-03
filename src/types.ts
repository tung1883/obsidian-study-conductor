export type StudyMethod = 'srs' | 'feynman' | 'recall' | 'socratic';

export type SRSRating = 0 | 1 | 2 | 3; // Again, Hard, Good, Easy

export interface CardData {
  front: string;
  back: string;
  interval: number;
  easeFactor: number;
  repetitions: number;
  dueDate: number;
  lapses: number;
}

export interface SRSData {
  cards: CardData[];
  lastReviewed: number;
}

export interface FeynmanData {
  attempts: number;
  lastClarityScore: number;
  lastStudied: number;
}

export interface RecallData {
  questionsAnswered: number;
  lastScore: number;
  lastStudied: number;
}

export interface SocraticSkill {
  name: string;
  level: number; // 0-5
  checks: number; // independent checks passed at the current level
}

export interface SocraticTurn {
  role: 'tutor' | 'student';
  text: string;
  // Set on tutor turns that judged the student's previous answer.
  verdict?: 'correct' | 'partial' | 'wrong';
  // The correct answer to the question the student just answered, kept hidden until they ask for it.
  answer?: string;
}

export type SocraticPhase = 'diagnostic' | 'teaching' | 'assessment' | 'complete';

export interface SocraticData {
  skills: SocraticSkill[];
  phase: SocraticPhase;
  focus: string;
  question: string;
  misconceptions: string[];
  history: SocraticTurn[];
  failedAttempts: number;
  diagnosticAsked: number;
  turns: number;
  sessions: number;
  target: number;
  lastStudied: number;
}

export interface NoteStudyData {
  notePath: string;
  mastery: number;
  dueDate: number;
  lastStudied: number;
  suggestedMethod: StudyMethod;
  methods: {
    srs?: SRSData;
    feynman?: FeynmanData;
    recall?: RecallData;
    socratic?: SocraticData;
  };
}

export interface PluginData {
  notes: Record<string, NoteStudyData>;
  settings: PluginSettings;
  activity: Record<string, number>;
}

export interface PluginSettings {
  sessionSize: number;
  claudePath: string;
  defaultMethod: StudyMethod;
  claudeEnabled: boolean;
  digestMode: 'auto' | 'always';
  explainFolder: string;
  cardsTarget: 'note' | 'separate';
  tutorShowAnswers: 'ask' | 'always';
  model: string;
  effort: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  sessionSize: 20,
  claudePath: 'claude',
  defaultMethod: 'srs',
  claudeEnabled: true,
  digestMode: 'auto',
  explainFolder: 'Study Conductor',
  cardsTarget: 'note',
  tutorShowAnswers: 'ask',
  model: 'claude-haiku-5-5',
  effort: 'low',
};
