import type { Who } from "./auth.ts";
import { html, type Html } from "./html.ts";
import { inside, when } from "./pages.ts";
import type { Alert, Incident, OpenedService, Overview, Result, Status, Update } from "./service-desk.ts";
import { budgetLeft, FEWEST_TO_JUDGE, LEVELS, PROMISES, REPORT_WITHIN_MINUTES, standing, WINDOW_DAYS, type Level, type Plan } from "./service-levels.ts";

// The pages about the service: /service and /service-incidents for Stockroom's operators, and /status for a company's own people.

type Names = { get(id: string): string | undefined };
/** The job runs every five minutes. Numbers that are older than this say so. */
const OLD_MINUTES = 15;
const share = ({ met, of }: Pick<Result, "met" | "of">) => `${((met / of) * 100).toFixed(1)}%`;
const SHORT: Record<Level, string> = { triage: "Verdict in time", answer: "Answer used in time", first_time_right: "Right the first time", morning_report: "Morning report in time" };
function promised(level: Level, plan: Plan): string {
  const { triageHours, answerMinutes, targets } = PROMISES[plan];
  const target = `${Math.round(targets[level] * 100)}%`;
  switch (level) {
    case "triage":
      return `${target} of new invoices have a verdict within ${triageHours} business hours`;
    case "answer":
      return `${target} of your clerks' answers are used within ${answerMinutes} minutes`;
    case "first_time_right":
      return `${target} of the closed invoices that Stockroom drew by lot and checked had no error`;
    case "morning_report":
      return `${target} of the morning reports are there within ${REPORT_WITHIN_MINUTES / 60} hours of your morning time`;
  }
}
const isOld = (r: Result) => Date.now() - r.measured_at.getTime() > OLD_MINUTES * 60_000;
const levelsTable = (levels: Result[]) => {
  const rows = LEVELS.flatMap((level) => levels.find((l) => l.level === level) ?? []);
  if (rows.length === 0) return html`<p class="muted">Nothing has been measured yet.</p>`;
  return html`<table><tr><th>What Stockroom promises</th><th>In the last ${WINDOW_DAYS} days</th><th>Now</th></tr>${rows.map(
    (r) => html`<tr><td>${promised(r.level, r.plan)}</td><td>${r.of === 0 ? standing(r) : html`<strong>${standing(r)}</strong>: ${r.met} of ${r.of}, ${share(r)}${r.of < FEWEST_TO_JUDGE && ". Few so far, so one case changes it a lot"}`}</td><td>${r.waiting} not due yet, ${r.late} late${isOld(r) && html`<p class="note">Measured ${when(r.measured_at)}. Newer numbers are missing.</p>`}</td></tr>`,
  )}</table>`;
};
const SEVERITY: Record<Incident["severity"], string> = { 1: "the worker does no work, or did something wrong", 2: "the work is late", 3: "a small problem" };
const saidAt = (updates: Update[], incident: string, by?: (u: Update) => string) => html`<ul>${updates.filter((u) => u.incident === incident).map((u) => html`<li>${when(u.at)}${by && `, ${by(u)}`}: ${u.words}</li>`)}</ul>`;

export function statusPage(who: Who, { hold, levels, incidents, updates }: Status): Response {
  const open = incidents.filter((i) => !i.closed_at);
  const over = incidents.filter((i) => i.closed_at);
  const list = (some: Incident[]): Html[] => some.map((i) => html`<h3>${SEVERITY[i.severity].replace(/^./, (c) => c.toUpperCase())}, since ${when(i.opened_at)}${i.closed_at ? `, over ${when(i.closed_at)}` : ""}</h3>${saidAt(updates, i.id)}`);
  return inside(
    who,
    "Status",
    html`${
      hold
        ? html`<p class="note" role="alert"><strong>Stockroom has stopped the worker for ${who.company}</strong> since ${when(hold.since)}. ${hold.because} New invoices are kept, and none is lost. You can still approve what waits.</p>`
        : open.length > 0
          ? html`<p class="note">There is an open incident. Read below what Stockroom does about it.</p>`
          : html`<p><strong>No open incident.</strong></p>`
    }${list(open)}
<h2>Service levels of ${who.company}</h2>${levelsTable(levels)}
${over.length > 0 && html`<h2>Over in the last 14 days</h2>${list(over)}`}`,
  );
}

const cell = (levels: Result[], level: Level) => {
  const found = levels.find((l) => l.level === level);
  return found && found.of > 0 ? html`${standing(found) === "missed" ? html`<strong>missed</strong>` : "met"}, ${share(found)}${isOld(found) && ", old"}` : "nothing yet";
};
export const servicePage = (who: Who, { companies }: Overview, names: Names) =>
  inside(
    who,
    "Service",
    html`<p>How the worker serves each company. You see no document of a company here. SERVICE.md says what each level promises, and RUNBOOK.md what to do.</p><table><tr><th>Company</th><th>Plan</th><th>State</th>${LEVELS.map((l) => html`<th>${SHORT[l]}</th>`)}</tr>${companies.map(
      (c) => html`<tr><td><a href="/service/${c.service_ref}">${names.get(c.org_id) ?? c.org_id}</a></td><td>${c.plan}</td><td>${c.hold ? html`<strong>on hold</strong>` : "working"}, ${c.alerts} alerts, ${c.incidents} incidents</td>${LEVELS.map((l) => html`<td>${cell(c.levels, l)}</td>`)}</tr>`,
    )}</table>`,
  );

const alertsTable = (alerts: Alert[]) =>
  alerts.length > 0
    ? html`<table><tr><th>Since</th><th>Told</th><th>What</th><th>Where to look</th></tr>${alerts.map((a) => html`<tr><td>${when(a.opened_at)}${a.closed_at ? html`<p class="muted">over ${when(a.closed_at)}</p>` : ""}</td><td>${a.urgency === "page" ? "the person on duty, at once" : "the service desk, the same day"}</td><td>${!a.closed_at && html`<strong>OPEN</strong> `}${a.symptom.replaceAll("_", " ")}: ${a.words}</td><td>${a.link}<p class="muted">${a.runbook}</p></td></tr>`)}</table>`
    : html`<p class="muted">No alerts.</p>`;
export function companyServicePage(who: Who, { company, hold, fault, levels, alerts, incidents }: OpenedService, name: string, people: Names): Response {
  const at = `/service/${company.service_ref}`;
  const left = levels.filter((l) => l.of > 0).map((l) => `${SHORT[l.level].toLowerCase()} ${Math.max(0, budgetLeft(l)).toFixed(1)}`);
  return inside(
    who,
    name,
    html`<h2>The worker</h2>${
      hold
        ? html`<p class="note"><strong>On hold</strong> since ${when(hold.since)}, by ${people.get(hold.begun_by) ?? "somebody who has left"}: ${hold.because}</p><form method="post" action="${at}/resume"><label>Why it may go on. The company reads it in its cases <input name="because" maxlength="300" required></label><button>Let the worker go on</button></form>`
        : html`<p>It works.</p><form method="post" action="${at}/pause"><label>Why it has to stop. The company reads this <input name="because" maxlength="300" required></label><button>Stop the worker for ${name}</button> <span class="muted">No new run starts. A run that has begun goes to its end, and every event is kept.</span></form>`
    }${fault && html`<p class="note">A fault has paused it since ${when(fault.since)}. ${fault.next_at ? `It tries again by itself after ${when(fault.next_at)}.` : "It waits for a manager of the company."}</p>`}
<h2>Alerts</h2>${alertsTable(alerts)}
<h2>Incidents</h2>${incidents.length > 0 ? html`<ul>${incidents.map((i) => html`<li><a href="/service-incidents/${i.id}">${when(i.opened_at)}, severity ${i.severity}</a>, ${i.closed_at ? `over ${when(i.closed_at)}` : html`<strong>open</strong>`}</li>`)}</ul>` : html`<p class="muted">None.</p>`}
<form method="post" action="${at}/incident"><h3>Open an incident</h3><label>Severity <select name="severity">${([1, 2, 3] as const).map((s) => html`<option value="${s}">${s}: ${SEVERITY[s]}</option>`)}</select></label><label>What the company reads <textarea name="words" maxlength="1000" rows="3" required></textarea></label><button>Open it</button></form>
<h2>Service levels, ${company.plan} plan</h2>${levelsTable(levels)}${left.length > 0 && html`<p class="muted">Cases that the error budget still has: ${left.join(", ")}.</p>`}`,
  );
}

export const serviceIncidentPage = (who: Who, { incident, updates }: { incident: Incident; updates: Update[] }, name: string, people: Names) =>
  inside(
    who,
    `Incident at ${name}`,
    html`<p><strong>${incident.closed_at ? `Over since ${when(incident.closed_at)}` : "OPEN"}</strong>. Severity ${incident.severity}: ${SEVERITY[incident.severity]}. Opened ${when(incident.opened_at)}. Everybody at the company reads the words below. INCIDENT.md says who does what.</p>${saidAt(updates, incident.id, (u) => people.get(u.said_by) ?? "somebody who has left")}
${!incident.closed_at && html`<form method="post" action="/service-incidents/${incident.id}/update"><label>What the company reads next <textarea name="words" maxlength="1000" rows="3" required></textarea></label><button name="say" value="update">Send it</button> <button name="say" value="over">Send it, and close the incident</button></form>`}`,
  );
