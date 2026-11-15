import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { applyEntry } from '../src/domain/rewards.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { UpstoxClient } from '../src/upstox/client.js';

const accor = { name: 'Accor ALL', points: 9853, value: 16939, expiresOn: '2027-10-30' };

describe('applyEntry', () => {
  it('moves the ₹ value with the points at the current value per point', () => {
    expect(applyEntry(accor, { points: 1200, expiresOn: null })).toEqual({ ...accor, points: 11053, value: 19002.01 });
    expect(applyEntry(accor, { points: -5000, expiresOn: null })).toMatchObject({ points: 4853, value: 8343.14 });
    expect(applyEntry(accor, { points: 10, expiresOn: '2027-11-07' })?.expiresOn).toBe('2027-11-07');
  });
  it('refuses to use more points than there are, and keeps an unknown value unknown', () => {
    expect(applyEntry(accor, { points: -9854, expiresOn: null })).toBeNull();
    expect(applyEntry({ ...accor, value: null }, { points: 100, expiresOn: null })?.value).toBeNull();
  });
});

describe('rewards API', () => {
  const setup = () => {
    const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), new MemoryRepository(), new MockSource(), {
      upstox: new UpstoxClient(undefined), today: () => '2026-11-07',
    });
    return app;
  };

  it('adds a program with its starting balance, then earns and uses points with a history', async () => {
    const app = setup();
    const created = await request(app).post('/api/rewards').send(accor);
    expect(created.status).toBe(201);
    expect(created.body.history).toEqual([{ id: expect.any(Number), date: expect.any(String), points: 9853, note: 'Starting balance' }]);

    const earned = await request(app).post(`/api/rewards/${created.body.id}/entries`)
      .send({ date: '2026-11-08', points: 1200, note: 'Novotel stay, Kochi', expiresOn: '2027-11-08' });
    expect(earned.status).toBe(201);
    expect(earned.body).toMatchObject({ points: 11053, value: 19002.01, expiresOn: '2027-11-08' });

    const used = await request(app).post(`/api/rewards/${created.body.id}/entries`).send({ date: '2026-12-01', points: -5000, note: 'Free night' });
    expect(used.body).toMatchObject({ points: 6053, expiresOn: '2027-11-08' });
    expect(used.body.history.map((h: { points: number }) => h.points)).toEqual([-5000, 1200, 9853]);

    expect((await request(app).post(`/api/rewards/${created.body.id}/entries`).send({ date: '2026-12-02', points: -99999 })).body.error.code).toBe('insufficient');
    expect((await request(app).get('/api/rewards')).body.programs).toHaveLength(1);
  });

  it('edits a program, records a points change as an adjustment, and validates', async () => {
    const app = setup();
    const p = (await request(app).post('/api/rewards').send(accor)).body;
    const edited = await request(app).put(`/api/rewards/${p.id}`).send({ ...accor, points: 9900, value: 17000 });
    expect(edited.body).toMatchObject({ points: 9900, value: 17000 });
    expect(edited.body.history[0]).toMatchObject({ points: 47, note: 'Adjusted' });

    expect((await request(app).post('/api/rewards').send(accor)).status).toBe(409);
    expect((await request(app).post('/api/rewards').send({ ...accor, name: 'x', points: -1 })).status).toBe(400);
    expect((await request(app).post(`/api/rewards/${p.id}/entries`).send({ date: '2026-11-08', points: 0 })).status).toBe(400);
    expect((await request(app).delete(`/api/rewards/${p.id}`)).status).toBe(204);
    expect((await request(app).post(`/api/rewards/${p.id}/entries`).send({ date: '2026-11-08', points: 5 })).status).toBe(404);
  });
});
