/**
 * Loyalty and reward points (hotel, airline, credit card). They are not money: their value depends on
 * how they're redeemed, so the app keeps them out of every cash and net-worth total.
 */
export interface RewardEntry {
  id: number;
  /** YYYY-MM-DD */
  date: string;
  /** Points earned (positive) or used (negative). */
  points: number;
  note: string | null;
}

export interface RewardProgramInput {
  name: string;
  points: number;
  /** What the points are worth in ₹, as you estimate it; null if unknown. */
  value: number | null;
  /** YYYY-MM-DD, or null if the points don't expire. */
  expiresOn: string | null;
}

export interface RewardProgram extends RewardProgramInput {
  id: number;
  /** Newest first. */
  history: RewardEntry[];
  updatedAt: string;
}

export interface RewardEntryInput {
  date: string;
  points: number;
  note: string | null;
  /** Earning often extends the expiry; null keeps it as it is. */
  expiresOn: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A program after an earn or use: points move by the entry, and the ₹ value moves with them at the
 * program's current value per point. Returns null when more points are used than there are.
 */
export function applyEntry(p: RewardProgramInput, entry: Pick<RewardEntryInput, 'points' | 'expiresOn'>): RewardProgramInput | null {
  const points = r2(p.points + entry.points);
  if (points < 0) return null;
  const value = p.value === null ? null : p.points > 0 ? r2((p.value * points) / p.points) : p.value;
  return { ...p, points, value, expiresOn: entry.expiresOn ?? p.expiresOn };
}
