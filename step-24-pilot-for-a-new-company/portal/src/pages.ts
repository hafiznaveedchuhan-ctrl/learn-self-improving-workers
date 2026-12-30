import { SHARED } from "../../shared/src/memory.ts";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import type { Answered, CaseEvent, State, Status, Waiting } from "./actions.ts";
import type { Who } from "./auth.ts";
import { whyNoRun, type Budget } from "./budget.ts";
import type { Candidate } from "../../shared/src/candidate.ts";
import type { Company } from "./companies.ts";
import type { DreamRow } from "./dreams.ts";
import type { HostEvent } from "./host.ts";
import { SESSION_DOLLARS } from "./config.ts";
import type { FileRow, FileStatus } from "./files.ts";
import { html, page, WITH_ORIGINAL, type Html } from "./html.ts";
import type { Hold } from "./holds.ts";
import type { Pause } from "./pauses.ts";
import { shownAs, type LessonRow, type OpenedLesson, type StageRow } from "./promotions.ts";
import { correctable, type Affected, type Incident } from "./watch.ts";
import { ERROR_WORDS, ERRORS, LONGEST_REASON } from "../../shared/src/review.ts";
import { range } from "../../shared/src/range.ts";
import type { Quality, ReviewRow } from "./quality.ts";
import type { Queued, ReviewCase } from "./reviews.ts";
import { errorRate, GOOD_ENOUGH, SAMPLES_THAT_COUNT } from "./sampling.ts";
import type { PaymentLine, PaymentRow } from "./payments.ts";
import type { Dispatch } from "./dispatches.ts";
import type { Question } from "./questions.ts";
import { WAITS_FOR_WORDS } from "../../shared/src/follow-ups.ts";
import { isOpen, type OpenedRun, type Proposal, type Run } from "./runs.ts";

export const when = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const money = (dollars: number) => `$${dollars.toFixed(4)}`;

export const inside = (who: Who, title: string, body: Html, options?: { status?: number; headers?: Record<string, string> }) =>
  page(
    title,
    html`<header><strong>Stockroom</strong>${(who.role === "clerk" || who.role === "manager") && html`<a href="/runs">My runs</a><a href="/messages">Messages</a><a href="/questions">Questions</a><a href="/upload">Invoice files</a><a href="/status">Status</a>`}${who.role === "manager" && html`<a href="/approvals">Approvals</a><a href="/quality">Quality</a><a href="/report">Report</a><a href="/disputes">Disputes</a><a href="/dreams">What the worker noticed</a>`}${(who.role === "manager" || who.role === "owner") && html`<a href="/lessons">Lessons</a>`}${who.role === "reviewer" && html`<a href="/reviews">Reviews</a>`}${who.role === "operator" && html`<a href="/service">Service</a>`}<span></span>${who.name}, ${who.company}<form method="post" action="/sign-out"><button>Sign out</button></form></header><h1>${title}</h1>${body}`,
    options,
  );

export const signInPage = (problem?: string, status = 200) =>
  page(
    "Sign in",
    html`<h1>Sign in to Stockroom</h1>${problem && html`<p class="note" role="alert">${problem}</p>`}
<form method="post" action="/sign-in"><label>Email <input name="email" type="email" required autocomplete="username"></label><label>Password <input name="password" type="password" required autocomplete="current-password"></label><button>Sign in</button></form>`,
    { status },
  );

export const noCompanyPage = () =>
  page(
    "Sign in again",
    html`<h1>Sign in again</h1><p>This account has no company here now. If your access has ended, the work that ran as you has stopped too. Ask your manager if you need it back.</p><form method="post" action="/sign-out"><button>Sign in again</button></form>`,
    { status: 403 },
  );

export const problemPage = (status: number, message: string) => page("Problem", html`<h1>That did not work</h1><p>${message}</p><p><a href="/runs">My runs</a></p>`, { status });

/** A job that stopped early has lost nothing: the host keeps every accepted verdict. */
const canGoOn = (run: Run) => run.job !== null && !isOpen(run) && !run.accepted;

function statusOf(run: Run): string {
  if (canGoOn(run) && !run.sign_in_again) return `not finished (${run.stop_reason ?? "unknown"}): start it again to go on`;
  if (run.status === "waiting") return `waits for a manager: ${run.pending.length} to answer`;
  if (run.status === "ended") return run.accepted ? "finished" : run.sign_in_again ? "stopped: sign in again" : `stopped: ${run.stop_reason ?? "unknown"}`;
  return run.status;
}

const table = (runs: Run[]) =>
  runs.length > 0
    ? html`<table><tr><th>Started</th><th>By</th><th>State</th><th>Cost</th></tr>${runs.map((run) => html`<tr><td><a href="/runs/${run.id}">${when(run.started_at)}</a></td><td>${run.trigger}</td><td>${statusOf(run)}</td><td>${money(run.dollars)}</td></tr>`)}</table>`
    : html`<p class="muted">No runs yet.</p>`;

function morning(who: Who, company: Company): Html {
  const at = `${company.morning.slice(0, 5)}, ${company.time_zone}`;
  if (!company.morning_user) return html`<p>Every morning at ${at} the worker triages with its own sign-in.</p><form method="post" action="/morning/me"><button>Use my sign-in instead</button></form>`;
  const mine = company.morning_user === who.userId;
  return html`<p>Every morning at ${at} the worker triages with ${mine ? "your sign-in" : `the sign-in of ${company.morning_user}`}. When that ends, the run stops.</p>${(mine || who.role === "manager") && html`<form method="post" action="/morning/worker"><button>Use the worker's own sign-in</button></form>`}`;
}

/** A manager always sees the month's cost, and is told when it stops the worker. A clerk is told only that. */
function budgetNote(who: Who, budget: Budget): Html {
  const why = whyNoRun(budget, SESSION_DOLLARS);
  return html`${why && html`<p class="note" role="alert">${why}</p>`}${who.role === "manager" && budget.dollars !== null && html`<p class="muted">Cost of the worker in ${budget.month}: $${budget.used.toFixed(2)} of $${budget.dollars.toFixed(2)}, with what open runs may still need.</p>`}`;
}

/** Everybody at the company sees that the worker is paused, since when, and what happens next. */
function pauseNote(who: Who, { since, why, next_at, tries }: Pause): Html {
  const next = next_at
    ? html`It starts a new payment run by itself after ${when(next_at)}.`
    : html`${tries} more payment runs did not work either, so a manager must decide.${who.role === "manager" && html` <form method="post" action="/pause/try-again"><button>Let the worker try again</button></form>`}`;
  return html`<div class="note" role="alert">The worker is paused for ${who.company} since ${when(since)}. ${why} ${next} New invoices wait, and none is lost.</div>`;
}

const PAYMENT_STATES: Record<PaymentRow["status"], string> = { working: "at work", ended: "finished" };
const paymentState = (run: PaymentRow) => (run.status === "ended" && run.stop_reason !== "finished" ? `stopped: ${(run.stop_reason ?? "unknown").replaceAll("_", " ")}` : PAYMENT_STATES[run.status]);
const paymentTable = (runs: PaymentRow[]) =>
  runs.length > 0
    ? html`<table><tr><th>Started</th><th>By</th><th>State</th></tr>${runs.map((run) => html`<tr><td><a href="/payment-runs/${run.id}">${when(run.started_at)}</a></td><td>${run.trigger}</td><td>${paymentState(run)}</td></tr>`)}</table>`
    : html`<p class="muted">No payment runs yet.</p>`;
const PAYMENT_NOTE = "Code settles the exact matches. Only the rest goes to the agent. No invoice is marked ready to pay without the approval that the policy asks for.";

export const runsPage = (who: Who, { runs, companyRuns, payments, storedUntil, company, monthEnd, budget, pause, hold, errors }: { runs: Run[]; companyRuns: Run[]; payments: PaymentRow[]; storedUntil: Date | undefined; company: Company | undefined; monthEnd: string | undefined; budget: Budget; pause: Pause | undefined; hold: Hold | undefined; errors: number }) =>
  inside(
    who,
    "My runs",
    html`${hold && html`<p class="note" role="alert">Stockroom has stopped the worker for ${who.company} since ${when(hold.since)}. ${hold.because} <a href="/status">Status</a></p>`}${pause && pauseNote(who, pause)}${budgetNote(who, budget)}${errors > 0 && html`<p class="note">Stockroom's review desk found ${errors === 1 ? "an error" : `${errors} errors`} in closed invoices in the last two weeks. <a href="/quality">See what was found</a></p>`}${(runs[0]?.sign_in_again || (payments[0]?.user_id === who.userId && payments[0].stop_reason === "sign_in_ended")) && html`<p class="note">Your last run stopped, because your stored sign-in had ended. <a href="/connect">Sign in again</a></p>`}${
      storedUntil && storedUntil.getTime() > Date.now()
        ? html`<p>The worker may read ${who.company}'s supplier documents as you until ${when(storedUntil)}. <a href="/connect">Sign in again</a></p><form method="post" action="/payment-runs"><button>Start a payment run</button> <span class="muted">${PAYMENT_NOTE}</span></form><form method="post" action="/runs"><button>Start a triage by the agent alone</button></form>${monthEnd && html`<form method="post" action="/month-end"><button>Start or go on with ${monthEnd}</button></form>`}`
        : html`<p>The worker reads supplier documents as you, so it needs your sign-in first.</p><p><a href="/connect">Allow the worker to read as me</a></p>`
    }
<h2>Payment runs of ${who.company}</h2>${paymentTable(payments)}
<h2>My sessions with the agent</h2>${table(runs)}
<h2>The worker's own runs for ${who.company}</h2>${company && morning(who, company)}${table(companyRuns)}`,
  );

function describe(event: HostEvent): string {
  switch (event.type) {
    case "tool.completed":
      return `${event.parent === undefined ? "" : "in an investigation: "}${event.permission} ${event.name} ${event.input}${event.error ? `, error: ${event.error}` : ""}`;
    case "model.failed":
      return `the model's call failed: ${event.error}`;
    case "session.waiting":
      return `waits for a person: ${event.pending.map((p) => p.subject).join(", ")}`;
    case "session.ended":
      return `ended: ${event.stop.reason} (${event.stop.detail})`;
    case "context.cleared":
      return `${event.turns} old turns were cleared to save room: from about ${event.tokens_before.toLocaleString("en-US")} to ${event.tokens_after.toLocaleString("en-US")} tokens`;
    case "session.started":
      return "started";
    case "gap.flagged":
      return `flagged a gap at ${event.document}: ${event.kind === "wrong" ? `${event.page} is wrong. ` : ""}${event.what}`;
    case "follow_up.set":
      return `wants to look at ${event.document} again in ${event.in_days} days, for ${WAITS_FOR_WORDS[event.waits_for]}`;
    case "model.completed":
      return "the model answered";
    case "session.feedback":
      return "the check sent the triage back";
    case "network.refused":
      return "a request to another host was refused";
  }
}

export const caseLink = (document: string) => html`<a href="/cases/${encodeURIComponent(document)}">${document}</a>`;
const triageRow = (d: DocumentResult) =>
  html`<tr><td>${caseLink(d.document)}</td><td>${d.decision}${"code" in d && ` (${d.code})`}</td><td>${d.billed.toLocaleString("en-US")}</td><td>${d.message}${"question" in d && html` <strong>${d.question}</strong>`}</td></tr>`;

export function runPage(who: Who, { run, events, stale }: OpenedRun): Response {
  const body = html`${stale && html`<p class="note">Another part of the system did not answer. This is the last known state.</p>`}
${canGoOn(run) && html`<p class="note">The verdicts so far are kept. Start ${run.job ?? ""} again on <a href="/runs">My runs</a>, and it goes on with the documents that are left.</p>`}
${run.sign_in_again && html`<p class="note">Your stored sign-in could not be used any more, so the run stopped. <a href="/connect">Sign in again</a>, then start a new run.</p>`}
<p><strong>${statusOf(run)}</strong>. Started ${when(run.started_at)}, ${run.turns} turns, ${money(run.dollars)}. Trigger: ${run.trigger}. ${run.memory.length > 0 ? `Memory: ${run.memory.map((m) => `${m.owner === SHARED ? "Stockroom's" : "your company's"} version ${m.version}`).join(", ")}.` : "It has read no memory."}</p>
${run.attempts.length > 0 && html`<p>Checked by code: ${run.attempts.map((a, i) => `${i > 0 ? ", then " : ""}${a.passed ? "passed" : `refused (${a.problems.length} problems)`}`)}.</p>`}
<p class="muted">Session ${run.session_id ?? "not started"}</p>
${run.pending.length > 0 && html`<h2>Questions for a manager</h2><ul>${run.pending.map((p) => html`<li>${p.summary}</li>`)}</ul>`}
${run.result !== null && html`<h2>Triage</h2><table><tr><th>Document</th><th>Decision</th><th>PKR</th><th>For you</th></tr>${run.result.documents.map(triageRow)}</table>`}
${run.answer && html`<h2>Not handed over</h2><pre>${run.answer}</pre>`}
${events.length > 0 && html`<h2>What happened</h2><table>${events.map((e) => html`<tr><td>${e.time.slice(11, 19)}</td><td>${describe(e)}</td></tr>`)}</table>`}`;
  // The page asks again by itself while the worker works. There is no script to do it.
  return inside(who, "Run", body, { headers: isOpen(run) && run.status !== "waiting" ? { refresh: "5" } : {} });
}

const pkr = (amount: number) => amount.toLocaleString("en-US");
const credits = (open: PaymentLine["credits"]) => open.map((c) => html` <strong>ATTENTION: ${c.id}, PKR ${pkr(c.total)}, is open on the same order. The supplier calls it "${c.form}".</strong>`);
const SAID: Record<Status, string> = { waiting: "waits for a manager", rejected: "rejected by a manager", refused: "refused by the policy", done: "ready to pay, on its way to accounting", confirmed: "ready to pay, booked in accounting" };
const stateOf = ({ status, why }: { status: Status; why: string }) => `${SAID[status]}${why && `: ${why}`}`;

/** `states` is undefined when the action layer did not answer. Then the page shows what it said when the run asked. */
export function paymentPage(who: Who, run: PaymentRow, lines: PaymentLine[], states: State[] | undefined): Response {
  const matches = lines.filter((l) => l.result?.decision === "match");
  const exceptions = lines.filter((l) => l.result !== null && l.result.decision !== "match");
  const open = lines.filter((l) => l.result === null);
  const now = (document: string, kind: State["kind"]) => states?.find((s) => s.document === document && s.kind === kind);
  const payment = (l: PaymentLine): string => {
    // A refusal makes no action, so an older action of the same document must not hide it.
    const state = l.asked === "refused" ? undefined : now(l.document, "mark_ready_to_pay");
    const back = now(l.document, "withdraw_payment_mark")?.status;
    if (state && (back === "done" || back === "confirmed")) return "the payment mark was taken back, so it is not ready to pay";
    return state ? stateOf(state) : l.asked ? stateOf({ status: l.asked, why: l.why }) : "not asked for yet";
  };
  const credited = exceptions.flatMap((l) => now(l.document, "apply_supplier_credit") ?? []);
  const total = matches.reduce((sum, l) => sum + (l.result?.billed ?? 0), 0);
  const body = html`<p><strong>${paymentState(run)}</strong>. Started ${when(run.started_at)}. Trigger: ${run.trigger}. ${PAYMENT_NOTE}</p>
${run.why && html`<p class="note">${run.why}${run.stop_reason === "sign_in_ended" && run.user_id === who.userId && html` <a href="/connect">Sign in again</a>`}</p>`}
${!states && html`<p class="note">The action layer did not answer. This is what it said when the run asked.</p>`}
<p>${lines.length} open documents: ${lines.filter((l) => l.settled_by === "code").length} settled by code, ${lines.filter((l) => l.settled_by === "agent").length} decided by the agent, ${open.length} without a verdict.</p>
${matches.length > 0 && html`<h2>Full matches: ${matches.length} documents, PKR ${pkr(total)}</h2>${who.role === "manager" && html`<p>What waits for you is on the <a href="/approvals">Approvals</a> page.</p>`}<table><tr><th>Document</th><th>Supplier</th><th>Order</th><th>PKR</th><th>Settled by</th><th>State</th></tr>${matches.map(
    (l) => html`<tr><td>${caseLink(l.document)}</td><td>${l.supplier ?? ""}${credits(l.credits)}</td><td>${l.result?.order_id ?? ""}</td><td>${pkr(l.result?.billed ?? 0)}</td><td>${l.rule ?? ""}</td><td>${payment(l)}</td></tr>`,
  )}</table>`}
${credited.length > 0 && html`<h2>Credits that the agent asked for</h2><ul>${credited.map((s) => html`<li>${caseLink(s.document)}: ${stateOf(s)}</li>`)}</ul>`}
${exceptions.length > 0 && html`<h2>For you to look at</h2><table><tr><th>Document</th><th>Decision</th><th>PKR</th><th>For you</th></tr>${exceptions.map((l) => triageRow(l.result!))}</table>`}
${open.length > 0 && run.status !== "working" && html`<h2>Without a verdict</h2><p class="note">The agent did not decide these. A person must look at them.</p><ul>${open.map((l) => html`<li>${caseLink(l.document)}: ${l.why}</li>`)}</ul>`}
${run.elsewhere.length > 0 && html`<h2>Left to another run</h2><p>Another run was at work on these, so this one left them alone: ${run.elsewhere.map((d, i) => html`${i > 0 && ", "}${caseLink(d)}`)}.</p>`}
${run.agent_run !== null && (run.user_id === who.userId || run.user_id === "service") && html`<p><a href="/runs/${run.agent_run}">The agent's session for the exceptions</a></p>`}`;
  return inside(who, "Payment run", body, { headers: run.status === "working" ? { refresh: "5" } : {} });
}

/** What the runs had to say. Code wrote every word of it. */
export const messagesPage = (who: Who, { said, silent }: { said: Dispatch[]; silent: number }) =>
  inside(
    who,
    "Messages",
    html`<p class="muted">Every run ends with one message, a question or nothing. Runs of the last 7 days that had nothing to say: ${silent}.</p>${
      said.length > 0
        ? html`<table><tr><th>When</th><th>About</th><th>What</th></tr>${said.map((d) => html`<tr><td>${when(d.at)}</td><td>${d.payment ? html`<a href="/payment-runs/${d.run}">${d.subject}</a>` : d.subject}</td><td>${d.words}${d.kind === "question" && html` <a href="/questions">Answer</a>`}</td></tr>`)}</table>`
        : html`<p class="muted">No messages yet.</p>`
    }`,
  );

export const questionsPage = (who: Who, { open, answered }: { open: Question[]; answered: Question[] }, names: Names) =>
  inside(
    who,
    "Questions",
    html`<p>What you answer is a fact for the worker, and it looks at the document again. An answer is no approval: that stays on the Approvals page.</p>${open.length === 0 && html`<p class="muted">The worker has no question.</p>`}
${open.map((q) => html`<form method="post" action="/questions/${q.id}/answer"><h2>${caseLink(q.document)}</h2><p>${q.asks}</p><p class="muted">Asked ${when(q.asked_at)}</p><label>Your answer <textarea name="answer" maxlength="500" rows="3" required></textarea></label><button>Send the answer</button></form>`)}
${answered.length > 0 && html`<h2>Answered</h2><table><tr><th>Document</th><th>Asked</th><th>Answer</th><th>By</th></tr>${answered.map((q) => html`<tr><td>${caseLink(q.document)}</td><td>${q.asks}</td><td>${q.answer ?? ""}</td><td>${nameOf(names, q.answered_by ?? "")}, ${q.answered_at ? when(q.answered_at) : ""}</td></tr>`)}</table>`}`,
  );

type Names = Pick<Map<string, string>, "get">;
const nameOf = (names: Names, user: string) => (user === "service" ? "the worker" : (names.get(user) ?? user));

/** What the manager needs to decide: only what the action layer read itself in the records. Nothing that a model wrote, and a title in quotes is the supplier's. */
function evidenceOf({ evidence: { triage, credit, invoice, open_credits, corrects } }: Pick<Waiting, "evidence">, review?: ReviewRow): Html {
  return html`${corrects && html`<p>It takes back "${ACTIONS[corrects.action] ?? corrects.action}", which was carried out on ${when(new Date(corrects.done_at))}. ${review ? html`Stockroom's review desk found it wrong${review.error !== null && `: ${ERROR_WORDS[review.error]}`}. The reviewer wrote: "${review.because}"` : "Somebody at your company asked for this after a lesson was taken back."}</p>`}${triage && html`<p>${triage.message}</p><details><summary>${triage.order_lines.length} order lines, ${triage.receipt_lines.length} delivery lines</summary><ul>${triage.order_lines.map((l) => html`<li>${triage.order_id ?? ""}: ${l.quantity} × ${l.sku} at PKR ${pkr(l.unit_price)}</li>`)}${triage.receipt_lines.map((l) => html`<li>${l.receipt_id}: received ${l.quantity_received} × ${l.sku}</li>`)}</ul></details>`}${
    credit && invoice && html`<p>The supplier calls it "${credit.form}". It is PKR ${pkr(credit.total)}, for ${caseLink(invoice.id)} of PKR ${pkr(invoice.total)}.</p>`
  }${credits(open_credits)}`;
}

export function approvalsPage(who: Who, waiting: Waiting[], questions: Proposal[], names: Names, most: number, budget: Budget, reviews: Map<string, ReviewRow>): Response {
  const mine = waiting.filter((a) => !a.approved_by.includes(who.userId));
  const others = waiting.filter((a) => a.approved_by.includes(who.userId));
  const shown = mine.slice(0, most);
  const progress = (a: Waiting) => `${a.approved_by.length} of ${a.needs}${a.approved_by.length > 0 ? `: ${a.approved_by.map((u) => nameOf(names, u)).join(", ")}` : ""}`;
  const table = (actions: Waiting[], tick: boolean) => html`<table><tr>${tick && html`<th>Tick</th>`}<th>Action</th><th>Supplier and order</th><th>PKR</th><th>Evidence</th><th>Asked by</th><th>Approved</th></tr>${actions.map(
    (a) => html`<tr>${tick && html`<td><input type="checkbox" name="tick:${a.id}" aria-label="Tick ${a.document}"></td>`}<td>${ACTIONS[a.kind]!.replace(/^./, (c) => c.toUpperCase())} ${caseLink(a.document)}</td><td>${a.supplier}, ${a.order_id}</td><td>${pkr(a.paisa / 100)}</td><td>${evidenceOf(a, reviews.get(a.run))}</td><td>${nameOf(names, a.requested_by)}, ${when(new Date(a.created_at))}</td><td>${progress(a)}</td></tr>`,
  )}</table>`;
  const body = html`${budgetNote(who, budget)}${waiting.length === 0 && questions.length === 0 && html`<p class="muted">Nothing waits for an answer.</p>`}
${shown.length > 0 && html`<form method="post" action="/approvals"><h2>${mine.length} wait for you</h2>${mine.length > shown.length && html`<p class="note">These are the ${shown.length} oldest. Answer them to see the next ones.</p>`}${table(shown, true)}<input type="hidden" name="shown" value="${shown.map((a) => a.id).join(" ")}"><label>Why, if you reject <input name="because" maxlength="300"></label><button name="say" value="approve">Approve the ticked ones</button> <button name="say" value="reject">Reject the ticked ones</button> <button name="say" value="approve-all">Approve all ${shown.length} shown</button></form>`}
${others.length > 0 && html`<h2>You approved these. Another manager must answer too</h2>${table(others, false)}`}
${questions.map(
  ({ run, startedBy, pending }) => html`<form method="post" action="/runs/${run}/answers"><h2>Questions from a session of ${nameOf(names, startedBy)}</h2>${pending.map(
    ({ subject, summary }) => html`<fieldset><legend>${subject}</legend><p>${summary}</p><label><input type="radio" name="answer:${subject}" value="approve" required> Approve</label><label><input type="radio" name="answer:${subject}" value="reject"> Reject</label></fieldset>`,
  )}<label>Why, if you reject <input name="because" maxlength="300"></label><button>Send the answers</button></form>`,
)}`;
  return inside(who, "Approvals", body);
}

/** Shown when not every answer had its effect. The others were kept. */
export const answeredPage = (who: Who, said: Answered[]) =>
  inside(who, "Not all of it was done", html`<p class="note">Something has changed since the page was made.</p><ul>${said.map((a) => html`<li>${a.status === "gone" ? "One action: somebody else has answered it, or it waits no more" : html`${caseLink(a.document)}: ${stateOf({ status: a.status, why: a.why })}`}</li>`)}</ul><p><a href="/approvals">Approvals</a></p>`, { status: 409 });

const STEPS: Record<string, string> = { received: "first seen", matched: "full match", held: "held for a person", asked: "action asked for", approved: "approved", rejected: "rejected", approval_void: "approval no longer counts", refused: "refused", acted: "carried out", confirmed: "confirmed by accounting", answered: "answered by a person", opened: "opened for a review", reviewed: "reviewed by Stockroom", paused: "worker stopped by Stockroom", resumed: "worker goes on", disputed: "disputed by the company", dispute_decided: "dispute decided by Stockroom" };
const ACTIONS: Record<string, string> = { mark_ready_to_pay: "mark ready to pay", apply_supplier_credit: "apply credit", withdraw_payment_mark: "take back the payment mark", reverse_supplier_credit: "reverse the credit" };
const detailOf = (detail: CaseEvent["detail"], names: Names) =>
  Object.entries(detail)
    // The ids of actions say nothing to a person. The next steps of the case say what was asked for.
    .filter(([name, value]) => value !== "" && value !== null && name !== "corrects" && !(Array.isArray(value) && value.length === 0))
    .map(([name, value]) => `${name.replaceAll("_", " ")}: ${name === "approved_by" && Array.isArray(value) ? value.map((u) => nameOf(names, String(u))).join(", ") : typeof value === "number" ? pkr(value) : name === "also" && Array.isArray(value) ? value.join(", ") : typeof value === "string" ? (ACTIONS[value] ?? value.replace(/^minor_error$/, "minor error")) : JSON.stringify(value)}`)
    .join("; ");
export const casePage = (who: Who, document: string, events: CaseEvent[], names: Names) =>
  inside(
    who,
    `Case ${document}`,
    html`<p>Every step of this document, in the order it happened. Nothing here can be changed or deleted.</p>${historyOf(events, names)}`,
  );
const historyOf = (events: CaseEvent[], names: Names) =>
  html`<table><tr><th>When</th><th>Step</th><th>Who</th><th>What</th><th>Run</th></tr>${events.map(
      (e) => html`<tr><td>${when(new Date(e.at))}</td><td>${STEPS[e.step] ?? e.step}</td><td>${nameOf(names, e.actor)}</td><td>${detailOf(e.detail, names)}</td><td class="muted">${e.run}</td></tr>`,
    )}</table>`;

const FILE_STATES: Record<FileStatus, string> = {
  waiting: "waits for the reader", reading: "is being read", read: "read, on its way to the records", unsure: "WAITS FOR YOU: some fields are not sure",
  recorded: "in the records", second_copy: "a second copy", refused: "could not be used", aside: "put aside",
};
export const filesPage = (who: Who, files: FileRow[]) =>
  inside(
    who,
    "Invoice files",
    html`<form method="post" action="/upload" enctype="multipart/form-data"><label>A PDF, a PNG or a JPEG, up to 5 MB <input name="file" type="file" accept="application/pdf,image/png,image/jpeg" required></label><button>Upload the invoice</button></form>
<p class="muted">The same file twice is one file. When the reader is not sure of a field, a person confirms it before anything reaches the records.</p>${
      files.length > 0
        ? html`<table><tr><th>File</th><th>Came</th><th>State</th><th>Document</th></tr>${files.map((f) => html`<tr><td><a href="/files/${f.id}">${f.name}</a></td><td>${when(f.created_at)}, by ${f.source}</td><td>${FILE_STATES[f.status]}</td><td>${f.document ? caseLink(f.document) : ""}</td></tr>`)}</table>`
        : html`<p class="muted">No files yet.</p>`
    }`,
  );

const HINTS: Partial<Record<FileRow["open"][number]["kind"], string>> = { date: "such as 2026-12-31", money: "such as 132,000.00", count: "a whole number", currency: "PKR or Rs." };
/** The reader's own reading stands beside the empty box, and never in it: a person who only clicks would confirm a mistake. */
function openField({ name, label, kind, why, text, page: at }: FileRow["open"][number], suppliers: string[]): Html {
  const hint = name === "order" ? 'such as PO-1001, or "none" when it names none' : HINTS[kind];
  const input = name === "supplier" && suppliers.length > 0
    ? html`<select name="field:supplier" required><option value="">Choose</option>${suppliers.map((s) => html`<option>${s}</option>`)}</select>`
    : html`<input name="field:${name}" required maxlength="100" autocomplete="off">`;
  return html`<label><strong>${label}</strong>${hint && ` (${hint})`}${input}<span class="muted">${why}. The reader saw ${text === null ? "nothing" : html`"${text}"${at !== null && ` on page ${at}`}`}.</span></label>`;
}

export function filePage(who: Who, file: FileRow, names: Names, suppliers: string[]): Response {
  const { invoice } = file.reading ?? {};
  const original = `/files/${file.id}/original`;
  const aside = (file.status === "unsure" || file.status === "refused") && html`<form method="post" action="/files/${file.id}/aside"><button>Put it aside: I deal with it myself</button></form>`;
  const fields = file.open.length > 0 && file.status === "unsure" && html`<h2>Look at the document and type what stands there</h2><form method="post" action="/files/${file.id}/answers">${file.open.map((o) => openField(o, suppliers))}<button>Confirm these fields</button></form>`;
  // An answer that code couldn't read confirms nothing: its field is still open.
  const confirmed = Object.entries(file.answers).filter(([name]) => !file.open.some((o) => o.name === name));
  return inside(
    who,
    file.name,
    html`<p>${FILE_STATES[file.status]}${file.document ? html`: ${caseLink(file.document)}` : ""}. Came ${when(file.created_at)} by ${file.source}, from ${nameOf(names, file.sent_by)}.</p>${file.why && html`<p class="note">${file.why}</p>`}${fields}${
      confirmed.length > 0 && html`<h2>Confirmed by a person</h2><table>${confirmed.map(([name, a]) => html`<tr><td>${name}</td><td>${a.value}</td><td>${nameOf(names, a.by)}</td></tr>`)}</table>`
    }${invoice?.note ? html`<p class="muted">The supplier wrote: "${invoice.note}"</p>` : ""}${aside}<h2>The original</h2><p><a href="${original}">Open it alone</a></p>${file.type === "application/pdf" ? html`<iframe src="${original}" title="The original document"></iframe>` : html`<img src="${original}" alt="The original document">`}`,
    { headers: WITH_ORIGINAL },
  );
}

const DREAM_STATES: Record<string, string> = { finished: "finished", nothing_to_read: "nothing to read", budget_reached: "not started: the budget is reached", failed: "did not work", lost: "broke off" };
const dreamState = (d: DreamRow) => (d.status === "working" ? "at work" : (DREAM_STATES[d.stop_reason!] ?? `stopped early: ${d.stop_reason!.replaceAll("_", " ")}`));
const DREAM_NOTE = "Once a week the worker reads what its own finished sessions did, and writes down what it noticed. These are proposals. Nothing here has changed what the worker does or remembers.";
export const dreamsPage = (who: Who, dreams: DreamRow[]) =>
  inside(
    who,
    "What the worker noticed",
    html`<p>${DREAM_NOTE}</p>${
      dreams.length > 0
        ? html`<table><tr><th>Started</th><th>Why</th><th>State</th><th>Sessions read</th><th>Proposals</th><th>Cost</th></tr>${dreams.map((d) => html`<tr><td><a href="/dreams/${d.id}">${when(d.started_at)}</a></td><td>${d.trigger}</td><td>${dreamState(d)}</td><td>${d.sessions.length}</td><td>${d.candidates.length}</td><td>${money(d.dollars)}</td></tr>`)}</table>`
        : html`<p class="muted">Nothing yet.</p>`
    }`,
  );

const SCOPE_NAMES: Record<Candidate["scope"], string> = { worker: "the worker itself, changed by Stockroom's developers", company: "your company's memory", stockroom: "the layer that every company reads. Only Stockroom decides that" };
const SOURCE_NAMES: Record<Candidate["evidence"][number]["source"], string> = { tool: "a tool's error", records: "your records", code: "a check by code", person: "a person at your company", worker: "the worker's own words", supplier: "THE SUPPLIER'S WORDS" };
/** What was seen stands apart from what it might mean, and each quote names who wrote it. */
const candidateCard = ({ title, kind, scope, seen, cause, change, evidence, support }: Candidate) => html`<h2>${title}</h2>
${support.outside_text && html`<p class="note"><strong>From outside text.</strong> A supplier's words are in this or behind it, so look twice.</p>`}
<p><strong>${support.enough ? "Enough sessions" : "Not enough yet"}</strong>: ${support.sessions} independent sessions, and a ${kind} proposal needs ${support.needed}.</p>
<p><strong>Seen:</strong> ${seen}</p><p><strong>A guess at the cause:</strong> ${cause}</p>
<p><strong>Proposed for ${SCOPE_NAMES[scope]}:</strong> ${change.action}${change.page === null ? "" : ` ${change.page}`}</p>${change.text && html`<pre>${change.text}</pre>`}
<details><summary>Evidence: ${evidence.length} lines</summary><table><tr><th>Session, line</th><th>Document</th><th>Written by</th><th>Words</th></tr>${evidence.map((e) => html`<tr><td class="muted">${e.session}, ${e.line}</td><td>${e.document ? caseLink(e.document) : ""}</td><td>${SOURCE_NAMES[e.source]}</td><td>${e.quote}</td></tr>`)}</table></details>`;
export const dreamPage = (who: Who, { dream, candidates, spoiled }: { dream: DreamRow; candidates: Candidate[]; spoiled: string[] }) =>
  inside(
    who,
    "What the worker noticed",
    html`<p>${DREAM_NOTE}</p><p><strong>${dreamState(dream)}</strong>. Started ${when(dream.started_at)}, ${dream.trigger}. It read ${dream.sessions.length} sessions from ${when(dream.since)} on, for ${money(dream.dollars)}. ${dream.refused > 0 && `Code sent ${dream.refused} proposals back. `}${dream.memory.length > 0 && `Memory at that time: ${dream.memory.map((m) => `${m.owner === SHARED ? "Stockroom's" : "your company's"} version ${m.version}`).join(", ")}.`}</p>${dream.why && html`<p class="note">${dream.why}</p>`}
${spoiled.length > 0 && html`<p class="note" role="alert">${spoiled.length} proposals are not shown, because their files are not the ones that this dream wrote.</p>`}
${dream.status === "ended" && dream.candidates.length === 0 && html`<p class="muted">No proposal.</p>`}${candidates.map(candidateCard)}`,
    { headers: dream.status === "working" ? { refresh: "5" } : {} },
  );

const LESSON_STATES: Record<LessonRow["status"], string> = {
  checking: "is being checked", testing: "waits for its regression run", waiting: "WAITS FOR A PERSON", approved: "approved, about to be published", published: "published",
  refused: "refused", withdrawn: "taken back", policy: "A RULE FOR YOU TO DECIDE", developers: "goes to Stockroom's developers",
};
const memoryName = (layer: string) => (layer === SHARED ? "the layer that every company reads" : "your company's memory");
const incidentTable = (incidents: Incident[]) =>
  html`<table><tr><th>Opened</th><th>Lesson</th><th>State</th></tr>${incidents.map((i) => html`<tr><td><a href="/incidents/${i.id}">${when(i.opened_at)}</a></td><td>${i.title}</td><td>${i.closed_at ? `closed ${when(i.closed_at)}` : "OPEN"}</td></tr>`)}</table>`;
export const lessonsPage = (who: Who, lessons: LessonRow[], incidents: Incident[]) =>
  inside(
    who,
    "Lessons",
    html`<p>A lesson is a proposal that passed its checks. It reaches the worker only after evidence, your policies, a regression run and, above the low tier, a person's yes.</p>
${incidents.length > 0 && html`<h2>Incidents</h2>${incidentTable(incidents)}`}${
      lessons.length > 0
        ? html`<table><tr><th>Lesson</th><th>For</th><th>Tier</th><th>State</th></tr>${lessons.map((l) => html`<tr><td><a href="/lessons/${l.id}">${l.title}</a></td><td>${memoryName(l.layer)}</td><td>${l.tier ?? ""}</td><td>${LESSON_STATES[l.status]}${l.version !== null && ` in version ${l.version}`}${l.alarm && html` <strong>ALARM</strong>`}</td></tr>`)}</table>`
        : html`<p class="muted">Nothing yet.</p>`
    }`,
  );

/** One line for what a stage found. The whole row stays in Postgres. */
function foundBy({ stage, evidence: e }: StageRow): string {
  const said = [e.why, e.because, stage === "observation" && e.seen, stage === "candidate" && e.cause].find((v) => typeof v === "string" && v !== "");
  if (said) return String(said);
  if (stage === "evidence") return `${String(e.sessions)} independent sessions, and ${String(e.needed)} are needed`;
  if (stage === "validation") return `fits the policies and version ${String(e.base)} of the memory. Tier: ${String(e.tier)}`;
  if (stage === "approval") return `published as version ${String(e.version)}`;
  return "";
}
const TIER_FACTORS: Record<string, string> = { scope: "who reads it", source: "whose words are behind it", impact: "what it can change", reversibility: "how well it can be taken back", evidence: "how often it was seen" };
export function lessonPage(who: Who, { lesson, stages, answers }: OpenedLesson, texts: { before: string | null; after: string | null } | undefined, names: Names, incidents: Incident[]): Response {
  const mine = lesson.layer === who.orgId;
  const shown = html`<input type="hidden" name="shown" value="${shownAs(lesson)}">`;
  const answered = answers.some((a) => a !== "seen");
  const body = html`<p><strong>${LESSON_STATES[lesson.status]}</strong>${lesson.version !== null && ` in version ${lesson.version}`}${lesson.published_at !== null && `, ${when(lesson.published_at)}`}. For ${memoryName(lesson.layer)}. ${lesson.tier !== null && `Tier: ${lesson.tier}.`}</p>
${lesson.alarm && html`<p class="note" role="alert"><strong>Alarm:</strong> ${lesson.alarm}. Nothing was taken back: a bad week can have another cause, so a person decides.</p>`}
${lesson.why && html`<p class="note">${lesson.why}</p>`}
${lesson.outside_text === true && html`<p class="note"><strong>From outside text.</strong> A supplier's words are in this or behind it, so look twice.</p>`}
${lesson.status === "policy" && html`<p>No memory can hold a rule. If you want this one, ask Stockroom to put it into your company's policies.</p>`}
<h2>${lesson.action === "add" ? "Adds to" : lesson.action === "change" ? "Changes" : "Removes"} ${lesson.page ?? "the worker itself"}</h2>${
    texts ? html`<h3>Before</h3>${texts.before === null ? html`<p class="muted">There is no such page.</p>` : html`<pre>${texts.before}</pre>`}<h3>With this lesson</h3>${texts.after === null ? html`<p class="muted">The page is gone.</p>` : html`<pre>${texts.after}</pre>`}` : html`<pre>${lesson.body}</pre>`
  }
${lesson.tier !== null && html`<details><summary>Why it is of the ${lesson.tier} tier</summary><ul>${Object.entries(lesson.factors).map(([name, tier]) => html`<li>${TIER_FACTORS[name] ?? name}: ${tier}</li>`)}</ul></details>`}
${lesson.status === "waiting" && (answered ? html`<p class="note">An answer is kept, and is being carried out.</p>` : mine ? html`<form method="post" action="/lessons/${lesson.id}/answer"><h2>Your answer</h2>${shown}<label>Why, if you reject <input name="because" maxlength="300"></label><button name="say" value="approve">Approve and publish</button> <button name="say" value="reject">Reject</button></form>` : html`<p>Only Stockroom decides this one, because every company would read it.</p>`)}
${lesson.status === "published" && mine && html`${lesson.sampled && (answers.includes("seen") ? html`<p class="muted">A person has read it.</p>` : html`<form method="post" action="/lessons/${lesson.id}/answer"><p>Nobody approved this one, because it is of the low tier. It was picked for a person to read.</p>${shown}<button name="say" value="seen">I have read it, and it is right</button></form>`)}<form method="post" action="/lessons/${lesson.id}/take-back"><h2>Take it back</h2><p>The memory becomes again what it was before this lesson. Payments and credits that were made stay as they are, and the report lists them.</p><label>What went wrong <input name="because" maxlength="300" required></label><button>Take it back</button></form>`}
${incidents.length > 0 && html`<h2>After it was taken back</h2>${incidentTable(incidents)}`}
${stages.length > 0 && html`<h2>What happened</h2><table><tr><th>When</th><th>Round</th><th>Stage</th><th>Result</th><th>By</th><th>Found</th></tr>${stages.map((s) => html`<tr><td>${when(s.at)}</td><td>${s.round}</td><td>${s.stage}</td><td>${s.result}</td><td>${nameOf(names, s.by)}</td><td>${foundBy(s)}</td></tr>`)}</table>`}`;
  return inside(who, lesson.title, body);
}

const ACTED: Record<Status, string> = { waiting: "waits for a manager", rejected: "rejected by a manager", refused: "refused by the policy", done: "carried out", confirmed: "carried out, and booked in accounting" };
export function incidentPage(who: Who, { incident, runs, actions }: Affected, names: Names): Response {
  const open = incident.closed_at === null;
  const can = new Set(open ? correctable(actions).map((a) => a.id) : []);
  const asked = actions.filter((a) => a.corrects === null);
  const body = html`<p><strong>${open ? "OPEN" : `Closed ${when(incident.closed_at!)} by ${nameOf(names, incident.closed_by!)}`}</strong>. "${incident.title}" was taken back on ${when(incident.opened_at)} from ${memoryName(incident.layer)}, versions ${incident.first_version} to ${incident.last_version}.</p>
<p><strong>Cause:</strong> ${incident.cause}</p>${incident.corrected && html`<p><strong>What was corrected:</strong> ${incident.corrected}</p>`}
<p>Taking a lesson back changes only what later runs read. These runs had read it, and what they did is still there.</p>
<h2>${runs.length} runs read it</h2>${runs.length > 0 && html`<table><tr><th>Started</th><th>By</th><th>Checked by code</th></tr>${runs.map((r) => html`<tr><td>${when(r.started_at)}</td><td>${r.trigger}</td><td>${r.accepted ? "passed" : "did not pass"}</td></tr>`)}</table>`}
<h2>${asked.length} actions came from them</h2>${asked.length > 0 && html`<form method="post" action="/incidents/${incident.id}/correct"><table><tr><th>Wrong</th><th>Action</th><th>Supplier</th><th>PKR</th><th>State</th><th>Correction</th></tr>${asked.map((a) => {
    const back = actions.filter((c) => c.corrects === a.id).at(-1);
    return html`<tr><td>${can.has(a.id) && html`<input type="checkbox" name="tick:${a.id}" aria-label="${a.document} is wrong">`}</td><td>${ACTIONS[a.kind]} ${caseLink(a.document)}</td><td>${a.supplier}</td><td>${pkr(a.paisa / 100)}</td><td>${ACTED[a.status]}</td><td>${back ? `${ACTIONS[back.kind]}: ${ACTED[back.status]}` : ""}</td></tr>`;
  })}</table>${can.size > 0 && html`<button>Ask to correct the ticked ones</button> <span class="muted">Each correction then waits on the <a href="/approvals">Approvals</a> page, like any action.</span>`}</form>`}
${open && html`<h2>Close it</h2><p>Write a golden case for what went wrong first, so that no later lesson brings it back.</p><form method="post" action="/incidents/${incident.id}/close"><label>What was corrected <input name="corrected" maxlength="1000" required></label><button>Close the incident</button></form>`}`;
  return inside(who, "Incident", body);
}

export const reviewsPage = (who: Who, { items, waiting }: { items: Queued[]; waiting: number }, companies: Names) =>
  inside(
    who,
    "Reviews",
    html`<p>${waiting} closed invoices wait for a review, disputes first and then the oldest. When you open one, that is written to the company's case record. You can open no other case.</p>${
      items.length > 0 && html`<table><tr><th>Document</th><th>Company</th><th>Closed</th></tr>${items.map((i) => html`<tr><td><a href="/reviews/${i.id}">${i.document}</a></td><td>${companies.get(i.org_id) ?? i.org_id}${i.disputed && html` <strong>disputed</strong>`}</td><td>${when(i.closed_at)}</td></tr>`)}</table>`
    }`,
  );

/** The original beside what the worker made of it. The page does not say why the case was picked, so that nobody looks less closely. Only a dispute is told: its reason has to be answered. */
export function reviewPage(who: Who, { item, file, line, actions, events }: ReviewCase, company: string): Response {
  const original = `/reviews/${item.id}/original`;
  // A reviewer needs to know that a person approved, and not who.
  const names: Names = { get: (user) => (user === who.userId ? "you" : user === "action layer" ? user : "a person") };
  const result = line?.result;
  const can = correctable(actions);
  const [last] = events.filter((e) => e.step === "disputed" || e.step === "dispute_decided").slice(-1);
  const dispute = last?.step === "disputed" && html`<p class="note"><strong>${company} disputes this invoice.</strong> A manager wrote: "${String(last.detail.because ?? "")}" The company reads your answer below. When Stockroom was wrong, choose "Wrong", and it gets the price back.</p>`;
  const left = html`<h2>The original</h2>${
    file ? html`<p>${file.name}, by ${file.source}. <a href="${original}">Open it alone</a></p>${file.type === "application/pdf" ? html`<iframe src="${original}" title="The original document"></iframe>` : html`<img src="${original}" alt="The original document">`}${file.reading?.invoice.note ? html`<p class="muted">The supplier wrote: "${file.reading.invoice.note}"</p>` : ""}` : html`<p class="note">There is no file. This document was in the company's records already, so check it against the lines beside.</p>`
  }`;
  const right = html`<h2>The triage</h2>${
    line && result
      ? html`<p><strong>${result.decision}</strong>, PKR ${pkr(result.billed)}, order ${result.order_id ?? "none"}, from ${line.supplier ?? "an unknown supplier"}. Settled by ${line.settled_by === "code" ? `code (${line.rule ?? ""})` : "the agent"}.${credits(line.credits)}</p><p>To the clerk: "${result.message}"</p><table><tr><th>Ordered</th><th>Delivered</th></tr><tr><td>${result.order_lines.map((l) => html`<p>${l.quantity} × ${l.sku} at PKR ${pkr(l.unit_price)}</p>`)}</td><td>${result.receipt_lines.map((l) => html`<p>${l.receipt_id}: ${l.quantity_received} × ${l.sku}</p>`)}</td></tr></table>`
      : html`<p class="muted">No payment run has a verdict for this document.</p>`
  }<h2>The actions</h2>${actions.map((a) => html`<p><strong>${ACTIONS[a.kind]} ${a.document}</strong>${a.for_invoice !== null && ` for ${a.for_invoice}`}: PKR ${pkr(a.paisa / 100)}, ${a.supplier}. ${ACTED[a.status]}.</p>${evidenceOf(a)}`)}`;
  const form = html`<h2>What did you find?</h2><form method="post" action="/reviews/${item.id}/finding">
<fieldset><legend>Outcome</legend><label><input type="radio" name="outcome" value="correct" required> Correct</label><label><input type="radio" name="outcome" value="minor_error"> Minor error</label><label><input type="radio" name="outcome" value="wrong"> Wrong</label></fieldset>
<label>If it is not correct, what kind of error <select name="error"><option value="">No error</option>${ERRORS.map((e) => html`<option value="${e}">${ERROR_WORDS[e]}</option>`)}</select></label>
${can.length > 0 && html`<fieldset><legend>If it is wrong, what has to be taken back? A manager of ${company} decides it.</legend>${can.map((a) => html`<label><input type="checkbox" name="tick:${a.id}"> ${ACTIONS[a.kind]} ${a.document}</label>`)}</fieldset>`}
${result != null && html`<fieldset><legend>Would a clerk understand the worker's message without asking?</legend><label><input type="radio" name="clear" value="yes" required> Yes</label><label><input type="radio" name="clear" value="no"> No</label></fieldset>`}
<label>Why. Write what you compared <textarea name="because" maxlength="${LONGEST_REASON}" rows="3" required></textarea></label><button>Save the finding</button></form>`;
  return inside(who, `Review ${item.document}, ${company}`, html`${dispute}<div class="sides"><section>${left}</section><section>${right}</section></div><h2>The case</h2>${historyOf(events, names)}${form}`, { headers: WITH_ORIGINAL });
}

const percent = (share: number) => `${(share * 100).toFixed(1)}%`;
export function qualityPage(who: Who, { samples, errors, judge }: Quality, names: Names): Response {
  const rate = errorRate(samples);
  const [least, most] = range(rate);
  return inside(
    who,
    "Quality",
    html`<p>Every week Stockroom's reviewers check a sample of your closed invoices against the original documents. Some are drawn by lot, and only these say something about all of them. Others are picked because an error is more likely there.</p>
${
  rate.of > 0
    ? html`<p><strong>Wrong: ${rate.right} of ${rate.of} drawn by lot, ${percent(rate.right / rate.of)}.</strong> With 95 percent certainty the rate of all closed invoices in this time is between ${percent(least)} and ${percent(most)}.${most - least > 0.2 && " That is a wide range, because few have been reviewed so far."}</p>`
    : html`<p class="muted">Nothing that was drawn by lot has been reviewed yet, so there is no error rate.</p>`
}
<p>${judge.of > 0 ? `A second model also reads the worker's messages to your clerks. It agreed with the reviewer on ${judge.agreed} of ${judge.of}.${judge.stand_in ? " TRIAL ONLY: a stand-in answered, not a model." : ""}` : "No model has read the reviewed messages yet."}</p>
<h2>The last ${SAMPLES_THAT_COUNT} samples</h2>${
  samples.length > 0
    ? html`<table><tr><th>Week</th><th>Closed</th><th>Share by lot</th><th>By lot: reviewed, wrong, minor</th><th>All reviews: done, wrong</th><th>Why this share</th></tr>${samples.map((s) => html`<tr><td>${s.week}</td><td>${s.closed}</td><td>${s.share}%, ${s.random} invoices</td><td>${s.reviewed} of ${s.random}, ${s.wrong}, ${s.minor}</td><td>${s.all_reviewed}, ${s.all_wrong}</td><td>${s.why}</td></tr>`)}</table><p class="muted">After a wrong one the share is doubled. It is halved when the rate is below ${GOOD_ENOUGH * 100} percent with 95 percent certainty.</p>`
    : html`<p class="muted">There is no sample yet.</p>`
}
<h2>What was found</h2>${
  errors.length > 0
    ? html`<table><tr><th>When</th><th>Document</th><th>Finding</th><th>Why</th><th>By</th></tr>${errors.map((e) => html`<tr><td>${when(e.at)}</td><td>${caseLink(e.document)}</td><td>${e.outcome === "wrong" ? "wrong" : "minor error"}: ${e.error ? ERROR_WORDS[e.error] : ""}</td><td>${e.because}</td><td>${nameOf(names, e.reviewer)}</td></tr>`)}</table><p>What has to be taken back waits on <a href="/approvals">Approvals</a>.</p>`
    : html`<p class="muted">No errors.</p>`
}`,
  );
}
