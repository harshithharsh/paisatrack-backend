import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { bandOf, scale, strengthScore, type StrengthInputs } from '../src/domain/strength.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { UpstoxClient } from '../src/upstox/client.js';

const full: StrengthInputs = {
  months: [{ income: 100000, expense: 70000 }, { income: 100000, expense: 70000 }],
  cashBank: 420000, cardDues: 0, assets: 1000000, liabilities: 100000,
  billsDue: 4, billsOnTime: 4, investmentsNow: 115, investmentsThen: 100, growthDays: 365,
  goalsTracked: 2, goalsOnTrack: 2,
};

describe('strengthScore', () => {
  it('scales each part on a straight line, either way round', () => {
    expect(scale(0.15, 0, 0.3)).toBe(0.5);
    expect(scale(0.35, 0.6, 0.1)).toBe(0.5);
    expect(scale(-1, 0, 1)).toBe(0);
    expect(scale(9, 0, 1)).toBe(1);
  });

  it('gives 100 when every part hits full marks, with the seven parts in order', () => {
    const s = strengthScore(full);
    expect(s.score).toBe(100);
    expect(s.band).toBe('strong');
    expect(s.parts.map((p) => p.key)).toEqual(['savings', 'cushion', 'debt', 'cards', 'bills', 'growth', 'goals']);
    expect(s.parts.map((p) => p.points)).toEqual([20, 20, 20, 10, 10, 10, 10]);
    expect(s.parts[1].value).toBe('6 months of expenses');
  });

  it('scores part way, and leaves out parts with no data, scaling the rest to 100', () => {
    const s = strengthScore({
      ...full,
      months: [{ income: 100000, expense: 85000 }], // 15% kept → half of 20
      billsDue: 0, goalsTracked: 0, investmentsThen: null, growthDays: null, // left out: 30 of 100
    });
    // Counted: savings 10/20, cushion 20/20 (420000 ÷ 85000 ≈ 4.9 months → 16.5), debt 20, cards 10 → out of 70.
    const counted = s.parts.filter((p) => p.points !== null);
    expect(counted.map((p) => p.key)).toEqual(['savings', 'cushion', 'debt', 'cards']);
    expect(s.parts.find((p) => p.key === 'bills')).toMatchObject({ points: null, value: 'No bills due yet' });
    const raw = 0.5 * 20 + (420000 / 85000 / 6) * 20 + 20 + 10;
    expect(s.score).toBe(Math.round((raw * 100) / 70));
  });

  it('bands the score', () => {
    expect([bandOf(85), bandOf(60), bandOf(45), bandOf(10)]).toEqual(['strong', 'good', 'fair', 'weak']);
    expect(strengthScore({ ...full, months: [], cashBank: null, cardDues: null, assets: null, liabilities: null, billsDue: 0, investmentsNow: null, goalsTracked: 0 }).score).toBeNull();
  });
});

describe('strength API', () => {
  it('scores from recurring payments and keeps this month’s score', async () => {
    const repo = new MemoryRepository();
    const app = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), {
      upstox: new UpstoxClient(undefined), today: () => '2026-12-21',
    }).app;
    const rent = await request(app).post('/api/recurring').send({ direction: 'out', name: 'Rent', amount: 25000, day: 5 });
    await request(app).post(`/api/recurring/${rent.body.id}/payments`).send({ month: '2026-11', date: '2026-11-04' });
    await request(app).post(`/api/recurring/${rent.body.id}/payments`).send({ month: '2026-12', date: '2026-12-09' });
    const res = await request(app).get('/api/strength');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ month: '2026-12', previousMonth: '2026-11', previous: null });
    expect(res.body.parts).toHaveLength(7);
    expect(res.body.parts.find((p: { key: string }) => p.key === 'bills')).toMatchObject({ value: '1 of 2 paid on time' });
    expect(typeof res.body.score).toBe('number');
  });
});
