import { Router } from 'express';

/**
 * Public pages the app stores and the DPDP Act ask for: the privacy policy and a support page. No sign-in needed.
 * Who runs the service and how to reach them come from the environment (LEGAL_OPERATOR, SUPPORT_EMAIL), so no
 * personal detail is written into the code.
 */
export function legalRouter(env: NodeJS.ProcessEnv = process.env): Router {
  const r = Router();
  const operator = env.LEGAL_OPERATOR?.trim() || 'the PaisaTrack team';
  const email = env.SUPPORT_EMAIL?.trim() || '';
  const contact = email ? `<a href="mailto:${esc(email)}">${esc(email)}</a>` : 'the Help &amp; support option in the app';
  const updated = '19 November 2026';

  r.get('/privacy', (_req, res) => res.type('html').send(page('Privacy policy', `
<p class="muted">Last updated ${updated}</p>
<p>PaisaTrack is a personal finance app run by ${esc(operator)}. This policy explains what we collect, why, who it is shared with, and your rights under India’s Digital Personal Data Protection Act, 2023. By creating an account you consent to this processing; you can withdraw consent at any time by deleting your account.</p>

<h2>What we collect</h2>
<ul>
<li><b>Account:</b> your name and email. If you set a password, only a salted hash of it is stored. If you sign in with Google, we receive your name, email and an account identifier.</li>
<li><b>What you enter:</b> budget categories and lines, transactions, bank, card and cash accounts and their balances, goals, investments, loans, reward points, and notes you give the assistant.</li>
<li><b>Linked services (owner account only):</b> portfolio data from INDmoney and Upstox, when the owner connects them.</li>
<li><b>Rupa chats:</b> the conversation is kept on your device. Each message, with any file you attach, is sent to our server only to answer it; attached files are read for that message and not stored.</li>
<li><b>Crash reports:</b> if enabled, technical details of an app crash (device model, OS version, the error). They do not include your financial data.</li>
</ul>
<p>We do not collect your location, contacts or photos (a photo is read only when you choose to attach one), and we do not track you across other apps or websites.</p>

<h2>Why we use it</h2>
<ul>
<li>To run the app: show your budget, net worth, goals and investments, and keep you signed in.</li>
<li>To answer your questions in Rupa and record what you ask it to.</li>
<li>To keep the service secure and fix problems.</li>
</ul>
<p>We do not sell your data, show ads, or use your data for marketing.</p>

<h2>Who we share it with</h2>
<ul>
<li><b>AI providers (Anthropic, or Google Gemini if chosen):</b> when you use Rupa, your message, attached files and the relevant figures (budget, transactions, balances, goals, portfolio) are sent to answer it. These providers process the data for us under their API terms.</li>
<li><b>Market prices (Yahoo Finance, AMFI):</b> only the name or code of a stock or fund you look up. Nothing about you.</li>
<li><b>Sign-in provider (Google):</b> only to confirm who you are when you choose them.</li>
<li><b>Hosting:</b> our server and database provider stores the data on our behalf.</li>
<li>Authorities, only where Indian law requires it.</li>
</ul>

<h2>How we protect it</h2>
<p>Connections use HTTPS. Passwords and session tokens are stored only as hashes; API keys are encrypted. Each account can read only its own data. No system is perfectly secure; if a breach affects you, we will tell you and the Data Protection Board as the law requires.</p>

<h2>How long we keep it</h2>
<p>Until you delete it or your account. Deleting your account removes your data from our live database immediately; backups that contain it are overwritten within 30 days.</p>

<h2>Your rights</h2>
<ul>
<li><b>Access:</b> Settings → Download my data gives you everything in your account as a file.</li>
<li><b>Correction:</b> edit any entry in the app, or ask us.</li>
<li><b>Erasure:</b> Settings → Delete account removes your account and all its data.</li>
<li><b>Withdraw consent:</b> stop using Rupa, or delete your account.</li>
<li><b>Nominate</b> someone to exercise these rights if you cannot.</li>
<li><b>Grievances:</b> contact us at ${contact}. We reply within 30 days. If you are not satisfied, you can complain to the Data Protection Board of India.</li>
</ul>

<h2>Not investment advice</h2>
<p>PaisaTrack and Rupa show insights from your own numbers. They are not investment, tax or legal advice, and PaisaTrack is not a SEBI-registered investment adviser. Decide with your own judgement or a registered adviser.</p>

<h2>Children</h2>
<p>PaisaTrack is for people aged 18 and over.</p>

<h2>Changes</h2>
<p>If this policy changes in a way that matters, we will tell you in the app before it applies.</p>

<h2>Contact</h2>
<p>${esc(operator)} · ${contact}</p>`)));

  r.get('/support', (_req, res) => res.type('html').send(page('Help & support', `
<p>Questions, problems or a request about your data? Contact ${contact}. We usually reply within two working days.</p>
<h2>Common questions</h2>
<h3>How do I download my data?</h3>
<p>Settings → Download my data. You get one file with your budget, transactions, accounts, goals, investments and settings.</p>
<h3>How do I delete my account?</h3>
<p>Settings → Delete account. Everything in it is deleted and cannot be recovered, so download your data first if you want a copy.</p>
<h3>Why does Rupa ask which account I paid from?</h3>
<p>Every transaction is recorded against a bank, card, cash or wallet account, so balances and net worth stay right.</p>
<h3>Is Rupa giving me financial advice?</h3>
<p>No. Rupa explains your own numbers and compares them with public market figures. It is not investment advice; see the <a href="./privacy">privacy policy</a>.</p>
<h3>I stopped getting the 9 PM reminder</h3>
<p>Check Settings → Nightly Rupa reminder in the app, and iPhone Settings → PaisaTrack → Notifications.</p>`)));

  return r;
}

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · PaisaTrack</title>
<style>
:root{--bg:#f7f8fa;--card:#fff;--ink:#0f172a;--muted:#5b6475;--brand:#047857;--line:#e5e7eb}
@media (prefers-color-scheme:dark){:root{--bg:#0b1220;--card:#111a2e;--ink:#e5e9f2;--muted:#9aa4b8;--brand:#34d399;--line:#24304a}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
main{max-width:720px;margin:0 auto;padding:32px 16px 64px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 8px}h3{font-size:16px;margin:20px 0 4px}
a{color:var(--brand)}.muted{color:var(--muted);margin-top:0}ul{padding-left:20px}li{margin:6px 0}
.brand{font-weight:700;color:var(--brand);margin-bottom:16px;display:block}
</style></head><body><main><span class="brand">PaisaTrack</span><div class="card"><h1>${title}</h1>${body}</div></main></body></html>`;
}
