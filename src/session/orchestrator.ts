import { TFile, Vault } from 'obsidian';
import { NoteStudyData, StudyMethod } from '../types';
import { StudyStore } from '../tracking/store';
import { parseCards, syncCards, computeSRSMastery, getDueCards } from '../methods/srs';
import { computeFeynmanMastery } from '../methods/feynman';
import { computeRecallMastery } from '../methods/recall';
import { socraticMastery } from '../methods/socratic';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SessionNote {
  file: TFile;
  data: NoteStudyData;
  content: string;
}

export function suggestMethod(content: string): StudyMethod {
  if (/^Q::/m.test(content) || /:::card/.test(content)) return 'srs';
  const wordCount = content.split(/\s+/).length;
  const listLines = (content.match(/^[-*]\s/gm) ?? []).length;
  if (wordCount > 300 && listLines < 5) return 'feynman';
  return 'recall';
}

export async function buildSession(
  store: StudyStore,
  vault: Vault,
  limit: number,
): Promise<SessionNote[]> {
  const dueNotes = store.getDueNotes().slice(0, limit);
  const session: SessionNote[] = [];

  for (const noteData of dueNotes) {
    const file = vault.getAbstractFileByPath(noteData.notePath);
    if (!(file instanceof TFile)) continue;
    try {
      const content = await vault.cachedRead(file);
      session.push({ file, data: noteData, content });
    } catch {
      // Skip files that cannot be read
    }
  }

  return session;
}

export async function ensureNoteTracked(
  file: TFile,
  content: string,
  store: StudyStore,
): Promise<NoteStudyData> {
  const existing = store.getNoteData(file.path);
  const method = suggestMethod(content);

  if (existing) {
    // Sync SRS cards if note has card syntax
    if (method === 'srs' || existing.methods.srs) {
      const parsed = parseCards(content);
      if (parsed.length > 0) {
        const synced = syncCards(existing.methods.srs?.cards ?? [], parsed);
        const srsData = { cards: synced, lastReviewed: existing.methods.srs?.lastReviewed ?? 0 };
        const updated: NoteStudyData = {
          ...existing,
          methods: { ...existing.methods, srs: srsData },
          mastery: computeMastery({ ...existing, methods: { ...existing.methods, srs: srsData } }),
        };
        await store.setNoteData(updated);
        return updated;
      }
    }
    return existing;
  }

  const parsed = parseCards(content);
  const now = Date.now();

  const noteData: NoteStudyData = {
    notePath: file.path,
    mastery: 0,
    dueDate: now,
    lastStudied: 0,
    suggestedMethod: method,
    methods: parsed.length > 0
      ? { srs: { cards: parsed.map(p => ({ front: p.front, back: p.back, interval: 1, easeFactor: 2.5, repetitions: 0, dueDate: now, lapses: 0 })), lastReviewed: 0 } }
      : {},
  };

  await store.setNoteData(noteData);
  return noteData;
}

export function computeMastery(data: NoteStudyData): number {
  const srsMastery = data.methods.srs ? computeSRSMastery(data.methods.srs) : null;
  const feynmanMastery = data.methods.feynman ? computeFeynmanMastery(data.methods.feynman) : null;
  const recallMastery = data.methods.recall ? computeRecallMastery(data.methods.recall) : null;
  const socraticScore = data.methods.socratic ? socraticMastery(data.methods.socratic) : null;

  let totalWeight = 0;
  let weightedSum = 0;

  if (srsMastery !== null) { weightedSum += srsMastery * 0.5; totalWeight += 0.5; }
  if (feynmanMastery !== null) { weightedSum += feynmanMastery * 0.3; totalWeight += 0.3; }
  if (recallMastery !== null) { weightedSum += recallMastery * 0.2; totalWeight += 0.2; }
  if (socraticScore !== null) { weightedSum += socraticScore * 0.3; totalWeight += 0.3; }

  if (totalWeight === 0) return 0;
  return Math.round(weightedSum / totalWeight);
}

export function updateDueDate(data: NoteStudyData, method: StudyMethod): NoteStudyData {
  const now = Date.now();
  let dueDate: number;

  if (method === 'srs' && data.methods.srs) {
    const dueCards = getDueCards(data.methods.srs.cards, now + DAY_MS * 365);
    if (dueCards.length > 0) {
      dueDate = Math.min(...dueCards.map(c => c.dueDate));
    } else {
      dueDate = now + 7 * DAY_MS;
    }
  } else {
    const score = method === 'feynman'
      ? (data.methods.feynman?.lastClarityScore ?? 50)
      : method === 'socratic'
        ? (data.methods.socratic ? socraticMastery(data.methods.socratic) : 50)
        : (data.methods.recall?.lastScore ?? 50);

    if (score < 50) {
      dueDate = now + DAY_MS;
    } else if (score <= 80) {
      dueDate = now + 3 * DAY_MS;
    } else {
      dueDate = now + 7 * DAY_MS;
    }
  }

  return { ...data, dueDate, lastStudied: now };
}
