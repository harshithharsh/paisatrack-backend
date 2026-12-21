import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { dueDate, streakOf } from '../src/domain/recurring.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { UpstoxClient } from '../src/upstox/client.js';

describe('recurring helpers', () => {
  it('uses the last day of a short month', () => {
    expect(dueDate('2027-02', 31)).toBe('2027-02-28');
    expect(dueDate('2026-12', 5)).toBe('2026-12-05');
  });
  it('counts months paid in a row, from last month while this one is still to pay', () => {
    const p = (month: string) => ({ month, date: `${month}-01`, amount: 1 });
    expect(streakOf([p('2026-10'), p('2026-11'), p('2026-12')], '2026-12')).toBe(3);
    expect(streakOf([p('2026-10'), p('2026-11')], '2026-12')).toBe(2);
    expect(streakOf([p('2026-09'), p('2026-11')], '2026-12')).toBe(1);
    expect(streakOf([], '2026-12')).toBe(0);
  });
});

describe('recurring API', () => {
  const setup = () => createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), new MemoryRepository(), new MockSource(), {
    upstox: new UpstoxClient(undefined), today: () => '2026-12-21',
  }).app;

  it('adds a payment, marks months paid, and starts each month not paid', async () => {
    const app = setup();
    const created = await request(app).post('/api/recurring').send({ direction: 'out', name: 'Rent', amount: 25000, day: 5 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Rent', dueDate: '2026-12-05', paid: null, overdue: true, streak: 0, total: 0 });
    const id = created.body.id;

    await request(app).post(`/api/recurring/${id}/payments`).send({ month: '2026-11', date: '2026-11-04' });
    const dec = await request(app).post(`/api/recurring/${id}/payments`).send({ month: '2026-12', amount: 26000 });
    expect(dec.body).toMatchObject({ paid: { month: '2026-12', date: '2026-12-21', amount: 26000 }, overdue: false, streak: 2, count: 2, total: 51000 });

    const jan = await request(app).get('/api/recurring?month=2027-01');
    expect(jan.body.items[0]).toMatchObject({ paid: null, overdue: false, streak: 2, total: 51000 });

    const undone = await request(app).delete(`/api/recurring/${id}/payments/2026-12`);
    expect(undone.body).toMatchObject({ paid: null, streak: 1, total: 25000 });
  });

  it('edits and removes, and refuses bad input', async () => {
    const app = setup();
    expect((await request(app).post('/api/recurring').send({ direction: 'in', name: 'Salary', amount: 0, day: 1 })).status).toBe(400);
    expect((await request(app).post('/api/recurring').send({ direction: 'in', name: 'Salary', amount: 100, day: 32 })).status).toBe(400);
    const { body } = await request(app).post('/api/recurring').send({ direction: 'in', name: 'Salary', amount: 90000, day: 1 });
    const edited = await request(app).put(`/api/recurring/${body.id}`).send({ name: 'Salary (Polus)', amount: 95000, day: 2 });
    expect(edited.body).toMatchObject({ name: 'Salary (Polus)', amount: 95000, direction: 'in', dueDate: '2026-12-02' });
    expect((await request(app).delete(`/api/recurring/${body.id}`)).status).toBe(204);
    expect((await request(app).get('/api/recurring')).body).toEqual({ month: '2026-12', items: [] });
    expect((await request(app).delete('/api/recurring/999')).status).toBe(404);
  });
});
