import { CardData, SRSData, SRSRating } from '../types';

const MIN_EASE = 1.3;
const DAY_MS = 24 * 60 * 60 * 1000;

export function newCard(front: string, back: string): CardData {
  return {
    front,
    back,
    interval: 1,
    easeFactor: 2.5,
    repetitions: 0,
    dueDate: Date.now(),
    lapses: 0,
  };
}

export function scheduleCard(card: CardData, rating: SRSRating): CardData {
  const c = { ...card };

  if (rating === 0) {
    // Again
    c.repetitions = 0;
    c.interval = 1;
    c.easeFactor = Math.max(MIN_EASE, c.easeFactor - 0.2);
    c.lapses += 1;
  } else if (rating === 1) {
    // Hard
    c.easeFactor = Math.max(MIN_EASE, c.easeFactor - 0.15);
    if (c.repetitions === 0) {
      c.interval = 1;
    } else {
      c.interval = Math.max(1, Math.round(c.interval * 1.2));
    }
  } else if (rating === 2) {
    // Good
    if (c.repetitions === 0) {
      c.interval = 1;
    } else if (c.repetitions === 1) {
      c.interval = 6;
    } else {
      c.interval = Math.round(c.interval * c.easeFactor);
    }
    c.repetitions += 1;
  } else {
    // Easy
    c.easeFactor = Math.min(3.0, c.easeFactor + 0.1);
    let goodInterval: number;
    if (c.repetitions === 0) {
      goodInterval = 1;
    } else if (c.repetitions === 1) {
      goodInterval = 6;
    } else {
      goodInterval = Math.round(c.interval * c.easeFactor);
    }
    c.interval = Math.round(goodInterval * 1.3);
    c.repetitions += 1;
  }

  c.dueDate = Date.now() + c.interval * DAY_MS;
  return c;
}

export function nextIntervalLabel(card: CardData, rating: SRSRating): string {
  const preview = scheduleCard(card, rating);
  const days = preview.interval;
  if (days < 1) return '< 1 day';
  if (days === 1) return '1 day';
  if (days < 14) return `${days} days`;
  if (days < 60) return `${Math.round(days / 7)}w`;
  return `${Math.round(days / 30)}mo`;
}

export function parseCards(content: string): Array<{ front: string; back: string }> {
  const cards: Array<{ front: string; back: string }> = [];
  const lines = content.split('\n');

  // Parse Q:: / A:: pairs
  let pendingQ: string | null = null;
  for (const line of lines) {
    const qMatch = line.match(/^Q::\s*(.+)$/);
    const aMatch = line.match(/^A::\s*(.+)$/);
    if (qMatch) {
      pendingQ = qMatch[1].trim();
    } else if (aMatch && pendingQ !== null) {
      cards.push({ front: pendingQ, back: aMatch[1].trim() });
      pendingQ = null;
    }
  }

  // Parse :::card blocks
  const cardBlockRegex = /:::card\s*\n([\s\S]*?)\n:::/g;
  let m: RegExpExecArray | null;
  while ((m = cardBlockRegex.exec(content)) !== null) {
    const inner = m[1].trim();
    const sep = inner.indexOf('\n---\n');
    if (sep !== -1) {
      cards.push({
        front: inner.slice(0, sep).trim(),
        back: inner.slice(sep + 5).trim(),
      });
    }
  }

  return cards;
}

export function syncCards(existing: CardData[], parsed: Array<{ front: string; back: string }>): CardData[] {
  const byFront = new Map<string, CardData>(existing.map(c => [c.front, c]));
  return parsed.map(p => byFront.get(p.front) ?? newCard(p.front, p.back));
}

export function getDueCards(cards: CardData[], now = Date.now()): CardData[] {
  return cards.filter(c => c.dueDate <= now);
}

export function computeSRSMastery(data: SRSData): number {
  if (!data.cards.length) return 0;
  const now = Date.now();
  let total = 0;
  for (const card of data.cards) {
    // Cards with longer intervals and no recent lapses score higher
    const retentionDays = (card.dueDate - now) / DAY_MS;
    const easeNorm = Math.min(1, (card.easeFactor - MIN_EASE) / (3.0 - MIN_EASE));
    const lapsePenalty = Math.max(0, 1 - card.lapses * 0.1);
    const intervalBonus = Math.min(1, card.interval / 30);
    total += (0.4 * easeNorm + 0.3 * lapsePenalty + 0.3 * intervalBonus) * 100;
  }
  return Math.round(total / data.cards.length);
}
