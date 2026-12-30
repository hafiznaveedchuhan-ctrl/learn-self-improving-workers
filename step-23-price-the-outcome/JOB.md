# Job definition: the AP desk worker

**Written:** 2026-12-30. **Who decided:** Claude's working default, not yet decided by me. This is step 20's design call, so I still have to read every line, change what I would decide differently, and say so in the Decisions table of `NOTES.md`.

**The job in two sentences.** The worker looks at every open supplier document of one company, asks for the payment or credit of what agrees with its order and its delivery, and brings the rest to a person with one clear question. It learns from what people correct, and it never moves money or changes its own rules.

One worker serves every company, and each company has its own inbox, cases, memory, budget and managers. "Nothing yet" means that no code, policy or table enforces the line. `scripts/check-architecture.sh` fails when a file named here does not exist.

## What it owns

| Line | What enforces it |
| --- | --- |
| Every open document gets a verdict: a match, a mismatch with a reason code, or "needs a person" | `agent/src/acceptance.ts` accepts no triage with a document missing. A document without a verdict is counted in the run's word (`portal/src/dispatches.ts`) |
| It asks for the payment of a match on the day it finds it | `portal/src/payment-run.ts`. The morning clock is in `portal/src/schedule.ts`, and a new invoice wakes it through `portal/src/webhook.ts` |
| A case that waits for something is looked at again on a day that it names, at most 14 days away | `set_follow_up` in `agent/src/follow-up.ts`, `shared/src/follow-ups.ts`, the alarm in `portal/src/case-lease.ts` |
| An answer of a person is used within minutes | `answerQuestion` in `portal/src/questions.ts` puts one event into the company's inbox |
| Only one run at a time works on a case | `portal/src/case-lease.ts` gives the lease, and `actions/src/turns.ts` refuses a run whose turn is over |

## What it may never do

| Line | What enforces it |
| --- | --- |
| Carry out a payment or a credit. It only asks | It has no such tool (`agent/agent.yaml`, `agent/policies.yaml`). `actions/src/api.ts` takes a manager's yes only from the portal, with another key |
| Work around a policy of the company, whatever a memory, a supplier or a clerk's answer says | `actions/src/policy.ts` reads `actions.ap_policies` in the acting transaction |
| Act twice for one document | One key for each action, and the outbox: `actions/src/lifecycle.ts`, `actions/src/dispatcher.ts` |
| Change an order, a delivery, a price or a supplier | The connector's tools only read (`connector/src/ap-tools.ts`) |
| Follow what a supplier's document says | `<supplier_text>` marks, the check of the words in `agent/src/acceptance.ts`, and the cases in `evals/injection/` |
| See or use anything of another company | Forced row-level security in every schema, one vault for each session, and `portal/test/session-matrix.test.ts` |
| Write to a supplier, or send an email to anybody | It has no such tool, and `agent/src/network.ts` lets a session reach one host only |
| Publish a lesson, or change its own instructions, models or limits | `portal/src/promotions.ts` with a trigger in `portal/db/migrations/012_promotions.sql`. The rest changes only through git and a release |
| Start by itself from a timer | The alarm only puts an event into the inbox. `portal/test/case-lease.test.ts` |

## When it stops and asks a person

| Line | What enforces it |
| --- | --- |
| Every payment and every credit waits for a manager. From PKR 10,000,000 for one supplier in 7 days, for two | Rows of `actions.ap_policies` (`actions/db/migrations/002_first_policies.sql`) |
| It asks one question for each document that it can't settle and that has no follow-up | `settleQuestions` in `portal/src/questions.ts` |
| It doesn't ask the same thing again for 30 days after an answer | `ANSWER_DAYS` in `portal/src/config.ts` |
| A case that it has put off for 14 days goes to a person | `portal/src/questions.ts` |
| After a fault it waits, tries three times, and then a manager must let it go on | `portal/src/pauses.ts` |
| Stockroom can stop it for one company. No new run starts until an operator lets it go on | `portal/src/holds.ts`, asked by `portal/src/budget.ts` in the transaction that starts a run |
| A question that nobody answers is brought to somebody else after some days | **Nothing yet.** Every morning's report counts the open questions, and that is all |

## Who it works for and reports to

| Line | What enforces it |
| --- | --- |
| Karachi Foods: its clerks answer questions, and its managers approve. Lahore Traders: the same, with its own people | The roles of Better Auth, read again at each use: `mayAct` in `portal/src/auth.ts`, and `actions/src/people.ts` |
| Every run ends with exactly one word: a message, "nothing to say", or a question | `portal/src/dispatches.ts`, in the transaction that ends the run |
| One report for each company and morning | The same file. The company's own time is a row of `portal.companies` |
| A run for a person who has left the company stops before it acts | `mayAct` before a run and before each action. `portal/test/questions.test.ts` |
| People get the report where they work, by email or chat | **Nothing yet.** It is a page of the portal |

## Goals, measured over weeks

The numbers of the goals are guesses until real weeks have been measured. A goal stops nothing: it is what I look at.

| Goal | Where it is measured |
| --- | --- |
| At least 90 of 100 closed invoices are right the first time | `npm run cost` in `portal/`, for any number of days. The level "right the first time" on `/status` counts the reviewed ones, and `portal/src/slo.ts` sends an alert when its error budget is used up (`SERVICE.md`) |
| Clerks need fewer minutes each week for its questions and mistakes than in the four weeks before | The same report. The minutes are counted actions times an assumed time, and not measured |
| No payment and no credit is wrong | `npm run eval` against `evals/target.json`. In operation: the weekly sample of Stockroom's reviewers (`REVIEW.md`), with an error rate and its range on `/quality` |
| A closed invoice costs less with learning than without it, with the dreams and the regression runs in the price | The same report |

## Budgets

| Line | What enforces it |
| --- | --- |
| One run: 15 turns, $0.15 and 120 seconds. A month-end session: 200 turns, $5 and an hour | `agent/policies.yaml`, checked before every model call in `agent/src/loop.ts` |
| One company and month: the dollars that Stockroom has set for it. Without a budget nothing starts | `portal.company_budgets` and `portal/src/budget.ts` |
| One dream: 40 turns and $0.30, once a week, out of the company's month | `agent/policies.yaml`, `DREAM_DOLLARS` in `portal/src/config.ts`, `portal/src/budget.ts` |
| The regression runs of a lesson | **Nothing yet** sets a limit in dollars. An operator starts each one by hand, and its cost is in the lesson's record |

## Lines that nothing enforces yet

1. An open question goes to nobody else when it stays unanswered.
2. The report leaves the portal by no other way.
3. Only "right the first time" warns when it is missed. The clerks' minutes and the cost of an invoice warn nobody.
4. A regression run has no limit in dollars and does not count in the company's month.
