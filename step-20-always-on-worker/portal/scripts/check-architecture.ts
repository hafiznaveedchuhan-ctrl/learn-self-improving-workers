import { readdirSync, readFileSync } from "node:fs";

// One rule per line: what a file may hold, and the only files that may hold it.
const only: [RegExp, string[], string][] = [
  [/['"]pg['"]|set_config\(|HYPERDRIVE/, ["db.ts"], "only db.ts talks to Postgres"],
  [/OPERATOR_KEY|AGENT_HOST_URL/, ["host.ts"], "only host.ts talks to the agent host"],
  [/CONNECTOR_CLIENT_SECRET|refresh_token/, ["host.ts", "connect.ts"], "a person's sign-in goes from connect.ts to host.ts"],
  [/AUTH_DB|better-auth/, ["auth.ts"], "only auth.ts says who a person is"],
  [/AP_INBOX/, ["queue.ts"], "only queue.ts puts work on the queue"],
  [/exports\.PaymentRun|WorkflowEntrypoint/, ["payment-run.ts"], "only payment-run.ts starts and wakes the Workflow"],
  [/payment_(runs|lines)\b/, ["payments.ts"], "only payments.ts writes a payment run"],
  [/\b(?:INTO|UPDATE|DELETE FROM) pauses\b/, ["pauses.ts"], "only pauses.ts pauses a company and ends its pause"],
  [/PORTAL_ACTIONS_KEY|ACTIONS_URL/, ["actions.ts"], "only actions.ts talks to the action layer"],
  [/answerActions\b/, ["actions.ts", "index.ts"], "an answer comes only from a signed-in manager's own form"],
  [/\bforBudget\b/, ["budget.ts", "db.ts"], "only budget.ts reads what a whole company has spent"],
  [/INSERT INTO runs\b|\bstartSession\(/, ["runs.ts", "host.ts"], "only beginRun in runs.ts starts a session, after it has asked for the budget"],
  [/env\.FILES\b|R2Bucket/, ["storage.ts"], "only storage.ts touches the originals, with the company in every key"],
  [/\b(?:INTO|UPDATE|FROM) (?:versions|flags)\b|\bforPublisher\b/, ["memory.ts", "db.ts"], "only memory.ts reads and writes the versions of a memory and the flags"],
  [/\b(?:keepMemoryFile|memoryFileOf|keepScratch)\b/, ["storage.ts", "memory.ts"], "only memory.ts reaches the files of a memory"],
  [/\b(?:publish|rollBack)\(/, ["memory.ts", "promotions.ts", "watch.ts"], "only the protocol publishes a lesson, and only watch.ts takes one back"],
  [/\b(?:INTO|UPDATE|FROM) dreams\b|\bforDreamer\b/, ["dreams.ts", "db.ts", "budget.ts"], "only dreams.ts reads a company's finished work for a dream, and budget.ts sums what dreams cost"],
  [/\b(?:keepCandidate|candidateOf)\b/, ["storage.ts", "dreams.ts"], "only dreams.ts writes and reads candidates, so no run ever gets one"],
  [/\b(?:INTO|UPDATE|FROM) (?:lessons|promotions|lesson_answers|incidents)\b|\bforProtocol\b/, ["promotions.ts", "watch.ts", "db.ts"], "only the protocol's two files take a candidate on its way to a lesson and back"],
  [/\b(?:evidenceAt|policiesNow|behindCandidate)\b/, ["host.ts", "actions.ts", "dreams.ts", "promotions.ts"], "only promotions.ts checks a candidate"],
  [/\bforApprover\b/, ["db.ts", "promotions.ts", "watch.ts"], "a person answers for a memory on the lessons pages only"],
  [/REGRESSION_KEY|\btakeResult\b/, ["regression.ts", "promotions.ts"], "only the regression runner's own route takes its results"],
  [/\bdreamAt\b/, ["host.ts", "dreams.ts"], "only runDream asks for a dream, after it has asked for the budget"],
  [/\bdecisionsOf\b/, ["actions.ts", "dreams.ts"], "only a dream reads what the company's people have decided"],
  [/\b(?:INTO|UPDATE|FROM) files\b/, ["files.ts", "budget.ts"], "only files.ts writes the rows of files, and budget.ts sums their cost"],
  [/recordFile\b/, ["actions.ts", "intake.ts"], "a file becomes a record in the action layer only"],
  [/exports\.CaseLease|extends DurableObject/, ["case-lease.ts"], "only case-lease.ts reaches a case's lease and timer, with the company in every name"],
  [/\b(?:INTO|UPDATE|FROM) (?:questions|follow_ups)\b/, ["questions.ts"], "only questions.ts asks a person and reads what the worker put off"],
  [/\b(?:INTO|UPDATE|FROM) dispatches\b/, ["dispatches.ts"], "only dispatches.ts says how a run ended"],
  [/WEBHOOK_SIGNING_SECRET/, ["webhook.ts"], "only webhook.ts proves a sender"],
  [/new Html\(|text\/html/, ["html.ts"], "only html.ts makes HTML, and it escapes every value"],
];
for (const file of readdirSync("src").filter((name) => name.endsWith(".ts"))) {
  const source = readFileSync(`src/${file}`, "utf8");
  for (const [pattern, allowed, rule] of only) if (pattern.test(source) && !allowed.includes(file)) throw new Error(`src/${file}: ${rule}.`);
  if (/<script|\.\.\/\.\.\/(agent|connector|worker)/.test(source)) throw new Error(`src/${file}: no page has a script, and no part imports another.`);
}
console.log("Architecture checks passed");
