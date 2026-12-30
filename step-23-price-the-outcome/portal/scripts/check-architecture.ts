import { readdirSync, readFileSync } from "node:fs";

// One rule per line: what a file may hold, and the only files that may hold it.
const only: [RegExp, string[], string][] = [
  [/['"]pg['"]|set_config\(|HYPERDRIVE/, ["db.ts"], "only db.ts talks to Postgres"],
  [/OPERATOR_KEY|AGENT_HOST_URL/, ["host.ts"], "only host.ts talks to the agent host"],
  [/CONNECTOR_CLIENT_SECRET|refresh_token/, ["host.ts", "connect.ts"], "a person's sign-in goes from connect.ts to host.ts"],
  [/AUTH_DB|better-auth/, ["auth.ts"], "only auth.ts says who a person is"],
  [/AP_INBOX/, ["queue.ts"], "only queue.ts puts work on the queue"],
  [/exports\.PaymentRun/, ["payment-run.ts"], "only payment-run.ts starts and wakes its Workflow"],
  [/WorkflowEntrypoint/, ["payment-run.ts", "review-sample.ts"], "a fixed process has a file of its own"],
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
  [/\b(?:INTO|UPDATE) review_samples\b|exports\.ReviewSample/, ["review-sample.ts"], "only the weekly sample draws a lot"],
  [/\bINTO review_queue\b/, ["review-sample.ts", "disputes.ts"], "only the weekly sample and a dispute put a case in the review queue"],
  [/\bforReviewer\b|\bINTO reviews\b|\bUPDATE review_queue\b/, ["reviews.ts", "db.ts"], "only reviews.ts opens a queued case and keeps a finding"],
  [/\bforSampler\b/, ["db.ts", "review-sample.ts", "reviews.ts", "judge.ts", "disputes.ts"], "only the review desk reads a company's closed work for a sample"],
  [/\b(?:openCase|tellFinding)\b/, ["actions.ts", "reviews.ts"], "a case is opened for a review in one place only, and the look is written down first"],
  [/\b(?:askDispute|openDisputes)\b/, ["actions.ts", "disputes.ts"], "only disputes.ts takes a dispute to the action layer and to the review desk"],
  [/\bbillingBetween\b/, ["actions.ts", "disputes.ts", "report.ts"], "a bill is read for a signed-in manager's own pages only"],
  [/\b(?:outcomes|billing_accounts)\b/, [], "the portal keeps no bill of its own, it asks the action layer"],
  [/STRIPE_|stripe\.com|stripe\.ts/, [], "the portal never talks to Stripe"],
  [/JUDGE_KEY/, ["judge.ts"], "only the judge's own route takes its marks"],
  [/\b(?:INTO|UPDATE) holds\b|\btellHold\b/, ["holds.ts", "actions.ts"], "only holds.ts stops a company and lets it go on"],
  [/\b(?:INTO|UPDATE) (?:slo_results|alerts)\b/, ["slo.ts"], "only slo.ts writes service levels and alerts"],
  [/\b(?:INTO|UPDATE) service_(?:incidents|updates)\b/, ["service-desk.ts"], "only service-desk.ts writes an incident and what the company reads about it"],
  [/\bforOperator\b/, ["db.ts", "holds.ts", "service-desk.ts"], "only the two files of the service look across companies as an operator"],
  [/\bforService\b/, ["db.ts", "holds.ts", "slo.ts"], "only the slo job measures a company"],
  [/\bbegun: /, ["budget.ts", "files.ts", "runs.ts"], "only a part of a run that has begun goes past a hold"],
  [/WEBHOOK_SIGNING_SECRET/, ["webhook.ts"], "only webhook.ts proves a sender"],
  [/new Html\(|text\/html/, ["html.ts"], "only html.ts makes HTML, and it escapes every value"],
];
for (const file of readdirSync("src").filter((name) => name.endsWith(".ts"))) {
  const source = readFileSync(`src/${file}`, "utf8");
  for (const [pattern, allowed, rule] of only) if (pattern.test(source) && !allowed.includes(file)) throw new Error(`src/${file}: ${rule}.`);
  // A finding reaches a memory only through the case record, the next dream and the protocol.
  if (/^(?:reviews|judge)\.ts$/.test(file) && /\.\/(?:memory|promotions|dreams|storage|watch)\.ts/.test(source)) throw new Error(`src/${file}: the review desk has no way to a memory.`);
  // An operator's file has no way to a company's work.
  if (/^service-(?:desk|pages)\.ts$/.test(file) && /\.\/(?:payments|runs|files|questions|actions|memory|storage|reviews)\.ts/.test(source)) throw new Error(`src/${file}: an operator sees the service, and none of a company's work.`);
  if (/<script|\.\.\/\.\.\/(agent|connector|worker)/.test(source)) throw new Error(`src/${file}: no page has a script, and no part imports another.`);
}
console.log("Architecture checks passed");
