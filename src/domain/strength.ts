/**
 * The PaisaTrack Strength Score: one 0–100 number for how sturdy your finances are, from seven parts. Each part scores
 * on a straight line between a "zero" and a "full marks" point; a part with no data is left out and the others are
 * scaled up so the total is still out of 100. A measure of your own figures, not advice.
 */

export type StrengthKey = 'savings' | 'cushion' | 'debt' | 'cards' | 'bills' | 'growth' | 'goals';
export type StrengthBand = 'strong' | 'good' | 'fair' | 'weak';

export interface StrengthInputs {
  /** Income and expenses of recent complete months that have anything recorded (up to 3). */
  months: { income: number; expense: number }[];
  /** Today's cash and bank balances (₹), card dues (₹); null when no balances are entered. */
  cashBank: number | null;
  cardDues: number | null;
  /** Everything owned and owed (₹), as in net worth. */
  assets: number | null;
  liabilities: number | null;
  /** Outgoing recurring payments due over the last 3 months (so far), and how many were paid by their due date. */
  billsDue: number;
  billsOnTime: number;
  /** Investments now and some time ago, and how many days apart. */
  investmentsNow: number | null;
  investmentsThen: number | null;
  growthDays: number | null;
  /** Active goals with a status, and how many are on track or achieved. */
  goalsTracked: number;
  goalsOnTrack: number;
}

export interface StrengthPart {
  key: StrengthKey;
  label: string;
  weight: number;
  /** Points out of `weight`, after any scaling; null when the part has no data. */
  points: number | null;
  /** 0–1 share of full marks. */
  share: number | null;
  /** The measured figure in words ("4.2 months of expenses"). */
  value: string;
  /** What full marks takes, or why there is no figure. */
  note: string;
}

export interface StrengthScore {
  score: number | null;
  band: StrengthBand | null;
  parts: StrengthPart[];
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
/** 0 at `zero`, 1 at `full`, straight line between (works whichever way round they are). */
export const scale = (v: number, zero: number, full: number) => clamp01((v - zero) / (full - zero));
const pct = (n: number) => `${Math.round(n * 100)}%`;
const r1 = (n: number) => Math.round(n * 10) / 10;

export function bandOf(score: number): StrengthBand {
  return score >= 80 ? 'strong' : score >= 60 ? 'good' : score >= 40 ? 'fair' : 'weak';
}

export function strengthScore(i: StrengthInputs): StrengthScore {
  const income = i.months.reduce((t, m) => t + m.income, 0);
  const expense = i.months.reduce((t, m) => t + m.expense, 0);
  const monthlyExpense = i.months.length ? expense / i.months.length : 0;

  const raw: { key: StrengthKey; label: string; weight: number; share: number | null; value: string; note: string }[] = [];

  // 1. Savings rate: what you keep of what comes in.
  if (income > 0) {
    const rate = (income - expense) / income;
    raw.push({ key: 'savings', label: 'Savings rate', weight: 20, share: scale(rate, 0, 0.3), value: `${pct(rate)} of income kept`, note: `Last ${i.months.length} month${i.months.length === 1 ? '' : 's'} · full marks at 30%` });
  } else {
    raw.push({ key: 'savings', label: 'Savings rate', weight: 20, share: null, value: 'No income recorded', note: 'Record income on the Budget page' });
  }

  // 2. Emergency cushion: months of expenses your cash and bank would cover.
  if (i.cashBank !== null && monthlyExpense > 0) {
    const months = Math.max(i.cashBank, 0) / monthlyExpense;
    raw.push({ key: 'cushion', label: 'Emergency cushion', weight: 20, share: scale(months, 0, 6), value: `${r1(months)} months of expenses`, note: 'Cash and bank · full marks at 6 months' });
  } else {
    raw.push({ key: 'cushion', label: 'Emergency cushion', weight: 20, share: null, value: 'Not enough data', note: i.cashBank === null ? 'Enter bank balances on the Budget page' : 'Record expenses on the Budget page' });
  }

  // 3. Debt load: what you owe against what you own.
  if (i.assets !== null && i.assets > 0 && i.liabilities !== null) {
    const ratio = i.liabilities / i.assets;
    raw.push({ key: 'debt', label: 'Debt load', weight: 20, share: scale(ratio, 0.6, 0.1), value: `${pct(ratio)} of what you own`, note: 'Liabilities ÷ assets · full marks at 10% or less' });
  } else {
    raw.push({ key: 'debt', label: 'Debt load', weight: 20, share: null, value: 'Not enough data', note: 'Needs your investments' });
  }

  // 4. Card dues against cash in hand.
  if (i.cardDues !== null && i.cashBank !== null) {
    const ratio = i.cashBank > 0 ? Math.max(i.cardDues, 0) / i.cashBank : i.cardDues > 0 ? 1 : 0;
    raw.push({ key: 'cards', label: 'Card dues', weight: 10, share: scale(ratio, 1, 0), value: i.cardDues > 0 ? `${pct(ratio)} of cash and bank` : 'Nothing owed on cards', note: 'Full marks at nothing owed' });
  } else {
    raw.push({ key: 'cards', label: 'Card dues', weight: 10, share: null, value: 'Not enough data', note: 'Enter card and bank balances on the Budget page' });
  }

  // 5. Bills on time: outgoing recurring payments paid by their due date.
  if (i.billsDue > 0) {
    const rate = i.billsOnTime / i.billsDue;
    raw.push({ key: 'bills', label: 'Bills on time', weight: 10, share: scale(rate, 0.5, 1), value: `${i.billsOnTime} of ${i.billsDue} paid on time`, note: 'Recurring payments, last 3 months · full marks at all' });
  } else {
    raw.push({ key: 'bills', label: 'Bills on time', weight: 10, share: null, value: 'No bills due yet', note: 'Add recurring payments on the Budget page' });
  }

  // 6. Investment growth over a year (scaled to a year when the history is shorter).
  if (i.investmentsNow !== null && i.investmentsThen !== null && i.investmentsThen > 0 && i.growthDays !== null && i.growthDays >= 60) {
    // A straight yearly pace: the change over the period, times 365 ÷ its days.
    const growth = ((i.investmentsNow - i.investmentsThen) / i.investmentsThen) * (365 / i.growthDays);
    const span = i.growthDays >= 365 ? '12 months' : `${Math.round(i.growthDays / 30)} months, a year’s pace`;
    raw.push({ key: 'growth', label: 'Investment growth', weight: 10, share: scale(growth, 0, 0.15), value: `${growth >= 0 ? '+' : ''}${pct(growth)} a year`, note: `Over ${span} · full marks at +15%` });
  } else {
    raw.push({ key: 'growth', label: 'Investment growth', weight: 10, share: null, value: 'Not enough history', note: 'Builds from refreshes over at least 2 months' });
  }

  // 7. Goals on track.
  if (i.goalsTracked > 0) {
    const rate = i.goalsOnTrack / i.goalsTracked;
    raw.push({ key: 'goals', label: 'Goals on track', weight: 10, share: rate, value: `${i.goalsOnTrack} of ${i.goalsTracked} on track`, note: 'Full marks when all are' });
  } else {
    raw.push({ key: 'goals', label: 'Goals on track', weight: 10, share: null, value: 'No goals yet', note: 'Add a goal on the Goals page' });
  }

  const counted = raw.filter((p) => p.share !== null);
  const weightIn = counted.reduce((t, p) => t + p.weight, 0);
  if (!weightIn) return { score: null, band: null, parts: raw.map((p) => ({ ...p, points: null })) };
  const factor = 100 / weightIn;
  const parts = raw.map((p) => ({ ...p, points: p.share === null ? null : r1(p.share * p.weight * factor), weight: p.share === null ? p.weight : r1(p.weight * factor) }));
  const score = Math.round(counted.reduce((t, p) => t + p.share! * p.weight, 0) * factor);
  return { score, band: bandOf(score), parts };
}
