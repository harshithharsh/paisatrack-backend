import ExcelJS from 'exceljs';
import type { BudgetPlanInput } from '../domain/budget.js';

/** The value a cell shows: numbers and text as-is, formulas as their last computed result. */
function cellValue(v: ExcelJS.CellValue): string | number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'string') return v;
  if (typeof v === 'object' && 'result' in v) {
    const r = (v as ExcelJS.CellFormulaValue).result;
    return typeof r === 'number' || typeof r === 'string' ? r : null;
  }
  if (typeof v === 'object' && 'richText' in v) return (v as ExcelJS.CellRichTextValue).richText.map((t) => t.text).join('');
  return null;
}

const text = (v: string | number | null) => (typeof v === 'string' ? v.trim() : v === null ? '' : String(v));
const amount = (v: string | number | null) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

export class BudgetParseError extends Error {}

/**
 * Read a monthly budget laid out as in the "Salary_Budget" workbook: on the first sheet (or one named
 * "Monthly Budget"), an INCOME block (label | amount | note) ending at "Total income", then categories
 * whose header row is "N. Name | Monthly (₹)", each with lines until "Subtotal". Each income row becomes
 * an income category of its own (with one line of the same name), so Salary, Rent and so on sit side by
 * side. Only columns A–C are read; the summary columns to the right are ignored. Formula cells use their
 * saved results.
 */
export async function parseBudgetWorkbook(buffer: Buffer): Promise<BudgetPlanInput> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw new BudgetParseError('That file could not be read as an Excel (.xlsx) workbook.');
  }
  const ws = wb.getWorksheet('Monthly Budget') ?? wb.worksheets[0];
  if (!ws) throw new BudgetParseError('The workbook has no sheets.');

  const plan: BudgetPlanInput = { categories: [] };
  let current: BudgetPlanInput['categories'][number] | null = null;
  let inIncome = false;

  for (let r = 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const a = text(cellValue(row.getCell(1).value));
    const b = cellValue(row.getCell(2).value);
    const c = text(cellValue(row.getCell(3).value));
    if (!a) continue;

    if (/^income$/i.test(a)) {
      inIncome = true;
      current = null;
      continue;
    }
    const header = a.match(/^\d+\.\s*(.+)$/);
    if (header && /monthly/i.test(text(b))) {
      inIncome = false;
      current = { name: header[1].trim(), kind: 'expense', items: [] };
      plan.categories.push(current);
      continue;
    }
    if (/^(subtotal|total income)$/i.test(a)) {
      current = null;
      inIncome = false;
      continue;
    }
    const value = amount(b);
    if (value === null) continue;
    // Notes that are just percentages or numbers (formula columns) are not real notes.
    const item = { name: a.slice(0, 160), planned: Math.max(0, value), note: c && !/^[\d.]+$/.test(c) ? c.slice(0, 500) : null };
    if (inIncome) plan.categories.push({ name: a.slice(0, 120), kind: 'income', items: [item] });
    else if (current) current.items.push(item);
  }

  plan.categories = plan.categories.filter((cat) => cat.items.length > 0);
  if (!plan.categories.some((c) => c.kind === 'expense')) {
    throw new BudgetParseError('No budget categories found. Expected headings like "1. Savings & Investments" with a "Monthly (₹)" column.');
  }
  return plan;
}
