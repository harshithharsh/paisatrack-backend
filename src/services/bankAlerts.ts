/**
 * Reads Indian bank, card and UPI alert emails ("Rs.649.00 has been debited from your HDFC Bank Credit Card ending
 * 1387 at NETFLIX on 12-01-27") into a transaction: amount, money out or in, merchant and the account's last 4 digits.
 * Works on the email's own text on this server; nothing is sent to an AI. Emails that aren't a payment (OTPs,
 * statements, due-date reminders, offers) give null.
 */

export type AlertDirection = 'out' | 'in';

export interface ParsedAlert {
  direction: AlertDirection;
  amount: number;
  /** Who was paid, or who paid you; null when the alert doesn't say. */
  merchant: string | null;
  /** The account's or card's last 4 digits, when the alert gives them. */
  last4: string | null;
  /** A card alert (credit card), not a bank account one. */
  card: boolean;
}

/** The senders PaisaTrack reads, by their email domain. Only mail from these is ever fetched. */
export const ALERT_SENDERS: { name: string; domains: string[] }[] = [
  { name: 'HDFC Bank', domains: ['hdfcbank.net', 'hdfcbank.com', 'hdfcbank.bank.in'] },
  { name: 'ICICI Bank', domains: ['icicibank.com', 'icici.bank.in'] },
  { name: 'Axis Bank', domains: ['axisbank.com', 'axis.bank.in'] },
  { name: 'SBI', domains: ['sbi.co.in', 'sbicard.com'] },
  { name: 'Kotak Bank', domains: ['kotak.com', 'kotak.bank.in'] },
  { name: 'YES Bank', domains: ['yesbank.in'] },
  { name: 'IndusInd Bank', domains: ['indusind.com'] },
  { name: 'IDFC FIRST Bank', domains: ['idfcfirstbank.com'] },
  { name: 'Federal Bank', domains: ['federalbank.co.in'] },
  { name: 'AU Bank', domains: ['aubank.in'] },
  { name: 'Standard Chartered', domains: ['sc.com'] },
  { name: 'HSBC', domains: ['hsbc.co.in'] },
  { name: 'American Express', domains: ['americanexpress.com', 'aexp.com'] },
  { name: 'OneCard', domains: ['getonecard.app'] },
  { name: 'UPI apps', domains: ['phonepe.com', 'paytm.com', 'paytmbank.com'] },
];

/** The sender's name for an email's From header ("HDFC Bank InstaAlerts <alerts@hdfcbank.net>" → "HDFC Bank"). */
export function senderOf(from: string): string | null {
  const address = (from.match(/<([^>]+)>/)?.[1] ?? from).trim().toLowerCase();
  const domain = address.split('@')[1] ?? '';
  const hit = ALERT_SENDERS.find((s) => s.domains.some((d) => domain === d || domain.endsWith(`.${d}`)));
  return hit?.name ?? null;
}

/** Gmail search for alerts from these senders since `afterEpochSeconds`. */
export function alertQuery(afterEpochSeconds: number, skip: string[] = []): string {
  const domains = ALERT_SENDERS.filter((s) => !skip.includes(s.name)).flatMap((s) => s.domains);
  return `from:(${domains.join(' OR ')}) after:${Math.floor(afterEpochSeconds)}`;
}

/** An HTML email as plain text: tags, styles and entities removed, spaces collapsed. */
export function textOf(html: string): string {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|td|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#8377;|&#x20b9;/gi, '₹')
    .replace(/&(lt|gt|quot|#39|apos);/gi, (_m, e: string) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" } as Record<string, string>)[e.toLowerCase()] ?? ' ')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

const OUT_WORDS = /\b(debited|spent|paid|withdrawn|deducted|sent|purchase|transaction of|charged|auto-?debit(?:ed)?)\b/i;
const IN_WORDS = /\b(credited|received|deposited|refund(?:ed)?|reversed|cashback of)\b/i;
/** Alerts about a payment still to come, a login or an offer: not a transaction. */
const NOT_A_PAYMENT = /\b(otp|one[- ]time password|is due|due on|due date|minimum amount due|payment reminder|statement (?:for|is)|will be debited|is scheduled|request(?:ed)? (?:money|for)|has requested|pre-?approved|offer|e-?mandate (?:registered|created))\b/i;

const STOP = /\s+(?:on|at|via|for|using|ref(?:erence)?|upi|with|from|by|avl|available|info|txn|transaction|dated|-)\b|[.,;:\n|]|\s{2,}|$/i;

/** Cleans a merchant name: "NETFLIX.COM " → "Netflix.com", "swiggy@icici" → "Swiggy". */
export function cleanMerchant(raw: string): string | null {
  let m = raw.trim().replace(/^(?:vpa|m\/s\.?|ms\.?)\s+/i, '');
  if (m.includes('@')) m = m.split('@')[0].replace(/[._-]?\d+$/, '').replace(/[._-]/g, ' ');
  m = m.replace(/\s+/g, ' ').replace(/[*#]+/g, ' ').trim();
  if (m.length < 2 || /^\d+$/.test(m) || /^(your|a\/c|account|card|the|upi|imps|neft|rtgs|self)$/i.test(m)) return null;
  // Title-case names shouted in capitals; keep mixed case as the bank wrote it.
  if (m === m.toUpperCase()) m = m.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  return m.slice(0, 60);
}

function merchantOf(text: string, direction: AlertDirection): string | null {
  // Every place the pattern matches, in order ("by UPI from R KUMAR": "UPI" is skipped, "R KUMAR" is the name).
  const name = (re: RegExp) => {
    const g = new RegExp(re.source, 'gi');
    for (let hit = g.exec(text); hit; hit = g.exec(text)) {
      const n = cleanMerchant(hit[1].split(STOP)[0]);
      if (n) return n;
      // Look again just after this match's start, so "from R KUMAR" inside "by UPI from R KUMAR" is found.
      g.lastIndex = hit.index + 1;
    }
    return null;
  };
  const vpaName = text.match(/\bVPA\s+\S+\s*\(([^)]{2,60})\)/i)?.[1];
  if (vpaName) return cleanMerchant(vpaName);
  const patterns = direction === 'out'
    ? [/\b(?:at|to|towards|on account of)\s+(?:vpa\s+)?([A-Za-z0-9][^\n]{1,80})/i, /\bInfo:?\s*([^\n]{2,80})/i]
    : [/\b(?:from|by)\s+(?:vpa\s+)?([A-Za-z0-9][^\n]{1,80})/i, /\bInfo:?\s*([^\n]{2,80})/i];
  for (const re of patterns) {
    const n = name(re);
    if (n && !/^(?:your|a\/c|account|card|xx)/i.test(n)) return n;
  }
  return null;
}

/** Reads one alert; null when it isn't a completed payment in or out. */
export function parseAlert(subject: string, body: string): ParsedAlert | null {
  const text = `${subject}\n${body}`.replace(/\u00a0/g, ' ');
  if (NOT_A_PAYMENT.test(text) && !/\b(has been|was|is) (debited|credited)\b/i.test(text)) return null;
  const amountHit = text.match(/(?:₹|\bRs\.?|\bINR)\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!amountHit) return null;
  const amount = Number(amountHit[1].replace(/,/g, ''));
  if (!(amount > 0) || amount > 1e10) return null;
  const out = text.search(OUT_WORDS);
  const inn = text.search(IN_WORDS);
  if (out < 0 && inn < 0) return null;
  const direction: AlertDirection = inn >= 0 && (out < 0 || inn < out) ? 'in' : 'out';
  const last4 =
    text.match(/(?:a\/c|acct|account|card)[^\n\d]{0,25}?(?:ending(?:\s*(?:with|in))?|no\.?|number|[x*•]+)\s*[x*•]*\s*(\d{4})\b/i)?.[1] ??
    text.match(/[xX*•]{2,}\s?(\d{4})\b/)?.[1] ??
    null;
  const card = /\bcredit card\b|\bcard (?:ending|no|xx)/i.test(text) && !/\bdebit card\b/i.test(text);
  return { direction, amount, merchant: merchantOf(text, direction), last4, card };
}
