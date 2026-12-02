const DAY_MS = 24 * 60 * 60 * 1000;

export function dateKey(ts: number): string {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

export function computeStreak(activity: Record<string, number>, now = Date.now()): number {
  let cursor = now;
  // Today not studied yet still keeps yesterday's streak alive
  if (!activity[dateKey(cursor)]) cursor -= DAY_MS;
  let streak = 0;
  while (activity[dateKey(cursor)]) {
    streak += 1;
    cursor -= DAY_MS;
  }
  return streak;
}

export function heatmapLevel(count: number): number {
  if (count <= 0) return 0;
  if (count <= 2) return 1;
  if (count <= 5) return 2;
  if (count <= 10) return 3;
  return 4;
}

export interface HeatmapDay {
  key: string;
  count: number;
  level: number;
  future: boolean;
}

// Columns are weeks (Sunday first), oldest week first, ending with the current week.
export function buildHeatmap(activity: Record<string, number>, weeks: number, now = Date.now()): HeatmapDay[] {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const start = new Date(today);
  start.setDate(start.getDate() - today.getDay() - (weeks - 1) * 7);

  const days: HeatmapDay[] = [];
  for (let i = 0; i < weeks * 7; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const key = dateKey(d.getTime());
    const count = activity[key] ?? 0;
    days.push({ key, count, level: heatmapLevel(count), future: d.getTime() > today.getTime() });
  }
  return days;
}
