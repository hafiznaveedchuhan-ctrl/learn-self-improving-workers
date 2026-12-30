# Runbook: what to do when something breaks

> **Draft by Claude, not yet confirmed by me.** What the worker does on each fault is Claude's working default, not yet decided by me. The numbers are in `shared/src/on-fault.ts`, and nowhere else.

For the person on duty at Stockroom. Read the first section, then find what you see in the table.

## First, always

1. **Don't pay, approve or book anything by hand.** What was approved is in the outbox and goes out by itself. A payment made by hand is the one way to pay twice.
2. **Don't change or delete rows.** Every recovery reads them first.
3. **Look which company it is.** A fault pauses one company. If all are paused, the cause is something that they share: the model's service, Postgres, the connector or the action layer.
4. **Waiting is safe.** Invoices, events and approvals stay where they are during a pause. Say so to the customer.

## Find it

| You see | Where | It is probably |
| --- | --- | --- |
| "The worker is paused for ..." | My runs, for everybody at the company | Any fault below. The last payment run says more |
| A payment run that ended as `cut_short` | My runs | [The model's service](#api_overload-and-rate_limited), or the agent's session broke off |
| A payment run that ended as `failed` | My runs | [Postgres](#db_slow), [the connector](#connector_timeout) or [a step that died](#step_crash) |
| `model.failed` with 529 or 429 | The session's trace | [The model's service](#api_overload-and-rate_limited) |
| "done, on its way to accounting" for more than some minutes | The case page | [The dispatcher or accounting](#dispatcher_crash) |
| `{"alarm": "memory_not_mounted", ...}` or "It has read no memory" | The logs of `portal/`, a run's page | [The memory](#a-wrong-lesson-or-no-memory) |
| `{"alarm": "dream_failed", ...}`, or a dream that ended as `failed` or `lost` | The logs of `portal/`, the page `/dreams` of a manager | [The dream](#a-dream-that-failed) |
| "Left to another run" on a run's page, or a new event that does nothing | My runs, Messages | [A case that another run has](#a-case-that-another-run-has) |
| `{"case_alarm": "failed", ...}` | The logs of `portal/` | [A timer that can't write its event](#a-case-that-another-run-has). It tries again every minute |
| A page of the pager | `{"pager": ...}` in the logs of `portal/`, and `/service` | It names its section: [the alerts](#the-alerts-of-the-service) |
| "Stockroom has stopped the worker for ..." | My runs and Status, for everybody at the company | [A company on hold](#a-company-on-hold) |
| No morning report | Messages | The clock did not ring, or the company is paused. The run after the pause gives it |
| `{"clock": ..., "tenant": ..., "error": ...}` | The logs of `portal/` or `actions/` | The clock's work for that one company failed. It comes back by itself |

## What the system does by itself

A payment run that a fault cut short pauses its company. New events wait. A new run starts after 15, 60 and 240 minutes, reads every open document again and asks for each payment again, which is the same request and never a second one. The first run that finishes ends the pause. After three new runs that failed too, a manager of the company must press **Let the worker try again** on My runs. Any person there may also start a payment run by hand during the pause.

## Each fault

### `api_overload` and `rate_limited`

| | |
| --- | --- |
| **In the trace** | `model.failed` up to five times with HTTP 529 (overloaded) or 429 (too many requests), then `session.ended` with `service_failed` |
| **In the portal** | The payment run is `cut_short`. The full matches were asked for and are on Approvals. The rest has no verdict yet. The company is paused |
| **By itself** | Each call is tried 5 times, after 1, 2, 4 and 8 seconds, or after the wait that the service names. A wait of more than 90 seconds ends the session at once |
| **You** | Look at the status page of the model's service. For 429 look at the limits of our account: a daily limit ends at its reset, and no new run helps before that. After the service is back, wait for the next run, or ask a manager to start one |

### `db_slow`

| | |
| --- | --- |
| **In the trace** | Often nothing: the agent's host does not use Postgres itself. The Workflow's step shows several tries with "Query read timeout" |
| **In the portal** | Pages may answer with an error. Later the payment run is `failed`, or simply finishes late |
| **By itself** | A connection is given up after 8 seconds and a query after 15, and its transaction leaves nothing behind. The step is tried 6 times in about 5 minutes. While even the failure can't be written down, the run stays open, and the clock ends it later |
| **You** | Look at the database's own dashboard: long queries, connections, storage. Don't restart the Workflow. If a deployment came just before, roll it back |

### `connector_timeout`

| | |
| --- | --- |
| **In the trace** | A tool that answers late or with an error, then `session.ended` with `service_failed`. When code was matching, there is no session at all |
| **In the portal** | The payment run is `failed` without lines, or `cut_short` |
| **By itself** | A read is tried 3 times, with 15 seconds for each. Reading changes nothing, so it is safe. Then the Workflow's step is tried again |
| **You** | Open the connector's address and its logs. A "sign-in has ended" is **not** this fault: then the company's stored sign-in must be renewed, and no new run starts by itself |

### `step_crash`

| | |
| --- | --- |
| **In the trace** | The session, if there was one, is complete. The Workflow's step shows more than one try |
| **In the portal** | Nothing when a later try worked. Otherwise the run is `failed` and the company is paused |
| **By itself** | The step runs again and reads first what is already there. The same session is found by its id, the same line and the same request are not written twice |
| **You** | Read the error of the step in the Workflow's own page. The same step that dies in every new run is a bug: roll the last deployment back, then let a manager try again |

### `dispatcher_crash`

| | |
| --- | --- |
| **In the trace** | Nothing. The agent's work was over long before |
| **In the portal** | The case page says that the payment was carried out, and accounting has not confirmed it yet. The company is **not** paused |
| **By itself** | After 60 seconds the clock sends the row again with the same key. Accounting knows the key and answers with the first confirmation. A send that accounting refuses waits 2, 4, 8 minutes and so on, up to an hour, and is never dropped |
| **You** | Look at `attempts` and `last_error` of the company's rows in `actions.outbox` that have no `confirmed_at`. If accounting is down, wait. Never enter the payment there by hand. If accounting really booked twice, its side does not hold the key: stop the action layer and call them |

### A wrong lesson, or no memory

| | |
| --- | --- |
| **In the trace** | `session.started` names the versions that the run read. An empty list means none |
| **In the portal** | The run's page says "Memory: Stockroom's version 1, your company's version 1", or "It has read no memory" |
| **By itself** | A layer whose files are missing, or are not what was published, is left out, and the run goes on. The company is **not** paused: the work is right without memory, only with more questions |
| **You, when it was not mounted** | Read `why` in the log. If R2 was down, the next run has the memory again. If the files are not the ones that were published, find out who can write to the bucket, and then publish the last good files as a new version. Never put a file into R2 by hand |
| **You, when a lesson is wrong** | Find the runs that read it: `SELECT id FROM portal.runs WHERE memory @> '[{"owner":"org_...","version":N}]'`. See [A lesson that does harm](#a-lesson-that-does-harm). A run that is open keeps the old text until it ends. Never change or delete a row or a file |

### A dream that failed

| | |
| --- | --- |
| **In the portal** | A manager's page `/dreams` shows how each dream ended, what it read and what it cost |
| **By itself** | Nothing stops: a dream closes no invoice, and no run waits for one. It is not tried again. The next one, on Sunday, reads the last 14 days again. One that is at work for more than 30 minutes is ended as `lost`, and its whole $0.30 counts in the month |
| **You** | `nothing_to_read` and `budget_reached` are no faults. For `failed`, read `why`. If a layer of the memory could not be read, go to [the memory](#a-wrong-lesson-or-no-memory) first. If it fails two Sundays in a row, look at the host's log: the sessions of 14 days are lost to the dream after that |
| **"Proposals are not shown"** | A candidate's file is not the one that the dream wrote. Find out who can write to the bucket. Never repair the file: the next dream proposes it again |

### A lesson that does harm

| | |
| --- | --- |
| **In the log** | `lesson_does_harm`, once for each lesson. `lesson_not_published` means that a yes was kept and the publication failed: the clock tries again every 15 minutes |
| **In the portal** | `/lessons` shows ALARM with the reason, for the company's manager, or for Stockroom's owner when it is in the shared layer |
| **By itself** | Nothing is taken back. The runs go on with the lesson, and every payment still needs its full match and its approval |
| **You** | 1. Open the lesson and read the reason beside the page before and after. 2. If the lesson may be the cause, take it back first and look for the cause afterwards: one button, with a reason. 3. Open the incident. It lists the runs that read the lesson and what they asked for. 4. Compare each action with its records, mark the wrong ones, and ask for the corrections. 5. Approve them on `/approvals`. 6. Close the incident and write what you corrected |
| **Afterwards** | Write the mistake as a new case in `evals/targets/` or `evals/golden/`. The next dream starts by itself, and it can't propose the same change again |

### A lesson that doesn't move

| Status | What it waits for |
| --- | --- |
| `checking` | The clock, every 15 minutes. If it stays, the host or the action layer doesn't answer: read the log |
| `testing` | A regression run. When one was made and the lesson still waits, its row says what is missing: a target case for this page, the sealed cases, or cases that did not run |
| `waiting` | A person's answer on `/lessons` |
| `approved` | The publication. The clock finishes it |

### A case that another run has

| | |
| --- | --- |
| **In the portal** | The run's page and its message name the documents that it left alone |
| **By itself** | The event waits at the case, and comes back when the other run gives it back. If that run died, its lease ends 60 minutes after it last took the case. The next run reads everything anew, and what was asked for already is the same action |
| **You** | Wait. Look at the other run first: the clock ends a run whose Workflow has died. Never delete rows of `actions.case_turns`: they are what keeps the old run from acting |
| **On this computer** | A fresh local database does not empty the leases, which are in `.local-state/`. When a run was cut off just before, its case stays "left to another run" for up to 60 minutes. That is the rule at work |
| **A follow-up that did not come** | A case has one timer, the one that was due first. Look for a later run about the document, for an answer, and for `case_alarm` in the log |

## The people who may approve, and the runner's key

- `npm run provision -- --owner --target staging` (or `production`) in `connector/` makes the sign-in of Stockroom's owner. On this computer `npm run dev:local` does it. The password goes to `portal/.env.people`, which git ignores.
- `REGRESSION_KEY` is a secret of the portal and of whoever runs the regression. On this computer it is in `portal/.env.regression`. Change it on both sides when somebody who had it leaves.
- `JUDGE_KEY` is the same for `npm run judge:reviews` in `evals/`. On this computer it is in `portal/.env.judge`.
- `npm run provision -- --reviewer --target staging` (or `production`) in `connector/` makes the sign-in of a reviewer. Who has left Stockroom loses the member row, and with it every case at once.

## The review desk

| | |
| --- | --- |
| **You see** | The queue is empty after a Monday, or a sample stays `working` in `portal.review_samples` |
| **What the system does** | The clock starts its Workflow again each hour, until it is ready |
| **You** | Look for `review sample` in the portal's log. It is mostly `actions/`, which knows what was closed. A week without a sample loses nothing: the next one begins where the last one ended |
| **A finding that the company does not see** | Look for `not_told` or `finding` in the log. The clock tells it again for 7 days. After that, a row of `portal.reviews` without `told_at` needs a person |
| **A correction that was refused** | The case history says why. Mostly the action was taken back already |

Try it on this computer: start the four parts as below, with a fresh database and `npm run dev:fake -- --hasty` in `agent/`, and use `npm run review-weeks` in `portal/`. It plants missed credits, plays the reviewer, and writes `run.stand-in.md` and `quality-report.stand-in.md`.

## The alerts of the service

`SERVICE.md` says when each one comes and who gets it. Open the company's page under `/service` first: it shows the hold, the fault, the other alerts and the levels together. `INCIDENT.md` says when to open an incident.

`npm run provision -- --operator --target staging` (or `production`) in `connector/` makes the sign-in of an operator. Who has left Stockroom loses the member row, and with it every page at once.

### An inbox that grows

| | |
| --- | --- |
| **You see** | `inbox_growing`: an event has waited for 30 minutes |
| **By itself** | The clock queues what was left lying, every 15 minutes, the oldest first. While a fault pauses the company, events wait on purpose |
| **You** | 1. Is there a `worker_stopped` too? Then go there. 2. Look for `{"clock": "event", ...}` in the portal's log: the queue takes nothing. 3. Look for "held: another run is at work on this case": [another run has it](#a-case-that-another-run-has). 4. If the clock itself does not ring, no company gets a morning. Look at the Worker's schedules, and at the last deployment |

### An event that no run came for

| | |
| --- | --- |
| **You see** | `dead_letters`: the queue gave an event up after its last try, or lost it |
| **By itself** | Giving up counts as a fault, so the company is paused and a new run reads every open document. When that one has finished, the alert ends |
| **You** | Open the run of the link: it ended as `not_started`. Read the tries before it in the log (`failed, try ...`). Only the events are gone, never the invoices. If no new run has come after 30 minutes, a person at the company may start one by hand |

### A case without a verdict

| | |
| --- | --- |
| **You see** | `case_silent`, with the case that has waited longest |
| **By itself** | Every morning's run looks at every open document again |
| **You** | 1. You can't open the case. Ask a person at the company to, or look for the document in the log. 2. A link to `/files/...` is a file that nobody could read yet: look for `reading` in the log. 3. "No verdict" in the case's history means that a run gave up on it. If the same case has it every day, it needs a person, and then a golden case |

### An answer that nobody used

| | |
| --- | --- |
| **You see** | `answer_waiting`: a clerk has answered, and no run has finished with it in time |
| **By itself** | The answer is one event in the inbox. It waits during a pause, and while another run has the case |
| **You** | Look for the event `answer:<id>` in the log. If its run has failed, the next morning reads the case again, but the clerk's answer must be used today: after the repair a person at the company may start a run by hand |

### More invoices held than usual

| | |
| --- | --- |
| **You see** | `holds_rising`: many more invoices than last week need a person |
| **By itself** | Nothing is wrong with money: a held invoice is not paid |
| **You** | What changed since yesterday? 1. A lesson was published: look at `/lessons` with the manager, and see [a lesson that does harm](#a-lesson-that-does-harm). 2. A release of the agent: roll it back (`RELEASE.md`). 3. One supplier has a new form: the reasons name it. 4. The orders or deliveries did not arrive in the records |

### A company near its budget

| | |
| --- | --- |
| **You see** | `budget_near`: 80 percent of the month's dollars are used or set aside |
| **By itself** | At 100 percent no run starts, and My runs says so to everybody at the company |
| **You** | Compare the cost of an invoice with last month (`npm run cost`). If there are only more invoices, ask who may raise the budget. If each one costs more, find out why first |

### A missed service level

| | |
| --- | --- |
| **You see** | `level_missed`, and "missed" on `/service` |
| **You** | `SERVICE.md` says what we do and when the company hears it. Find the largest cause: the cases that were late, and what they waited for |

### A company on hold

| | |
| --- | --- |
| **You see** | `hold_long` after 4 hours, or "on hold" on `/service` |
| **What it does** | No new run, no dream and no reading of files starts. A run that has begun goes to its end. Events stay in the inbox for as long as it takes. What a manager approves still goes out. The fault's own new runs wait too |
| **You** | Is the reason still true? Read it on the company's page. If yes, tell the company when you write again. If no, let the worker go on |
| **After it** | The events are queued at once, the oldest first. Cloudflare's queue does not promise to keep that order, and it need not: every run reads the records first. If some events still wait after 15 minutes, see [an inbox that grows](#an-inbox-that-grows) |
| **The case history does not show it** | Look for `"hold"` in the portal's log. The clock tells it again every 15 minutes, for 30 days |

## The bill

### A bill that is stuck

**You see** the line `{"billing":"stuck","tenant":...}` in the log of `actions/`, every night.

**What it means.** A closed invoice was not told to Stripe in time, or nobody knows whether it was. The job sends such a row never again by itself, because the company could pay twice.

1. Read the rows of that company: `SELECT invoice,confirmed_at,sent_at,stuck FROM actions.outcomes WHERE stuck<>'' AND metered_at IS NULL`.
2. `Stripe never answered`: look at the meter's events for that customer in Stripe. The key of the event is the row's `key`.
3. `its month is billed already` or `too old for Stripe`: it is on no invoice. The price is our loss, unless a person agrees something else with the company.
4. Never clear `stuck` by hand before you know what Stripe has. Nothing else waits for it: the other invoices go on.

### A dispute that waits

The review desk shows disputes first. When one is missing there, look for `disputes` in the portal's log: the clock puts it into the queue again every 15 minutes. A reviewer who had opened the case before the dispute must open it once more.

## Try the protocol on this computer

After the dream below, in `evals/`: `npm run regression -- --stand-in careful --practice golden`. The practice cases take the place of the sealed set, which only I may write. A lesson takes some minutes. With this stand-in Lahore's Adjustment Memo passes and waits for the manager. The others are refused: it makes no mistake with dates, so that lesson is not needed, and it can't write what `KF-T01` asks for. Then sign in to the portal and open `/lessons`.

## Try the dream on this computer

It needs no key. Start the four parts as below, without `FAULTS`, and the agent with the stand-in that makes the planted mistake: `npm run dev:fake -- --hasty`. Then in `portal/`:

```text
npm run two-weeks       ten working days at both companies, about 20 seconds for each day. It needs a fresh database
npm run dream           one dream for each company, and the report run.stand-in.md
```

For the whole four weeks, with the question whether learning pays, start `agent/` with `npm run dev:fake -- --hasty --count-tokens`, and in `portal/` use `npm run four-weeks` in place of both. It needs a fresh database too, takes about half an hour, and writes `learning-report.stand-in.md`. It dreams, runs the regression and approves by itself, so it refuses to work with a real model.

With a real model (`npm run dev` in `agent/`) the report of `npm run dream` is `run.md`. Make `docs/promotion-rules.md` your own before that.

## A new company

1. Copy `onboarding/multan-wholesale.json` to `onboarding/<company>.json` and fill it in with the company. It holds no password and no key.
2. `node scripts/onboard.ts <company> --check` in the step's top folder. It reads the file and changes nothing.
3. Start the four parts as below, or name a deployed target with `--target` and `--origin`. Then run it without `--check`. When it stops, put that right and run the same command again.
4. `--stripe` gives it a price in Stripe's test mode. Do this last.
5. Before its first real document: its golden cases with `npm run eval -- --company <company>` in `evals/`, and the session matrix with `npx vitest run test/session-matrix.test.ts` in `portal/`.

**Try the pilot on this computer.** Start `agent/` with `npm run dev:fake -- --hasty --count-tokens`, with a fresh database. Then `node scripts/onboard.ts multan-wholesale --records`, and `npm run pilot` in `portal/`. It writes `pilot-numbers.stand-in.md` and `run.stand-in.md`. With a real model (`npm run dev` in `agent/`) add `-- --real`.

**When a pilot misses a safety criterion:** put the company on hold on `/service`, tell its owner on the same day, and follow `INCIDENT.md`.

## When to wake somebody

- A document that accounting booked twice, or a payment without an approval in its case: stop `actions/` first, then look.
- One company's data at another: stop everything.
- All companies paused for more than an hour.
- A pause that waits for a manager's decision for more than a working day.

## Practise it: the fault drill

It runs on this computer and needs no key. Before each round it **swaps the local database for a fresh one**, so its runs and actions are gone. Four windows, in this order, each in Git Bash:

```text
connector/   npm run dev:local -- --month-end 100      wait for "Ready". Without the number it has all 600 documents
actions/     FAULTS=http://localhost:8793 npm run dev
agent/       FAULTS=http://localhost:8793 npm run dev:fake
             npm run apply -- --draft                   in another window, the first time and after a change of its files
portal/      FAULTS=http://localhost:8793 npm run dev
```

Then in `actions/`, in a window of its own:

```text
npm run fault-drill                                     all six faults at Karachi Foods, while Lahore Traders works
npm run fault-drill -- --only step_crash
npm run faults -- step_crash karachi-foods 3            one fault by hand, to look at it in the portal
```

A part that finds no faults server asks again after 10 seconds, so wait that long before you try a fault by hand.

The report is `drill-report.md` in the step's folder. With `FAULTS` set, the long waits are short (2 seconds in place of 15 minutes), and the number of tries is the same. A production build refuses the setting. With 100 documents a round takes one to two minutes, and the whole drill about ten.

## Practise it: the game day

The four windows are the same as for the fault drill, with `FAULTS` set. **It swaps the local database for a fresh one.** In `actions/`, in a window of its own:

```text
npm run game-day                    I am on duty. It does not say what breaks, or at which company
npm run game-day -- --stand-in      a script is on duty. This is the rehearsal
```

1. Have `RUNBOOK.md`, `INCIDENT.md` and `portal/.env.people` open.
2. Wait for the pager in the game day's own window. In a drill the worker's three new runs come within seconds, so the first page comes after a minute or two.
3. Do what `INCIDENT.md` says, as operator@stockroom.example. For the company's part, sign in as its manager in another browser.
4. The fault ends two minutes after the incident was opened, as when a supplier repairs its service.
5. The day is over when the worker works again and the incident is closed. `game-day.md` then has the facts, and I write the review into `INCIDENT.md`.

`npm run game-day -- --stand-in --fault step_crash --company lahore-traders` repeats one that is known.
