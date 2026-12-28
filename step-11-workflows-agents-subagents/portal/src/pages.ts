import type { DocumentResult } from "../../shared/src/triage-result.ts";
import type { Who } from "./auth.ts";
import type { Company } from "./companies.ts";
import type { HostEvent } from "./host.ts";
import { html, page, type Html } from "./html.ts";
import type { PaymentLine, PaymentRow } from "./payments.ts";
import { isOpen, type OpenedRun, type Proposal, type Run } from "./runs.ts";

const when = (date: Date) => `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
const money = (dollars: number) => `$${dollars.toFixed(4)}`;

const inside = (who: Who, title: string, body: Html, options?: { status?: number; headers?: Record<string, string> }) =>
  page(
    title,
    html`<header><strong>Stockroom</strong><a href="/runs">My runs</a>${who.role === "manager" && html`<a href="/proposals">Proposals</a>`}<span></span>${who.name}, ${who.company}<form method="post" action="/sign-out"><button>Sign out</button></form></header><h1>${title}</h1>${body}`,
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

const PAYMENT_STATES: Record<PaymentRow["status"], string> = { working: "at work", proposed: "waits for a manager", answered: "answered, now being written", ended: "finished", replaced: "a newer payment run took its place" };
const paymentState = (run: PaymentRow) => (run.status === "ended" && run.stop_reason !== "finished" ? `stopped: ${(run.stop_reason ?? "unknown").replaceAll("_", " ")}` : PAYMENT_STATES[run.status]);
const paymentTable = (runs: PaymentRow[]) =>
  runs.length > 0
    ? html`<table><tr><th>Started</th><th>By</th><th>State</th></tr>${runs.map((run) => html`<tr><td><a href="/payment-runs/${run.id}">${when(run.started_at)}</a></td><td>${run.trigger}</td><td>${paymentState(run)}</td></tr>`)}</table>`
    : html`<p class="muted">No payment runs yet.</p>`;
const PAYMENT_NOTE = "Code settles the exact matches. Only the rest goes to the agent. Nothing is paid.";

export const runsPage = (who: Who, { runs, companyRuns, payments, storedUntil, company, monthEnd }: { runs: Run[]; companyRuns: Run[]; payments: PaymentRow[]; storedUntil: Date | undefined; company: Company | undefined; monthEnd: string | undefined }) =>
  inside(
    who,
    "My runs",
    html`${(runs[0]?.sign_in_again || (payments[0]?.user_id === who.userId && payments[0].stop_reason === "sign_in_ended")) && html`<p class="note">Your last run stopped, because your stored sign-in had ended. <a href="/connect">Sign in again</a></p>`}${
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
    case "model.completed":
      return "the model answered";
    case "session.feedback":
      return "the check sent the triage back";
    case "network.refused":
      return "a request to another host was refused";
  }
}

const triageRow = (d: DocumentResult) =>
  html`<tr><td>${d.document}</td><td>${d.decision}${"code" in d && ` (${d.code})`}</td><td>${d.billed.toLocaleString("en-US")}</td><td>${d.message}${"question" in d && html` <strong>${d.question}</strong>`}</td></tr>`;

export function runPage(who: Who, { run, events, stale }: OpenedRun): Response {
  const body = html`${stale && html`<p class="note">The agent host did not answer. This is the last known state.</p>`}
${canGoOn(run) && html`<p class="note">The verdicts so far are kept. Start ${run.job ?? ""} again on <a href="/runs">My runs</a>, and it goes on with the documents that are left.</p>`}
${run.sign_in_again && html`<p class="note">Your stored sign-in could not be used any more, so the run stopped. <a href="/connect">Sign in again</a>, then start a new run.</p>`}
<p><strong>${statusOf(run)}</strong>. Started ${when(run.started_at)}, ${run.turns} turns, ${money(run.dollars)}. Trigger: ${run.trigger}.</p>
${run.attempts.length > 0 && html`<p>Checked by code: ${run.attempts.map((a, i) => `${i > 0 ? ", then " : ""}${a.passed ? "passed" : `refused (${a.problems.length} problems)`}`)}.</p>`}
<p class="muted">Session ${run.session_id ?? "not started"}</p>
${run.pending.length > 0 && html`<h2>Proposals</h2><ul>${run.pending.map((p) => html`<li>${p.summary}</li>`)}</ul>`}
${run.result !== null && html`<h2>Triage</h2><table><tr><th>Document</th><th>Decision</th><th>PKR</th><th>For you</th></tr>${run.result.documents.map(triageRow)}</table>`}
${run.answer && html`<h2>Not handed over</h2><pre>${run.answer}</pre>`}
${events.length > 0 && html`<h2>What happened</h2><table>${events.map((e) => html`<tr><td>${e.time.slice(11, 19)}</td><td>${describe(e)}</td></tr>`)}</table>`}`;
  // The page asks again by itself while the worker works. There is no script to do it.
  return inside(who, "Run", body, { headers: isOpen(run) && run.status !== "waiting" ? { refresh: "5" } : {} });
}

const pkr = (amount: number) => amount.toLocaleString("en-US");
const credits = (line: PaymentLine) => line.credits.map((c) => html` <strong>ATTENTION: ${c.id} (${c.form}, PKR ${pkr(c.total)}) is open on the same order.</strong>`);
function outcomeOf(line: PaymentLine): string {
  if (line.outcome === "recorded") return "approved";
  if (line.outcome === "changed") return `not approved: the records have changed (${line.why})`;
  if (line.answer === "approved") return "approved, not written yet";
  return line.answer === "taken_out" ? "taken out by the manager" : "proposed";
}

export function paymentPage(who: Who, run: PaymentRow, lines: PaymentLine[]): Response {
  const proposed = lines.filter((l) => l.proposed);
  const exceptions = lines.filter((l) => l.result !== null && l.result.decision !== "match");
  const before = lines.filter((l) => l.result?.decision === "match" && !l.proposed);
  const open = lines.filter((l) => l.result === null);
  const answering = run.status === "proposed" && who.role === "manager";
  const total = proposed.reduce((sum, l) => sum + (l.result?.billed ?? 0), 0);
  const table = html`<table><tr>${answering && html`<th>Take out</th>`}<th>Document</th><th>Supplier</th><th>Order</th><th>PKR</th><th>Settled by</th><th>State</th></tr>${proposed.map(
    (l) => html`<tr>${answering && html`<td><input type="checkbox" name="take-out:${l.document}" aria-label="Take out ${l.document}"></td>`}<td>${l.document}</td><td>${l.supplier ?? ""}${credits(l)}</td><td>${l.result?.order_id ?? ""}</td><td>${pkr(l.result?.billed ?? 0)}</td><td>${l.rule ?? ""}</td><td>${outcomeOf(l)}</td></tr>`,
  )}</table>`;
  const body = html`<p><strong>${paymentState(run)}</strong>. Started ${when(run.started_at)}. Trigger: ${run.trigger}. ${PAYMENT_NOTE}</p>
${run.why && html`<p class="note">${run.why}${run.stop_reason === "sign_in_ended" && run.user_id === who.userId && html` <a href="/connect">Sign in again</a>`}</p>`}
<p>${lines.length} open documents: ${lines.filter((l) => l.settled_by === "code").length} settled by code, ${lines.filter((l) => l.settled_by === "agent").length} decided by the agent, ${open.length} without a verdict.</p>
${proposed.length > 0 && html`<h2>Proposed for payment: ${proposed.length} documents, PKR ${pkr(total)}</h2>${
    answering
      ? html`<form method="post" action="/payment-runs/${run.id}/answers">${table}<label>Why, if you take one out or reject <input name="because" maxlength="300"></label><button name="say" value="approve">Approve the rest</button> <button name="say" value="reject">Reject all</button></form>`
      : table
  }`}
${run.because && html`<p>The manager said: ${run.because}</p>`}
${exceptions.length > 0 && html`<h2>For you to look at</h2><table><tr><th>Document</th><th>Decision</th><th>PKR</th><th>For you</th></tr>${exceptions.map((l) => triageRow(l.result!))}</table>`}
${open.length > 0 && run.status !== "working" && html`<h2>Without a verdict</h2><p class="note">The agent did not decide these. A person must look at them.</p><ul>${open.map((l) => html`<li>${l.document}: ${l.why}</li>`)}</ul>`}
${before.length > 0 && html`<h2>Approved before</h2><ul>${before.map((l) => html`<li>${l.document}: ${l.why}</li>`)}</ul>`}
${run.agent_run !== null && (run.user_id === who.userId || run.user_id === "service") && html`<p><a href="/runs/${run.agent_run}">The agent's session for the exceptions</a></p>`}`;
  return inside(who, "Payment run", body, { headers: run.status === "working" || run.status === "answered" ? { refresh: "5" } : {} });
}

export const proposalsPage = (who: Who, proposals: Proposal[], payments: PaymentRow[]) =>
  inside(
    who,
    "Proposals",
    html`${payments.map((p) => html`<p class="note"><a href="/payment-runs/${p.id}">A payment run waits for your answer</a>. ${p.trigger}, ${when(p.started_at)}.</p>`)}${proposals.length === 0
      ? payments.length === 0 && html`<p class="muted">Nothing waits for an answer.</p>`
      : html`${proposals.map(
          ({ run, startedBy, pending }) => html`<form method="post" action="/runs/${run}/answers"><h2>Run of ${startedBy}</h2>${pending.map(
            ({ subject, summary }) => html`<fieldset><legend>${subject}</legend><p>${summary}</p><label><input type="radio" name="answer:${subject}" value="approve" required> Approve</label><label><input type="radio" name="answer:${subject}" value="reject"> Reject</label></fieldset>`,
          )}<label>Why, if you reject <input name="because" maxlength="300"></label><button>Send the answers</button></form>`,
        )}`}`,
  );
