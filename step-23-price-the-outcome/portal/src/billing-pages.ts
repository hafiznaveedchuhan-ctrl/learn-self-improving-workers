import type { Billing } from "./actions.ts";
import type { Who } from "./auth.ts";
import { DISPUTE_DAYS } from "./config.ts";
import { html } from "./html.ts";
import { caseLink, inside, when } from "./pages.ts";
import { billWords, closedIn, CREDIT_WORDS, DISPUTE_WORDS, dollars, emailDraft, type Report } from "./report.ts";

// What a company's manager sees about the price: /disputes and /report.

/** The newest ones. Any other number can still be typed. */
const MOST_SHOWN = 200;
const disputesTable = (disputes: Billing["disputes"]) =>
  disputes.length > 0
    ? html`<table><tr><th>Invoice</th><th>Since</th><th>Your reason</th><th>What came of it</th></tr>${disputes.map((d) => html`<tr><td>${caseLink(d.invoice)}</td><td>${when(new Date(d.opened_at))}</td><td>${d.because}</td><td><strong>${DISPUTE_WORDS[d.status]}</strong>${d.answer !== null && html`<p>The reviewer wrote: "${d.answer}"</p>`}</td></tr>`)}</table>`
    : html`<p class="muted">None.</p>`;

export function disputesPage(who: Who, billing: Billing): Response {
  const disputed = new Set(billing.disputes.map((d) => d.invoice));
  const open = closedIn(billing).filter((c) => !disputed.has(c.invoice)).toReversed();
  return inside(
    who,
    "Disputes",
    html`<p>You pay for closed invoices. When one was not right, dispute it within ${DISPUTE_DAYS} days. A reviewer at Stockroom compares the original with what the worker did. When Stockroom was wrong, you get the whole price back.</p>
<form method="post" action="/disputes"><h2>Dispute an invoice</h2><label>Its number <input name="invoice" maxlength="40" required autocomplete="off"></label><label>What was wrong <textarea name="because" maxlength="300" rows="3" required></textarea></label><button>Dispute it</button></form>
<h2>Your disputes</h2>${disputesTable(billing.disputes)}
<h2>Closed in the last ${DISPUTE_DAYS} days: ${open.length} not disputed</h2>${open.length > 0 && html`<table><tr><th>Invoice</th><th>Closed</th></tr>${open.slice(0, MOST_SHOWN).map((c) => html`<tr><td>${caseLink(c.invoice)}</td><td>${when(new Date(c.confirmed_at))}</td></tr>`)}</table>${open.length > MOST_SHOWN && html`<p class="muted">These are the ${MOST_SHOWN} newest.</p>`}`}`,
  );
}

export function reportPage(who: Who, report: Report): Response {
  const { week, work } = report;
  const closed = closedIn(work);
  const email = emailDraft(report);
  return inside(
    who,
    `Report, ${week.from} to ${week.to}`,
    html`<p>${week.open ? html`This week is not over yet, so the numbers can still change. <a href="/report/last-week">Last week</a>` : html`<a href="/report">This week so far</a>`}</p>
<p><strong>The bill: ${billWords(report)}</strong></p>
<h2>Closed: ${closed.length}</h2><p class="muted">Your accounting system has confirmed each one. Only these cost something.</p>${closed.length > 0 && html`<table><tr><th>Invoice</th><th>Confirmed</th></tr>${closed.map((c) => html`<tr><td>${caseLink(c.invoice)}</td><td>${when(new Date(c.confirmed_at))}</td></tr>`)}</table>`}
<h2>Held for your people: ${work.held.length}</h2>${work.held.length > 0 && html`<table><tr><th>Document</th><th>Why</th><th>Since</th></tr>${work.held.map((h) => html`<tr><td>${caseLink(h.document)}</td><td>${h.code && `(${h.code}) `}${h.why}</td><td>${when(new Date(h.at))}</td></tr>`)}</table>`}
<h2>Disputed</h2>${disputesTable(work.disputes)}<p><a href="/disputes">Dispute an invoice</a></p>
<h2>Credited: ${dollars(work.credit_cents)}</h2>${work.credits.length > 0 && html`<ul>${work.credits.map((c) => html`<li>${caseLink(c.invoice)}: ${dollars(c.cents)}, ${CREDIT_WORDS[c.why]}</li>`)}</ul>`}
<h2>The email, a draft</h2><p class="note">Nobody has sent this.</p><p><strong>${email.subject}</strong></p><pre>${email.text}</pre>`,
  );
}
