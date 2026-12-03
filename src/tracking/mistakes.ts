import type { DataAdapter } from 'obsidian';
import { hashText } from '../methods/chunk';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MASTERED_STREAK = 3;
const INTERVALS_DAYS = [1, 3, 7];
const MAX_STORED = 500;

export type MistakeKind = 'quiz' | 'recall' | 'feynman' | 'socratic';
export type Verdict = 'correct' | 'partial' | 'wrong';

export interface Mistake {
  id: string;
  notePath: string;
  noteTitle: string;
  kind: MistakeKind;
  text: string; // the question that was missed, or the gap or misconception that was found
  key: string; // what is right, when known
  wrong: string; // the student's wrong answer, when there was one
  createdAt: number;
  lastSeen: number;
  due: number;
  streak: number; // consecutive successful revisions
  reviews: number;
  mastered: boolean;
}

export type NewMistake = Pick<Mistake, 'notePath' | 'noteTitle' | 'kind' | 'text'> & Partial<Pick<Mistake, 'key' | 'wrong'>>;

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function mistakeId(notePath: string, text: string): string {
  return hashText(`${notePath}::${normalize(text)}`);
}

// A fresh mistake is due straight away so it shows up in the next revision session.
export function createMistake(input: NewMistake, now: number): Mistake {
  return {
    id: mistakeId(input.notePath, input.text),
    notePath: input.notePath,
    noteTitle: input.noteTitle,
    kind: input.kind,
    text: input.text.trim(),
    key: (input.key ?? '').trim(),
    wrong: (input.wrong ?? '').trim(),
    createdAt: now,
    lastSeen: now,
    due: now,
    streak: 0,
    reviews: 0,
    mastered: false,
  };
}

// Correct answers push the next review further out and a third in a row retires the mistake.
// A wrong answer resets progress and brings it back tomorrow.
export function applyVerdict(m: Mistake, verdict: Verdict, now: number): Mistake {
  const next = { ...m, lastSeen: now, reviews: m.reviews + 1 };
  if (verdict === 'correct') {
    next.streak = m.streak + 1;
    if (next.streak >= MASTERED_STREAK) {
      next.mastered = true;
      next.due = Number.MAX_SAFE_INTEGER;
    } else {
      next.due = now + INTERVALS_DAYS[Math.min(next.streak - 1, INTERVALS_DAYS.length - 1)] * DAY_MS;
    }
  } else if (verdict === 'partial') {
    next.due = now + DAY_MS;
  } else {
    next.streak = 0;
    next.due = now + DAY_MS;
  }
  return next;
}

export class MistakeStore {
  private items: Record<string, Mistake> = {};

  constructor(private adapter: DataAdapter, private path: string) {}

  async load() {
    try {
      if (await this.adapter.exists(this.path)) {
        const raw = JSON.parse(await this.adapter.read(this.path)) as Record<string, Mistake>;
        if (raw && typeof raw === 'object') this.items = raw;
      }
    } catch {
      this.items = {};
    }
  }

  private async save() {
    await this.adapter.write(this.path, JSON.stringify(this.items));
  }

  all(): Mistake[] {
    return Object.values(this.items);
  }

  open(): Mistake[] {
    return this.all().filter(m => !m.mastered);
  }

  due(now = Date.now()): Mistake[] {
    return this.open().filter(m => m.due <= now).sort((a, b) => a.due - b.due);
  }

  // Seeing the same mistake again (even after it was retired) puts it back at the start.
  async addMany(inputs: NewMistake[], now = Date.now()) {
    let changed = false;
    for (const input of inputs) {
      if (!input.text.trim()) continue;
      const fresh = createMistake(input, now);
      const old = this.items[fresh.id];
      if (!old) {
        this.items[fresh.id] = fresh;
      } else {
        this.items[fresh.id] = {
          ...old,
          key: fresh.key || old.key,
          wrong: fresh.wrong || old.wrong,
          lastSeen: now,
          due: now,
          streak: 0,
          mastered: false,
        };
      }
      changed = true;
    }
    if (!changed) return;
    const all = this.all();
    if (all.length > MAX_STORED) {
      const drop = all.filter(m => m.mastered).sort((a, b) => a.lastSeen - b.lastSeen).slice(0, all.length - MAX_STORED);
      for (const m of drop) delete this.items[m.id];
    }
    await this.save();
  }

  async record(id: string, verdict: Verdict, now = Date.now()) {
    const m = this.items[id];
    if (!m) return;
    this.items[id] = applyVerdict(m, verdict, now);
    await this.save();
  }

  async rename(oldPath: string, newPath: string) {
    let changed = false;
    for (const m of this.all()) {
      if (m.notePath === oldPath) {
        const moved = { ...m, notePath: newPath, id: mistakeId(newPath, m.text) };
        delete this.items[m.id];
        this.items[moved.id] = moved;
        changed = true;
      }
    }
    if (changed) await this.save();
  }
}
