import ExcelJS from 'exceljs';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { BudgetParseError, parseBudgetWorkbook } from '../src/budget/parseExcel.js';
import { loadConfig } from '../src/config.js';
import { activeIn, endFrom, planFrom, plannedIn, prevMonth, savingsForMonth, type BudgetItemSchedule } from '../src/domain/budget.js';
import type { Holding } from '../src/domain/types.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { UpstoxClient } from '../src/upstox/client.js';
import { createFxService } from '../src/services/fx.js';

/** A workbook laid out like Salary_Budget.xlsx (invented amounts), including formulas and side columns. */
async function sampleWorkbook(opts: { dropFuel?: boolean } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Monthly Budget');
  ws.getCell('A1').value = 'Monthly Salary Budget';
  ws.addRow([]);
  ws.getRow(4).values = ['INCOME', 'Monthly (₹)', 'Notes', null, 'Category', 'Monthly (₹)', '% of income'];
  ws.getRow(5).values = ['Salary (in hand)', 100000, 'From you', null, '1. Savings', { formula: 'B13', result: 15000 }];
  ws.getRow(6).values = ['Rental income', 20000];
  ws.getRow(7).values = ['Total income', { formula: 'SUM(B5:B6)', result: 120000 }];
  ws.getRow(10).values = ['1. Savings & Investments', 'Monthly (₹)', 'Notes'];
  ws.getRow(11).values = ['MF – Equity fund', 10000];
  ws.getRow(12).values = ['Star Health (₹4,500/yr)', { formula: '4500/12', result: 375 }, 'Yearly ÷ 12'];
  ws.getRow(13).values = ['Subtotal', { formula: 'SUM(B11:B12)', result: 10375 }, { formula: 'B13/B7', result: 0.08 }];
  ws.getRow(15).values = ['9. Daily Living (variable)', 'Monthly (₹)', 'Notes'];
  ws.getRow(16).values = ['Groceries & household', 2000];
  if (!opts.dropFuel) ws.getRow(17).values = ['Fuel / transport', 13000];
  ws.getRow(18).values = ['Subtotal', { formula: 'SUM(B16:B17)', result: 15000 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('parseBudgetWorkbook', () => {
  it('reads income and categories, uses formula results, skips subtotals and side columns', async () => {
    const plan = await parseBudgetWorkbook(await sampleWorkbook());
    expect(plan.categories.map((c) => [c.name, c.kind, c.items.length])).toEqual([
      ['Salary (in hand)', 'income', 1],
      ['Rental income', 'income', 1],
      ['Savings & Investments', 'expense', 2],
      ['Daily Living (variable)', 'expense', 2],
    ]);
    expect(plan.categories[2].items[1]).toEqual({ name: 'Star Health (₹4,500/yr)', planned: 375, note: 'Yearly ÷ 12' });
    expect(plan.categories[0].items[0]).toEqual({ name: 'Salary (in hand)', planned: 100000, note: 'From you' });
  });

  it('rejects files that are not a budget', async () => {
    await expect(parseBudgetWorkbook(Buffer.from('not excel'))).rejects.toBeInstanceOf(BudgetParseError);
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('x').addRow(['hello', 1]);
    await expect(parseBudgetWorkbook(Buffer.from(await wb.xlsx.writeBuffer()))).rejects.toThrow(/No budget categories/);
  });
});

describe('savingsForMonth', () => {
  const p = (at: string, ...b: number[]) => ({ capturedAt: at, accounts: b.map((balance, i) => ({ name: `Bank ${i}`, balance })) });
  it('compares the latest balance in the month with the last one before it', () => {
    const s = savingsForMonth([p('2026-09-28T10:00:00Z', 1000, 500), p('2026-10-05T10:00:00Z', 1200, 500), p('2026-10-20T10:00:00Z', 1100, 900)], '2026-10');
    expect(s).toMatchObject({ latestTotal: 2000, startTotal: 1500, change: 500 });
    expect(s.accounts).toHaveLength(2);
  });
  it('has no change until there are two syncs to compare', () => {
    expect(savingsForMonth([p('2026-10-05T10:00:00Z', 1000)], '2026-10')).toMatchObject({ latestTotal: 1000, change: null });
    expect(savingsForMonth([], '2026-10')).toMatchObject({ latestTotal: null, change: null, accounts: [] });
  });
});

const setup = () => {
  const repo = new MemoryRepository();
  // A fixed rate, so tests never reach the internet.
  const fx = { usdInr: async () => ({ rate: 94, asOf: '2026-11-07T00:00:00.000Z' }), inrRates: async () => ({ rates: { INR: 1, USD: 94, EUR: 100 }, asOf: '2026-11-07T00:00:00.000Z' }) };
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), { upstox: new UpstoxClient(undefined), fx });
  return { app, repo };
};
const importFile = async (app: Parameters<typeof request>[0], buf: Buffer) =>
  request(app).post('/api/budget/import').send({ file: buf.toString('base64') });

type Line = { id: number; categoryId: number; name: string; actual: number; count: number };
type Cat = { id: number; name: string; items: Line[]; actual: number; count: number; unassigned: number };
const catNamed = (b: { categories: Cat[] }, name: string) => b.categories.find((c) => c.name === name)!;
const lineNamed = (b: { categories: Cat[] }, name: string) => b.categories.flatMap((c) => c.items).find((i) => i.name === name)!;

describe('budget API', () => {
  it('imports the plan and adds transactions up per line, category and month', async () => {
    const { app } = setup();
    const imp = await importFile(app, await sampleWorkbook());
    expect(imp.body).toMatchObject({ ok: true, categories: 4, items: 6, kept: 0, removed: 0 });

    let b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(b.totals).toMatchObject({ plannedIncome: 120000, plannedExpense: 25375, unallocated: 94625, actualIncome: 0, actualExpense: 0, transactions: 0 });

    const living = catNamed(b, 'Daily Living (variable)');
    const groceries = lineNamed(b, 'Groceries & household');
    const salary = lineNamed(b, 'Salary (in hand)');
    const add = (body: object) => request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, ...body });
    const bank = { kind: 'bank', name: 'HDFC Bank' };
    expect((await add({ date: '2026-10-03', amount: 1200, categoryId: living.id, itemId: groceries.id, account: bank, description: 'DMart' })).status).toBe(201);
    await add({ date: '2026-10-17', amount: 1250.5, categoryId: living.id, itemId: groceries.id, account: { kind: 'credit_card', name: 'HDFC Regalia' } });
    await add({ date: '2026-10-20', amount: 300, categoryId: living.id, itemId: null, account: { kind: 'cash', name: 'Cash' } });
    await add({ date: '2026-10-01', amount: 100000, categoryId: b.categories[0].id, itemId: salary.id, account: bank });
    await add({ date: '2026-11-02', amount: 999, categoryId: living.id, itemId: groceries.id });

    b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(b.totals).toMatchObject({ actualIncome: 100000, actualExpense: 2750.5, transactions: 4 });
    expect(catNamed(b, 'Daily Living (variable)')).toMatchObject({ actual: 2750.5, count: 3, unassigned: 300 });
    expect(lineNamed(b, 'Groceries & household')).toMatchObject({ actual: 2450.5, count: 2 });
    expect(b.transactions.map((t: { date: string }) => t.date)).toEqual(['2026-10-20', '2026-10-17', '2026-10-03', '2026-10-01']);
    expect((await request(app).get('/api/budget?month=2026-11')).body.totals).toMatchObject({ actualExpense: 999, transactions: 1 });

    // money in and out per account; accounts only named on transactions are listed too
    const acct = (kind: string, name: string) => b.accounts.find((a: { kind: string; name: string }) => a.kind === kind && a.name === name);
    expect(acct('bank', 'HDFC Bank')).toMatchObject({ spent: 1200, received: 100000, count: 2, id: null });
    expect(acct('credit_card', 'HDFC Regalia')).toMatchObject({ spent: 1250.5, count: 1 });
    expect(acct('cash', 'Cash')).toMatchObject({ spent: 300 });

    // edit and delete
    const dmart = b.transactions.find((t: { description: string | null }) => t.description === 'DMart');
    const edited = await request(app).put(`/api/budget/transactions/${dmart.id}`).send({ account: { kind: 'cash', name: 'Cash' }, ...dmart, amount: 1500 });
    expect(edited.body).toMatchObject({ amount: 1500, description: 'DMart' });
    expect((await request(app).delete(`/api/budget/transactions/${dmart.id}`)).status).toBe(204);
    expect((await request(app).get('/api/budget?month=2026-10')).body.totals.actualExpense).toBe(1550.5);
  });

  it('validates transactions', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const b = (await request(app).get('/api/budget')).body;
    const living = catNamed(b, 'Daily Living (variable)');
    const salary = lineNamed(b, 'Salary (in hand)');
    const post = (body: object) => request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date: '2026-10-03', amount: 10, categoryId: living.id, ...body });
    expect((await post({ amount: 0 })).status).toBe(400);
    expect((await post({ date: '2026-02-30' })).status).toBe(400);
    // Every transaction needs the account the money moved through.
    const noAccount = await post({ account: null });
    expect(noAccount.status).toBe(400);
    expect(noAccount.body.error.message).toBe('Pick the account this was paid from or received in');
    expect((await post({ categoryId: 999 })).status).toBe(404);
    const wrongLine = await post({ itemId: salary.id });
    expect(wrongLine.status).toBe(400);
    expect(wrongLine.body.error.message).toMatch(/not in this category/);
    expect((await request(app).put('/api/budget/transactions/999').send({ account: { kind: 'cash', name: 'Cash' }, date: '2026-10-03', amount: 10, categoryId: living.id })).status).toBe(404);
  });

  it('re-import keeps transactions: removed lines fall back to their category', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const b = (await request(app).get('/api/budget?month=2026-10')).body;
    const living = catNamed(b, 'Daily Living (variable)');
    for (const name of ['Groceries & household', 'Fuel / transport']) {
      await request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date: '2026-10-05', amount: 500, categoryId: living.id, itemId: lineNamed(b, name).id });
    }

    const again = await importFile(app, await sampleWorkbook({ dropFuel: true }));
    expect(again.body).toMatchObject({ items: 5, kept: 5, removed: 1 });
    const after = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(lineNamed(after, 'Groceries & household').actual).toBe(500);
    expect(lineNamed(after, 'Fuel / transport')).toBeUndefined();
    expect(catNamed(after, 'Daily Living (variable)')).toMatchObject({ actual: 1000, unassigned: 500 });
  });

  it('re-import keeps categories added in the app, with their lines and transactions', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const mine = (await request(app).post('/api/budget/categories').send({ name: 'Stock photography', kind: 'income' })).body;
    const line = (await request(app).post('/api/budget/items').send({ categoryId: mine.id, name: 'Stock photography', planned: 0, fromMonth: '2026-01' })).body;
    await request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date: '2026-10-09', amount: 2100, categoryId: mine.id, itemId: line.id });

    expect((await importFile(app, await sampleWorkbook())).body).toMatchObject({ categories: 4, removed: 0 });
    const b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(catNamed(b, 'Stock photography')).toMatchObject({ actual: 2100, unassigned: 0 });
    expect(lineNamed(b, 'Stock photography')).toMatchObject({ actual: 2100 });
  });

  it('adds, renames and deletes categories', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const created = await request(app).post('/api/budget/categories').send({ name: 'Pets', kind: 'expense' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Pets', kind: 'expense', position: 4 });
    await request(app).post('/api/budget/items').send({ categoryId: created.body.id, name: 'Food', planned: 1500, fromMonth: '2026-10' });
    await request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date: '2026-10-04', amount: 700, categoryId: created.body.id });

    let b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(b.categories.at(-1)).toMatchObject({ name: 'Pets', planned: 1500, actual: 700 });
    expect(b.totals.plannedExpense).toBe(26875);

    expect((await request(app).post('/api/budget/categories').send({ name: 'Pets', kind: 'expense' })).status).toBe(409);
    expect((await request(app).post('/api/budget/categories').send({ name: ' ', kind: 'expense' })).status).toBe(400);
    expect((await request(app).put(`/api/budget/categories/${created.body.id}`).send({ name: 'Rental income', kind: 'expense' })).status).toBe(409);
    expect((await request(app).put(`/api/budget/categories/${created.body.id}`).send({ name: 'Pet care', kind: 'expense' })).body.name).toBe('Pet care');

    expect((await request(app).delete(`/api/budget/categories/${created.body.id}`)).status).toBe(204);
    b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(b.categories.some((c: { name: string }) => c.name === 'Pet care')).toBe(false);
    expect(b.totals).toMatchObject({ plannedExpense: 25375, actualExpense: 0, transactions: 0 });
    expect((await request(app).delete('/api/budget/categories/999')).status).toBe(404);
  });

  it('adds up a line\'s transactions per month for its history', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const b = (await request(app).get('/api/budget')).body;
    const salary = lineNamed(b, 'Salary (in hand)');
    const add = (date: string, amount: number) =>
      request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date, amount, categoryId: b.categories[0].id, itemId: salary.id });
    await add('2026-09-01', 100000);
    await add('2026-10-01', 102000);
    await add('2026-10-15', 500);
    const h = (await request(app).get(`/api/budget/items/${salary.id}/history`)).body;
    expect(h.item).toEqual({ id: salary.id, name: 'Salary (in hand)', planned: 100000 });
    expect(h.months).toEqual([{ month: '2026-09', amount: 100000, count: 1, planned: 100000 }, { month: '2026-10', amount: 102500, count: 2, planned: 100000 }]);
    expect((await request(app).get('/api/budget/items/999/history')).status).toBe(404);
  });

  it('records dollar transactions in rupees, keeping the dollar amount and rate', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const b = (await request(app).get('/api/budget')).body;
    const living = catNamed(b, 'Daily Living (variable)');
    const post = (body: object) => request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date: '2026-10-09', categoryId: living.id, ...body });

    const usd = await post({ currency: 'USD', foreignAmount: 5.16, fxRate: 94.14, amount: 1 });
    expect(usd.status).toBe(201);
    expect(usd.body).toMatchObject({ currency: 'USD', foreignAmount: 5.16, fxRate: 94.14, amount: 485.76 });
    const inr = await post({ amount: 200, foreignAmount: 3, fxRate: 90 });
    expect(inr.body).toMatchObject({ currency: 'INR', amount: 200, foreignAmount: null, fxRate: null });
    expect((await post({ currency: 'USD', foreignAmount: 5 })).body.error.message).toBe('Enter the exchange rate');
    expect((await post({ currency: 'USD', fxRate: 94 })).status).toBe(400);
    expect((await request(app).get('/api/budget?month=2026-10')).body.totals.actualExpense).toBe(685.76);

    const edited = await request(app).put(`/api/budget/transactions/${usd.body.id}`).send({ account: { kind: 'cash', name: 'Cash' }, ...usd.body, foreignAmount: 10 });
    expect(edited.body).toMatchObject({ amount: 941.4, foreignAmount: 10 });
  });

  it('keeps a dollar wallet\'s balance in dollars and shows it in rupees at today\'s rate', async () => {
    const { app } = setup();
    const w = await request(app).post('/api/budget/accounts').send({ kind: 'wallet', name: 'Shutterstock', balance: 5.16, currency: 'USD' });
    expect(w.body).toMatchObject({ currency: 'USD', balance: 5.16 });
    const b = (await request(app).get('/api/budget')).body;
    expect(b.fx).toMatchObject({ usdInr: 94, asOf: '2026-11-07T00:00:00.000Z' });
    expect(b.accounts.find((a: { name: string }) => a.name === 'Shutterstock')).toMatchObject({ balance: 5.16, currency: 'USD', balanceInr: 485.04 });
    expect((await request(app).get('/api/budget/fx')).body).toMatchObject({ usdInr: 94, asOf: '2026-11-07T00:00:00.000Z' });
  });

  it('records euros and other major currencies at their rate, and keeps a euro account in euros', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const cat = (await request(app).get('/api/budget?month=2026-10')).body.categories[2];
    const eur = await request(app).post('/api/budget/transactions').send({
      date: '2026-10-05', currency: 'EUR', foreignAmount: 20, fxRate: 100.5, categoryId: cat.id, account: { kind: 'wallet', name: 'Revolut EUR' },
    });
    expect(eur.body).toMatchObject({ currency: 'EUR', foreignAmount: 20, fxRate: 100.5, amount: 2010 });
    expect((await request(app).post('/api/budget/transactions').send({ date: '2026-10-05', currency: 'XYZ', foreignAmount: 1, fxRate: 1, categoryId: cat.id, account: { kind: 'cash', name: 'Cash' } })).status).toBe(400);

    await request(app).post('/api/budget/accounts').send({ kind: 'wallet', name: 'Euro wallet', balance: 50, currency: 'EUR' });
    const b = (await request(app).get('/api/budget')).body;
    expect(b.accounts.find((a: { name: string }) => a.name === 'Euro wallet')).toMatchObject({ balance: 50, currency: 'EUR', balanceInr: 5000 });
    const fx = (await request(app).get('/api/budget/fx')).body;
    expect(fx.rates).toMatchObject({ INR: 1, USD: 94, EUR: 100 });
    expect(fx.currencies).toEqual(expect.arrayContaining(['INR', 'USD', 'EUR', 'GBP', 'AED', 'JPY']));
  });

  it('accepts any world currency, and saves the currency the app shows amounts in', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const cat = (await request(app).get('/api/budget?month=2026-10')).body.categories[2];
    const myr = await request(app).post('/api/budget/transactions').send({
      date: '2026-10-05', currency: 'myr', foreignAmount: 50, fxRate: 20, categoryId: cat.id, account: { kind: 'cash', name: 'Cash' },
    });
    expect(myr.status).toBe(201);
    expect(myr.body).toMatchObject({ currency: 'MYR', amount: 1000 });
    expect((await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'DBS', balance: 100, currency: 'SGD' })).status).toBe(201);
    expect((await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Fake', balance: 1, currency: 'ABC' })).status).toBe(400);

    expect((await request(app).get('/api/budget/display')).body.currency).toBe('INR');
    expect((await request(app).put('/api/budget/display').send({ currency: 'SGD' })).body.currency).toBe('SGD');
    expect((await request(app).get('/api/budget/display')).body.currency).toBe('SGD');
    expect((await request(app).put('/api/budget/display').send({ currency: 'XYZ' })).status).toBe(400);
    expect((await request(app).get('/api/budget/fx')).body.currencies.length).toBeGreaterThan(150);
  });

  it('keeps an account in the currency it was added in', async () => {
    const { app } = setup();
    const dbs = (await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'DBS', balance: 500, currency: 'SGD' })).body;
    const card = (await request(app).post('/api/budget/accounts').send({ kind: 'credit_card', name: 'Atlas', balance: 100, currency: 'INR' })).body;
    const edited = await request(app).put(`/api/budget/accounts/${dbs.id}`).send({ kind: 'bank', name: 'DBS Multiplier', balance: 600, currency: 'INR' });
    expect(edited.body).toMatchObject({ name: 'DBS Multiplier', balance: 600, currency: 'SGD' });
    expect((await request(app).put(`/api/budget/accounts/${card.id}`).send({ kind: 'credit_card', name: 'Atlas', balance: 90, currency: 'USD' })).body.currency).toBe('INR');
    expect((await request(app).put('/api/budget/accounts/9999').send({ kind: 'bank', name: 'x', balance: 1 })).status).toBe(404);
  });

  it('saves the default currency for new entries, and refuses one it does not know', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/budget/currency')).body.currency).toBe('INR');
    expect((await request(app).put('/api/budget/currency').send({ currency: 'GBP' })).body.currency).toBe('GBP');
    expect((await request(app).get('/api/budget/currency')).body.currency).toBe('GBP');
    expect((await request(app).put('/api/budget/currency').send({ currency: 'XYZ' })).status).toBe(400);
  });

  it('adds, edits and deletes plan lines, and validates input', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const cat = (await request(app).get('/api/budget')).body.categories[2];
    const created = await request(app).post('/api/budget/items').send({ categoryId: cat.id, name: 'Eating out', planned: 2000, note: null });
    expect(created.status).toBe(201);
    expect((await request(app).put(`/api/budget/items/${created.body.id}`).send({ name: 'Eating out', planned: 2500, note: 'Swiggy' })).body).toMatchObject({ planned: 2500, note: 'Swiggy' });
    expect((await request(app).delete(`/api/budget/items/${created.body.id}`)).status).toBe(204);
    expect((await request(app).post('/api/budget/items').send({ categoryId: 999, name: 'x', planned: 1 })).status).toBe(404);
    expect((await request(app).get('/api/budget?month=oct')).status).toBe(400);
    const bad = await request(app).post('/api/budget/import').send({ file: Buffer.from('nope').toString('base64') });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/could not be read/);
  });

  it('lists INDmoney bank balances and credit cards, plus manual cards, as accounts', async () => {
    const { app, repo } = setup();
    const sa = (name: string, v: number): Holding => ({
      id: name, assetName: name, assetType: 'Savings Accounts', symbol: null, broker: null, currency: 'INR', currencyAssumed: false,
      quantity: null, investedAmount: v, currentValue: v, profitLoss: 0, returnPct: 0,
    });
    const snap = (at: string, a: number, b: number) => repo.forUser(1).saveSnapshot({
      syncRunId: 1, capturedAt: at, dataSource: 'mock', allocation: [], holdings: [sa('HDFC Bank', a), sa('SBI', b)],
      liabilities: { currency: 'INR', total: 5000, loansTotal: 0, creditCardsTotal: 5000, itemsTotal: 5000, items: [
        { id: 'c1', kind: 'credit_card', name: 'HDFC Regalia •• 1387', detail: null, amount: 5000, dueDate: '2026-11-05' },
        { id: 'l1', kind: 'loan', name: 'Home loan', detail: null, amount: 900000, dueDate: null },
      ] },
      summary: { currency: 'INR', holdingsCount: 2, totalCurrentValue: a + b, totalInvested: null, totalProfitLoss: null, returnPct: null,
        coverage: { withCurrentValue: 2, withCostBasis: 0, excludedOtherCurrency: 0 }, netWorth: null, liabilities: null },
    });
    await snap('2026-09-30T10:00:00Z', 40000, 30000);
    await snap('2026-10-25T10:00:00Z', 48000, 31000);
    await repo.forUser(1).createManualLiability({ name: 'Amex Gold', kind: 'credit_card', lender: null, amount: 1200, dueDate: null });
    await repo.forUser(1).createManualLiability({ name: 'Car loan', kind: 'loan', lender: null, amount: 300000, dueDate: null });

    const b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(b.savings).toMatchObject({ latestTotal: 79000, startTotal: 70000, change: 9000 });
    // The list starts from INDmoney and Cash, with no balances of your own yet.
    type A = { id: number; kind: string; name: string; balance: number | null; reference: { amount: number; source: string; dueDate: string | null } | null };
    expect(b.accounts.map((a: A) => [a.kind, a.name, a.balance, a.reference?.source ?? null])).toEqual([
      ['bank', 'HDFC Bank', null, 'indmoney'],
      ['bank', 'SBI', null, 'indmoney'],
      ['credit_card', 'HDFC Regalia •• 1387', null, 'indmoney'],
      ['credit_card', 'Amex Gold', null, 'manual'],
      ['cash', 'Cash', null, null],
    ]);
    expect(b.accounts[0].reference).toMatchObject({ amount: 48000 });
    expect(b.accounts[2].reference).toMatchObject({ amount: 5000, dueDate: '2026-11-05' });
  });

  it('keeps your own balances, renames carry to transactions, and syncs never change the list', async () => {
    const { app, repo } = setup();
    await importFile(app, await sampleWorkbook());
    let b = (await request(app).get('/api/budget?month=2026-10')).body;
    const cash = b.accounts.find((a: { name: string }) => a.name === 'Cash');
    const living = catNamed(b, 'Daily Living (variable)');
    await request(app).post('/api/budget/transactions').send({ date: '2026-10-05', amount: 200, categoryId: living.id, account: { kind: 'cash', name: 'Cash' } });

    // Edit the balance and rename
    const put = await request(app).put(`/api/budget/accounts/${cash.id}`).send({ kind: 'cash', name: 'Wallet', balance: 3500 });
    expect(put.body).toMatchObject({ name: 'Wallet', balance: 3500 });
    expect(put.body.balanceUpdatedAt).toBeTruthy();
    b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(b.accounts.find((a: { name: string }) => a.name === 'Wallet')).toMatchObject({ balance: 3500, spent: 200, count: 1 });
    expect(b.transactions[0].account).toEqual({ kind: 'cash', name: 'Wallet' });

    // Add, duplicate, validate, remove
    const added = await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Kotak Salary', balance: 125000.5 });
    expect(added.status).toBe(201);
    expect((await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Kotak Salary' })).status).toBe(409);
    expect((await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: '' })).status).toBe(400);
    expect((await request(app).delete(`/api/budget/accounts/${added.body.id}`)).status).toBe(204);
    expect((await request(app).put('/api/budget/accounts/999').send({ kind: 'bank', name: 'x', balance: 1 })).status).toBe(404);

    // A new sync with another bank account doesn't add it to your list
    const sa = (name: string, v: number): Holding => ({
      id: name, assetName: name, assetType: 'Savings Accounts', symbol: null, broker: null, currency: 'INR', currencyAssumed: false,
      quantity: null, investedAmount: v, currentValue: v, profitLoss: 0, returnPct: 0,
    });
    await repo.forUser(1).saveSnapshot({
      syncRunId: 2, capturedAt: '2026-10-26T10:00:00Z', dataSource: 'mock', allocation: [], liabilities: null, holdings: [sa('New Bank', 1)],
      summary: { currency: 'INR', holdingsCount: 1, totalCurrentValue: 1, totalInvested: null, totalProfitLoss: null, returnPct: null,
        coverage: { withCurrentValue: 1, withCostBasis: 0, excludedOtherCurrency: 0 }, netWorth: null, liabilities: null },
    });
    b = (await request(app).get('/api/budget?month=2026-10')).body;
    expect(b.accounts.map((a: { name: string }) => a.name)).not.toContain('New Bank');
  });
});

describe('balances that follow your transactions', () => {
  afterEach(() => vi.useRealTimers());

  it('moves a typed balance by what you record afterwards: banks down for spending, cards up; retyping starts again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T09:00:00Z'));
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    let b = (await request(app).get('/api/budget?month=2026-11')).body;
    const living = catNamed(b, 'Daily Living (variable)');
    const salary = { id: lineNamed(b, 'Salary (in hand)').categoryId };
    const add = (body: object) => request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, ...body });
    const bank = (await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Union Bank', balance: 348 })).body;
    const card = (await request(app).post('/api/budget/accounts').send({ kind: 'credit_card', name: 'Atlas', balance: 8865.9 })).body;

    // Recorded before the balance was typed: already in it.
    vi.setSystemTime(new Date('2026-11-14T08:00:00Z'));
    await add({ date: '2026-11-04', amount: 50, categoryId: living.id, account: { kind: 'bank', name: 'Union Bank' } });

    vi.setSystemTime(new Date('2026-11-14T10:00:00Z'));
    await add({ date: '2026-11-14', amount: 8450, categoryId: salary.id, account: { kind: 'bank', name: 'Union Bank' } });
    await add({ date: '2026-11-14', amount: 7080, categoryId: living.id, account: { kind: 'bank', name: 'Union Bank' } });
    // Dated last month but recorded now: still moves today's balance.
    await add({ date: '2026-10-30', amount: 80, categoryId: living.id, account: { kind: 'bank', name: 'Union Bank' } });
    await add({ date: '2026-11-14', amount: 3003, categoryId: living.id, account: { kind: 'credit_card', name: 'Atlas' } });

    b = (await request(app).get('/api/budget?month=2026-11')).body;
    const acct = (name: string) => b.accounts.find((a: { name: string }) => a.name === name);
    expect(acct('Union Bank')).toMatchObject({ balance: 1638, balanceInr: 1638, enteredBalance: 348, sinceEntered: { change: 1290, count: 3 } });
    expect(acct('Atlas')).toMatchObject({ balance: 11868.9, enteredBalance: 8865.9, sinceEntered: { change: 3003, count: 1 } });

    // Typing the real balance makes it the new starting point.
    vi.setSystemTime(new Date('2026-11-14T11:00:00Z'));
    await request(app).put(`/api/budget/accounts/${bank.id}`).send({ kind: 'bank', name: 'Union Bank', balance: 1500 });
    b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(acct('Union Bank')).toMatchObject({ balance: 1500, sinceEntered: { change: 0, count: 0 } });

    // Retyping the same number still starts again (the spend below was already in it).
    vi.setSystemTime(new Date('2026-11-14T12:00:00Z'));
    await add({ date: '2026-11-14', amount: 100, categoryId: living.id, account: { kind: 'bank', name: 'Union Bank' } });
    vi.setSystemTime(new Date('2026-11-14T13:00:00Z'));
    await request(app).put(`/api/budget/accounts/${bank.id}`).send({ kind: 'bank', name: 'Union Bank', balance: 1500 });
    b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(acct('Union Bank')).toMatchObject({ balance: 1500, sinceEntered: { change: 0, count: 0 } });
    expect(card.id).toBeTruthy();
  });
});

describe('transfers between your own accounts', () => {
  afterEach(() => vi.useRealTimers());

  it('pays a card from savings: the bank goes down, the card owes less, and budget totals stay the same', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T09:00:00Z'));
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Union Bank', balance: 50000 });
    await request(app).post('/api/budget/accounts').send({ kind: 'credit_card', name: 'Atlas', balance: 12000 });
    const before = (await request(app).get('/api/budget?month=2026-11')).body;

    vi.setSystemTime(new Date('2026-11-14T10:00:00Z'));
    const paid = await request(app).post('/api/budget/transfers').send({
      date: '2026-11-14', amount: 12000, from: { kind: 'bank', name: 'Union Bank' }, to: { kind: 'credit_card', name: 'Atlas' }, note: 'Card bill',
    });
    expect(paid.status).toBe(201);

    let b = (await request(app).get('/api/budget?month=2026-11')).body;
    const acct = (name: string) => b.accounts.find((a: { name: string }) => a.name === name);
    expect(acct('Union Bank')).toMatchObject({ balance: 38000, sinceEntered: { change: -12000, count: 1 } });
    expect(acct('Atlas')).toMatchObject({ balance: 0, sinceEntered: { change: -12000, count: 1 } });
    expect(b.totals).toEqual(before.totals);
    expect(b.transfers).toEqual([expect.objectContaining({ id: paid.body.id, amount: 12000, note: 'Card bill' })]);
    expect((await request(app).get('/api/budget?month=2026-12')).body.transfers).toEqual([]);

    // Edit and delete put the balances back.
    await request(app).put(`/api/budget/transfers/${paid.body.id}`).send({ ...paid.body, amount: 5000 });
    b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(acct('Union Bank').balance).toBe(45000);
    expect(acct('Atlas').balance).toBe(7000);
    expect((await request(app).delete(`/api/budget/transfers/${paid.body.id}`)).status).toBe(204);
    b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(acct('Union Bank').balance).toBe(50000);
    expect(acct('Atlas').balance).toBe(12000);
  });

  it('lists everything recorded on one account, every month, as money in or out of it', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const b = (await request(app).get('/api/budget?month=2026-10')).body;
    const living = catNamed(b, 'Daily Living (variable)');
    const salary = lineNamed(b, 'Salary (in hand)');
    const bank = { kind: 'bank', name: 'Union Bank' };
    await request(app).post('/api/budget/transactions').send({ date: '2026-10-03', amount: 500, categoryId: living.id, account: bank, description: 'Groceries' });
    await request(app).post('/api/budget/transactions').send({ date: '2026-11-01', amount: 100000, categoryId: salary.categoryId, itemId: salary.id, account: bank });
    await request(app).post('/api/budget/transactions').send({ date: '2026-11-02', amount: 99, categoryId: living.id, account: { kind: 'cash', name: 'Cash' } });
    await request(app).post('/api/budget/transfers').send({ date: '2026-11-05', amount: 12000, from: bank, to: { kind: 'credit_card', name: 'Atlas' } });

    const res = await request(app).get('/api/budget/accounts/activity?kind=bank&name=Union%20Bank');
    expect(res.body.entries.map((e: { type: string; date: string; direction: string; title: string }) => [e.type, e.date, e.direction, e.title])).toEqual([
      ['transfer', '2026-11-05', 'out', 'To Atlas'],
      ['transaction', '2026-11-01', 'in', 'Salary (in hand)'],
      ['transaction', '2026-10-03', 'out', 'Groceries'],
    ]);
    const card = (await request(app).get('/api/budget/accounts/activity?kind=credit_card&name=Atlas')).body.entries;
    expect(card).toEqual([expect.objectContaining({ type: 'transfer', direction: 'in', title: 'From Union Bank', amount: 12000 })]);
    expect((await request(app).get('/api/budget/accounts/activity?kind=bank')).status).toBe(400);
  });

  it('refuses a transfer to the same account, and follows an account rename', async () => {
    const { app } = setup();
    const bank = (await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Union Bank', balance: 100 })).body;
    const same = await request(app).post('/api/budget/transfers').send({ date: '2026-11-14', amount: 10, from: { kind: 'bank', name: 'Union Bank' }, to: { kind: 'bank', name: 'Union Bank' } });
    expect(same.status).toBe(400);
    expect(same.body.error.message).toBe('Pick two different accounts');
    await request(app).post('/api/budget/transfers').send({ date: '2026-11-14', amount: 10, from: { kind: 'bank', name: 'Union Bank' }, to: { kind: 'cash', name: 'Cash' } });
    await request(app).put(`/api/budget/accounts/${bank.id}`).send({ kind: 'bank', name: 'Union Bank of India', balance: 100 });
    const t = (await request(app).get('/api/budget?month=2026-11')).body.transfers[0];
    expect(t.from).toEqual({ kind: 'bank', name: 'Union Bank of India' });
  });
});

describe('exchange rate service', () => {
  const reply = (rate: number) => new Response(JSON.stringify({ result: 'success', rates: { INR: rate }, time_last_update_utc: 'Sat, 07 Nov 2026 00:02:31 +0000' }));
  it('caches the rate, refreshes it when stale, and keeps the last good rate if a refresh fails', async () => {
    let t = 0;
    const fetcher = vi.fn().mockResolvedValueOnce(reply(94.139177)).mockRejectedValueOnce(new Error('offline'));
    const fx = createFxService({ fetcher: fetcher as unknown as typeof fetch, ttlMs: 1000, now: () => t });
    expect(await fx.usdInr()).toEqual({ rate: 94.1392, asOf: '2026-11-07T00:02:31.000Z' });
    expect(await fx.usdInr()).toMatchObject({ rate: 94.1392 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    t = 5000;
    expect(await fx.usdInr()).toMatchObject({ rate: 94.1392 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('works out every currency in rupees from the dollar-based feed', async () => {
    const body = { result: 'success', rates: { USD: 1, INR: 94, EUR: 0.94, GBP: 0.8, JPY: 150 }, time_last_update_utc: 'Sat, 07 Nov 2026 00:02:31 +0000' };
    const fx = createFxService({ fetcher: (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch });
    const t = await fx.inrRates();
    expect(t?.rates).toMatchObject({ INR: 1, USD: 94, EUR: 100, GBP: 117.5, JPY: 0.6267 });
    expect(t?.rates.AED).toBeUndefined();
    const wide = createFxService({ fetcher: (async () => new Response(JSON.stringify({ ...body, rates: { ...body.rates, MYR: 4.7, THB: 36 } }))) as unknown as typeof fetch });
    expect((await wide.inrRates())?.rates).toMatchObject({ MYR: 20, THB: 2.6111 });
  });
  it('has no rate when the source never answered', async () => {
    const fx = createFxService({ fetcher: (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch });
    expect(await fx.usdInr()).toBeNull();
  });
});

describe('cash flow', () => {
  it('adds up money in and out per month for the last months, oldest first', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-14T09:00:00Z'));
    try {
      const { app } = setup();
      await importFile(app, await sampleWorkbook());
      const b = (await request(app).get('/api/budget?month=2026-11')).body;
      const living = catNamed(b, 'Daily Living (variable)');
      const salary = { id: lineNamed(b, 'Salary (in hand)').categoryId };
      const add = (date: string, amount: number, categoryId: number) => request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date, amount, categoryId });
      await add('2026-10-01', 100000, salary.id);
      await add('2026-10-05', 30000, living.id);
      await add('2026-11-01', 100000, salary.id);
      await add('2026-11-03', 120000, living.id);
      const r = (await request(app).get('/api/budget/cashflow?months=3')).body;
      // Starts at the first month with anything recorded; the freed slot is the coming month, left blank.
      expect(r.months).toEqual([
        { month: '2026-10', income: 100000, expense: 30000, saved: 70000, transactions: 2 },
        { month: '2026-11', income: 100000, expense: 120000, saved: -20000, transactions: 2 },
        { month: '2026-12', income: 0, expense: 0, saved: 0, transactions: 0, upcoming: true },
      ]);
      expect((await request(app).get('/api/budget/cashflow')).body.months).toHaveLength(6);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a plan that changes from a month onwards', () => {
  const s = (o: Partial<BudgetItemSchedule> = {}): BudgetItemSchedule => ({ planned: 25000, fromMonth: null, untilMonth: null, changes: [], ...o });

  it('keeps earlier months at their amount when the plan changes later', () => {
    const next = planFrom(s(), '2027-01', 27000);
    expect(plannedIn(next, '2026-12')).toBe(25000);
    expect(plannedIn(next, '2027-01')).toBe(27000);
    expect(plannedIn(next, '2027-06')).toBe(27000);
    // A later change replaces what came after it, and the same amount again adds nothing.
    const again = planFrom(planFrom(next, '2027-04', 30000), '2027-02', 28000);
    expect(again.changes).toEqual([{ from: '2027-01', planned: 27000 }, { from: '2027-02', planned: 28000 }]);
    expect(planFrom(next, '2027-03', 27000).changes).toEqual(next.changes);
  });

  it('ends a line after a month, or deletes one that was never in an earlier month', () => {
    const ended = endFrom(s({ changes: [{ from: '2027-03', planned: 1 }] }), '2027-02');
    expect(ended).toMatchObject({ untilMonth: '2027-01', changes: [] });
    expect(activeIn(ended as BudgetItemSchedule, '2027-01')).toBe(true);
    expect(activeIn(ended as BudgetItemSchedule, '2027-02')).toBe(false);
    expect(endFrom(s({ fromMonth: '2027-02' }), '2027-02')).toBe('delete');
    expect(prevMonth('2027-01')).toBe('2026-12');
  });

  it('changes, adds and removes lines from a month without touching earlier months', async () => {
    const { app } = setup();
    await importFile(app, await sampleWorkbook());
    const month = async (m: string) => (await request(app).get(`/api/budget?month=${m}`)).body;
    const fuel = lineNamed(await month('2026-12'), 'Fuel / transport');

    // Fuel goes to ₹9,000 from January: December is unchanged.
    const changed = await request(app).put(`/api/budget/items/${fuel.id}`).send({ name: fuel.name, planned: 9000, note: null, fromMonth: '2027-01' });
    expect(changed.status).toBe(200);
    expect(lineNamed(await month('2026-12'), 'Fuel / transport')).toMatchObject({ planned: 13000 });
    expect(lineNamed(await month('2027-01'), 'Fuel / transport')).toMatchObject({ planned: 9000 });
    expect((await month('2026-12')).totals.plannedExpense - (await month('2027-01')).totals.plannedExpense).toBe(4000);

    // A gym line from February only.
    const cat = catNamed(await month('2027-02'), 'Daily Living (variable)');
    const gym = (await request(app).post('/api/budget/items').send({ categoryId: cat.id, name: 'Gym', planned: 2500, fromMonth: '2027-02' })).body;
    expect(lineNamed(await month('2027-01'), 'Gym')).toBeUndefined();
    expect(lineNamed(await month('2027-02'), 'Gym')).toMatchObject({ planned: 2500 });

    // Groceries leave the plan from March; February still has them, and spending recorded in March still shows.
    const groceries = lineNamed(await month('2027-02'), 'Groceries & household');
    expect((await request(app).delete(`/api/budget/items/${groceries.id}?from=2027-03`)).status).toBe(204);
    expect(lineNamed(await month('2027-02'), 'Groceries & household')).toMatchObject({ planned: 2000 });
    expect(lineNamed(await month('2027-03'), 'Groceries & household')).toBeUndefined();
    await request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, date: '2027-03-04', amount: 300, categoryId: cat.id, itemId: groceries.id });
    expect(lineNamed(await month('2027-03'), 'Groceries & household')).toMatchObject({ planned: 0, actual: 300 });

    // Adding it again later brings it back from then, with its earlier months kept.
    const back = await request(app).post('/api/budget/items').send({ categoryId: cat.id, name: 'Groceries & household', planned: 2200, fromMonth: '2027-05' });
    expect(back.status).toBe(201);
    expect(back.body.id).toBe(groceries.id);
    expect(lineNamed(await month('2027-02'), 'Groceries & household')).toMatchObject({ planned: 2000 });
    expect(lineNamed(await month('2027-05'), 'Groceries & household')).toMatchObject({ planned: 2200 });

    // Removing a line from the month it started deletes it.
    expect((await request(app).delete(`/api/budget/items/${gym.id}?from=2027-02`)).status).toBe(204);
    expect(lineNamed(await month('2027-02'), 'Gym')).toBeUndefined();
    // Undo puts a whole plan back exactly.
    const undo = await request(app).put(`/api/budget/items/${fuel.id}/schedule`).send({ planned: 13000, fromMonth: null, untilMonth: null, changes: [] });
    expect(undo.body).toMatchObject({ planned: 13000, changes: [] });
    expect(lineNamed(await month('2027-01'), 'Fuel / transport')).toMatchObject({ planned: 13000 });
  });
});
