export type StudyMethod = 'srs' | 'feynman' | 'recall';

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
  model: 'claude-haiku-5-5',
  effort: 'low',
};
