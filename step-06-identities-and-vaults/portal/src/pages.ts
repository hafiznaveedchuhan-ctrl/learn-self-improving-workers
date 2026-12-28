import type { Who } from "./auth.ts";
import type { HostEvent } from "./host.ts";
import { html, page, type Html } from "./html.ts";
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
  page("No company", html`<h1>No company</h1><p>This account does not belong to exactly one company on Stockroom. Ask your manager.</p><form method="post" action="/sign-out"><button>Sign out</button></form>`, { status: 403 });

export const problemPage = (status: number, message: string) => page("Problem", html`<h1>That did not work</h1><p>${message}</p><p><a href="/runs">My runs</a></p>`, { status });

function statusOf(run: Run): string {
  if (run.status === "waiting") return `waits for a manager: ${run.pending.length} to answer`;
  if (run.status === "ended") return run.accepted ? "finished" : run.sign_in_again ? "stopped: sign in again" : `stopped: ${run.stop_reason ?? "unknown"}`;
  return run.status;
}

export const runsPage = (who: Who, runs: Run[], storedUntil: Date | undefined) =>
  inside(
    who,
    "My runs",
    html`${
      storedUntil && storedUntil.getTime() > Date.now()
        ? html`<p>The worker may read ${who.company}'s supplier documents as you until ${when(storedUntil)}. <a href="/connect">Sign in again</a></p><form method="post" action="/runs"><button>Start a triage</button></form>`
        : html`<p>The worker reads supplier documents as you, so it needs your sign-in first.</p><p><a href="/connect">Allow the worker to read as me</a></p>`
    }
${
  runs.length > 0
    ? html`<table><tr><th>Started</th><th>State</th><th>Cost</th></tr>${runs.map((run) => html`<tr><td><a href="/runs/${run.id}">${when(run.started_at)}</a></td><td>${statusOf(run)}</td><td>${money(run.dollars)}</td></tr>`)}</table>`
    : html`<p class="muted">No runs yet.</p>`
}`,
  );

function describe(event: HostEvent): string {
  switch (event.type) {
    case "tool.completed":
      return `${event.permission} ${event.name} ${event.input}${event.error ? `, error: ${event.error}` : ""}`;
    case "model.failed":
      return `the model's call failed: ${event.error}`;
    case "session.waiting":
      return `waits for a person: ${event.pending.map((p) => p.subject).join(", ")}`;
    case "session.ended":
      return `ended: ${event.stop.reason} (${event.stop.detail})`;
    case "session.started":
      return "started";
    case "model.completed":
      return "the model answered";
    case "network.refused":
      return "a request to another host was refused";
  }
}

export function runPage(who: Who, { run, events, stale }: OpenedRun): Response {
  const body = html`${stale && html`<p class="note">The agent host did not answer. This is the last known state.</p>`}
${run.sign_in_again && html`<p class="note">Your stored sign-in could not be used any more, so the run stopped. <a href="/connect">Sign in again</a>, then start a new run.</p>`}
<p><strong>${statusOf(run)}</strong>. Started ${when(run.started_at)}, ${run.turns} turns, ${money(run.dollars)}.</p>
<p class="muted">Session ${run.session_id ?? "not started"}</p>
${run.pending.length > 0 && html`<h2>Proposals</h2><ul>${run.pending.map((p) => html`<li>${p.summary}</li>`)}</ul>`}
${run.answer && html`<h2>${run.accepted ? "Triage" : "Not handed over"}</h2><pre>${run.answer}</pre>`}
${events.length > 0 && html`<h2>What happened</h2><table>${events.map((e) => html`<tr><td>${e.time.slice(11, 19)}</td><td>${describe(e)}</td></tr>`)}</table>`}`;
  // The page asks again by itself while the worker works. There is no script to do it.
  return inside(who, "Run", body, { headers: isOpen(run) && run.status !== "waiting" ? { refresh: "5" } : {} });
}

export const proposalsPage = (who: Who, proposals: Proposal[]) =>
  inside(
    who,
    "Proposals",
    proposals.length === 0
      ? html`<p class="muted">Nothing waits for an answer.</p>`
      : html`${proposals.map(
          ({ run, startedBy, pending }) => html`<form method="post" action="/runs/${run}/answers"><h2>Run of ${startedBy}</h2>${pending.map(
            ({ subject, summary }) => html`<fieldset><legend>${subject}</legend><p>${summary}</p><label><input type="radio" name="answer:${subject}" value="approve" required> Approve</label><label><input type="radio" name="answer:${subject}" value="reject"> Reject</label></fieldset>`,
          )}<label>Why, if you reject <input name="because" maxlength="300"></label><button>Send the answers</button></form>`,
        )}`,
  );
