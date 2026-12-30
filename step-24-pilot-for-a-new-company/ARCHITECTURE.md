# Architecture

> **Draft by Claude, not yet confirmed by me.** The bootcamp asks me to own this file. I will check it, correct it and remove this note.

```mermaid
flowchart LR
  clerk[Clerk or manager in a browser] -- "sign-in, start, answers" --> portal[portal/ the product's pages]
  portal -- "who is this, which company, which role" --> d1[(D1: people, companies, members)]
  clock[Clock, every 15 minutes] --> portal
  sender[A company's invoice mailbox] -- "signed webhook, files" --> portal
  portal -- "originals and memory files, the company in every key" --> r2[(R2: the invoice files as they came, published memory, each run's own notes, each dream's candidates)]
  portal -- "with each new session: the newest published memory, as text and hashes" --> host
  portal -- "operator key: one file's bytes, no vault" --> host
  portal -- "once a week: a dream over one company's finished sessions, no vault" --> host
  portal -- "portal key: a reading and a person's answers" --> actions
  portal -- "events and checks, with the envelope" --> inbox[[Queue ap-inbox and its dead-letter queue]]
  inbox --> portal
  portal -- "take, give back, look again in some days" --> lease[(CaseLease, one object per company and document: who works on it, and its one timer)]
  lease -- "when due: one event, and no run" --> inbox
  portal -- "start, wake" --> flow[[Workflow PaymentRun, one instance for each payment run]]
  flow -- "match by code, exceptions session" --> host
  flow -- "lines, verdicts" --> pgp
  portal -- "portal key: ask, a manager's answer, events, read" --> actions[actions/ the action layer: policy, approvals, ledger, outbox]
  host -- "host key: ask only" --> actions
  portal -- "portal key: which run has which case now" --> actions
  actions -- "actions_runtime: writes schema actions, reads the inventory facts, adds an invoice from a file" --> pga[(Postgres, schema actions: actions, approvals, ledger, outbox, case events, policies)]
  actions -- "is this person still a manager" --> d1
  actions -- "dispatcher only, one key per action" --> accounting[The accounting system, a mock for now]
  portal -- "portal_runtime, one actor's rows" --> pgp[(Postgres, schema portal: vault ids, runs, companies, events, files, payment runs, lines, pauses, memory versions, flags, dreams, lessons with their stages, answers and incidents, follow-ups, questions, the word of each run)]
  clerk -- "sign-in and consent, once" --> auth[connector/ sign-in]
  auth --> d1
  auth -- "that person's token" --> portal
  portal -- "operator key: vault, session, answers, feedback, lookups" --> host[agent/ the host: loop, budget, permissions, events]
  host --> vault[(Vault: one sign-in for one owner at one company, encrypted)]
  host -- "prompt and results, model key" --> model[Model API]
  host -- "through the one open door, with the vault's token" --> mcp[connector/ MCP server, four read-only tools]
  mcp -- "forTenant(), company from the token" --> pgi[(Postgres, schema inventory, forced row-level security)]
  host -- "verdicts, progress file" --> job[(Job, one store per company and month)]
  files[agent.yaml, models.yaml, prompts/, environment.yaml, policies.yaml] -- "release: checked, one company, then all. Only committed files" --> host
  shared[shared/ the TriageResult schema, the fields of a file and the rule for asking] -- "the tool's form and the first check" --> host
  shared -- "the same check again" --> portal
  shared --> evals
  files -- "the same prompt and limits" --> evals[evals/ golden cases, scorer, judge, gate]
  evals -- "the same loop, checks and queries, on a fresh Postgres in memory" --> model
  evals -- "runner's key: asks for lessons to test, hands in the numbers" --> portal
  portal -- "every Monday: which closed invoices to review" --> sample[[Workflow ReviewSample, one for each company and week]]
  sample -- "review_samples, review_queue" --> pgp
  reviewer[Stockroom's reviewer in a browser] -- "one queued case at a time, and a finding" --> portal
  portal -- "portal key: opened, reviewed, and the corrections to ask for" --> actions
  evals -- "judge's key: reviewed messages without a company's name, and the marks" --> portal
  owner[Stockroom's owner in a browser] -- "answers for the shared layer, sees no company" --> portal
  bell[Clock, every 5 minutes: the slo job] --> portal
  actions -- "every night: one meter event for each confirmed payment, and each credit" --> stripe[Stripe, test mode only]
  portal -- "portal key: a manager's dispute, and the bill of their own company" --> actions
  portal -- "portal key: when each arrival had its verdict, and a hold for the cases" --> actions
  portal -- "one line for each new problem" --> pager[The pager, a line in the log for now]
  operator[Stockroom's operator in a browser] -- "stops one company, opens incidents, sees no document" --> portal
```

An operator can still start a session from the command line with `agent/scripts/start-session.ts`. It uses the worker's own identity.

## Three identities

| Identity | What it reaches | What it never reaches | Where its credential is |
| --- | --- | --- | --- |
| The product (the portal) | The agent host's API, its own `portal` schema, the list of members, its OAuth client | Supplier documents; a person's data without their consent | `OPERATOR_KEY` and the client's secret, as Worker secrets |
| The worker (one service identity per company) | The four read-only AP tools, for one company | Another company, any other tool, any write. It can ask the action layer for two actions, and answer none | A vault with the owner `service`: 30 days from `npm run enroll`, one day from the command line |
| A person | The same four tools, as themselves, at their own company | Another company; any other tool through this connection | A vault for that person and company, for 7 days |

The operator key is strong: whoever holds it can start a session with any vault whose id they know. That is why only `portal/src/host.ts` uses it, and why no page shows a vault's id.

## Where a run's company comes from

The portal reads the person from its session cookie, and their company and role from the `member` table, again on every request. It looks up that person's vault and starts the session with exactly that one. A request that names a company, a person or a vault is refused. The host checks that the vault is the company's, and that the company in the vault's token is the same. The connector reads the company from the token and checks the membership again on every call.

An account that belongs to no company, or to more than one, can't use the portal yet.

## Work that starts with nobody there

1. The clock finds the companies whose morning has come in their own time zone. A webhook's signature proves its sender, the sender gives the company, and the host reads the document from the company's own records. The body is never believed.
2. The event is remembered in Postgres first and queued second. The clock queues again what never reached the queue.
3. The consumer treats a message as a claim: the event must exist for the same company and actor, and the member table must still allow that actor. Then it starts one payment run. The Workflow's id comes from the row's id, so a second delivery starts nothing.
4. The outer loop (`advance` in `portal/src/runs.ts`) looks at the run every 10 seconds. When `agent/src/acceptance.ts` has refused the triage, it sends the problems back to the same session. The session's budget goes on and is never refilled.

Defaults, not yet decided by me (`portal/src/config.ts`): two events are the same when the sender's event id is the same, or when the same document has the same content; both are remembered for 30 days in `portal.inbox_events`. A corrected total is new content, so it starts a new run. A total that goes back to its first value within 30 days does not. At most 2 feedback rounds.

A morning triage uses the worker's own identity, or the sign-in of one person who chose that. When that person loses access, their next run stops before a session starts, the runs table says `access_ended`, and later mornings use the worker's identity.

## An invoice file

A file comes from the page `/upload`, or from the company's mailbox at `POST /webhooks/email` (a mock: no real mail service calls it). It becomes a record in these steps.

| Step | Where | What makes it safe |
| --- | --- | --- |
| 1. Take it | `takeIn` in `portal/src/intake.ts` | The first bytes say what it is: PDF, PNG or JPEG, up to 5 MB. The original goes to R2 at `org:<orgId>:files/<sha256>`, and a row to `portal.files`. The same bytes at one company are one file, whatever the name is, and start nothing twice |
| 2. Read it | A Workflow step for each file, then `POST /v1/readings` on the host | The run claims the file and sets $0.03 aside from the company's budget. The host gets the bytes and no vault. The reading is saved before anybody uses it, so no retry pays again. After 3 failed tries a person has to look |
| 3. Judge it | `judge` in `shared/src/extracted.ts`, called by `actions/` | Code decides which fields a person must confirm. It corrects nothing and fills nothing in |
| 4. Ask | `/files/:id`, the open fields beside the original | The clerk types what stands on the paper. The reader's own reading stands beside the box and never in it |
| 5. Write it | `POST /v1/documents` in `actions/`, the portal's key only | The only writer of an invoice from a file. It judges again in the transaction that writes. A document number that is there already is a second copy, with a warning when the amounts differ |
| 6. Go on | A new payment run | The record is matched like every other one |

A file that fails never stops the run for the invoices that are in the records.

**The reader** (`agent/src/reader.ts`) is one more part in `models.yaml`. It gets each page's text, or a picture when the page is a scan, and has one tool, which hands the fields over. Each field has the characters as printed, the page and a confidence. Code then looks for the characters in the page's own text. Claude's own PDF support is not used, because the model on Groq takes pictures and no PDF.

**When the clerk is asked.** Defaults, not yet decided by me (`SURE_ENOUGH` in `shared/src/extracted.ts`):

| A field is asked when | |
| --- | --- |
| The reader is not sure enough | Below 0.95 for money, a quantity or a number. Below 0.9 for a date or the currency. Below 0.8 for a name |
| It was not found, or its characters are not on the page | Always |
| It can be read in two ways | Such as 02/11/2026, or 1.800 |
| The lines do not add up to the total | The total always, also when a tax is the honest reason. On a scan also the lines |
| It is on a scan and differs from the purchase order | The order can only make a field unsure. The page never shows what the order says |
| The supplier is not in the company's records | Always |

Two files are the same when their bytes are. Two documents are the same when their number is, at one company, without a look at large and small letters.

**What the evals measure.** `evals/files/` has 20 sample files, made by `npm run make-files`. Their answers are drafts until I confirm them. `npm run eval -- --only files` reports how many fields were copied right, how often the clerk was asked, the cost for each file, and wrong fields that nobody was asked about, with a target of 0. It shows the same readings with other thresholds too, which costs nothing.

## What the worker remembers

> Claude's working default, not yet decided by me: this is the design call of step 17.

Memory helps the worker to read documents. It decides nothing. If it were wiped tonight, tomorrow's work would still be correct, only with more questions. The evals run the whole golden set without any memory to show it (`evals/test/memory.test.ts`).

**Where each kind of knowledge lives:**

| Knowledge | Where | Why there |
| --- | --- | --- |
| How one supplier's documents behave at one company | That company's memory | It is needed again, and no record holds it |
| How a tool or a common form of document behaves | Stockroom's shared layer | It helps every company and names none |
| Who must approve what, and from which amount | `actions.ap_policies` | It is a rule. The action layer checks it, whatever a model remembers |
| What was decided about one document, and why | The case record | It happened once |
| Prices, orders, deliveries, terms | The business records | They can be looked up, and they change |

**When sources differ, the first of these is right:** the match rule and the company's policy, the business records, what a person has confirmed, and then memory. `agent/src/memory.ts` puts this order above the notes in every system prompt. It is not part of the memory, so no lesson can change it.

**The four layers:**

| Layer | Where | Who reads it |
| --- | --- | --- |
| `instructions.md` (under 40 lines) and `index.md` | R2, `org:<orgId>:memory/published/v<N>/` | Every run of that company, in its system prompt |
| Pages, `notes/<name>.md` | The same version | A run that asks for one with `read_memory` |
| A run's own notes | The session's Durable Object, and at its end R2, `org:<orgId>:memory/scratch/<run>/notes.md` | No run |
| Transcripts | The session's events on the host | A person, and the dream |

Stockroom's shared layer is the same thing under the owner `stockroom`, which can never be a company's id. Every company reads it.

**From a version to a run:**

1. `memoryFor` in `portal/src/memory.ts` takes the newest version of both layers. Where there is none, it publishes version 1, which holds no lesson (`shared/src/first-memory.ts`).
2. It reads the files and compares their hash with the row in `portal.versions`. A layer whose files are missing or changed is left out. The run goes on, and the log says `memory_not_mounted`.
3. The host gets the text with the session, checks the hash, the form and the owner again, and keeps it until the session ends. A version that is published meanwhile reaches only the next run.
4. The session's first event names the versions, and `portal.runs.memory` keeps them. The text is in no event.

**A version never changes.** Postgres gives the portal's role `SELECT` and `INSERT` on `portal.versions` and nothing else, only the scope `publish` may insert, and a new version must be the highest plus one. Two people who publish from the same version can't both win. To take a lesson back, the older files are published again under a new number.

**A run's notes** are saved with the hash of the text that they replace. When it differs, the tool shows what is there now, and nothing is lost.

**A flag** (`flag_gap`) says that knowledge was missing, or that a page is wrong. It names the document and gives evidence that code compares with the records. At most 10 in a session. It goes to `portal.flags` with the run's row and changes nothing else: the verdict, the question to the clerk and the memory stay as they are.

## The dream: a second loop

> Claude's working default, not yet decided by me: the design call of step 18 is `docs/promotion-rules.md`, and I must make it my own before the first real dream.

One run can't see that the same thing happened to four others. Once a week a dream reads one company's finished sessions and writes proposals. It publishes nothing. [The protocol](#from-a-proposal-to-a-lesson) decides about them.

1. **Asked for.** Each Sunday from 03:00 by the company's own clock (`dream:<date>`), and after a rollback (`dream:after-version-<n>`). It goes through the same inbox as every other work, and the same event never starts two. A pause does not hold it. A dream that failed is not tried again: the next one reads the same 14 days.
2. **Paid for.** $0.30 is set aside from the company's month before anything starts (`runDream` in `portal/src/dreams.ts`). A lost answer costs all of it.
3. **Selected.** At most 100 sessions of this company from the last 14 days, their flags, both layers of the published memory, and what people answered (`POST /v1/decisions`, without a person's id). Postgres shows the scope `dream` only finished runs with the purpose `work`, so an eval's run or another company's can't be chosen, whatever the query says.
4. **Read.** The host looks at each session itself and refuses the whole request when one is another company's or an eval's. `agent/src/transcript.ts` turns a session into numbered lines, and code says who wrote each: a tool, the records, our code, a person, the worker or the supplier. Who repeats a supplier's note is the supplier.
5. **Dreamt.** The loop of step 1 again, with four tools: read sessions, read a published page, propose a candidate, finish. It has no connector, no action and no store. Its limits are 40 turns, $0.30, 600 seconds and 10 candidates.
6. **Checked by code, for each candidate.** Every quote must stand in a line that was read. The independent sessions are counted by `shared/src/promotion-rules.ts`, never by the model. A one-off, a hidden character, a link, an account number, a wrong scope, and a shared lesson that names a company, supplier or document are sent back.
7. **Stored.** One file each at `org:<orgId>:memory/candidates/<dream>/`, with its hash in `portal.dreams`. `memoryFor` never looks there, so no run reads one. Managers see them at `/dreams`.

**A candidate** keeps four things apart: what was seen, the guess at the cause, the proposed change with its scope, and the evidence. `outside_text` is set when a supplier's words are cited, repeated, or stand on a cited document.

**What counts as independent:** sessions of one work count once, and so do sessions about one document. An exception that stays open is read again every morning, and ten mornings with one invoice are still one invoice.

`portal/scripts/two-weeks.ts` makes two weeks of work with planted patterns on this computer, and `portal/scripts/dream.ts` asks for a dream and writes the report. Both use fixed local addresses. A stand-in's report is never named `run.md`.

**Not known yet:** what a real model finds, and whether Cloudflare lets one Worker wait up to 660 seconds for another. That must be tried on the first deployed dream.

## From a proposal to a lesson

> Claude's working default, not yet decided by me: the tier table is the design call of step 19.

A proposal goes through seven stages, always in this order. Each stage writes one row to `portal.promotions` with its result, its evidence and who decided. A row is never changed. Postgres refuses a lesson that jumps over a stage.

| Stage | Who decides | What it looks at |
| --- | --- | --- |
| 1. Observation | Code | The dream saw something in named sessions |
| 2. Candidate | Code | The proposal's file is the one that the dream wrote. The same change was not refused or taken back before |
| 3. Evidence | Code | The host reads the sessions again. `shared/src/promotion-rules.ts` counts, never the dream |
| 4. Validation | Code | It contradicts no policy, gives no permission, does not rest on outside text alone, and names nobody in the shared layer |
| 5. Regression | Code, `shared/src/regression.ts` | Golden, target and sealed cases, each without and with the lesson |
| 6. Approval | By tier: nobody, the company's manager, or Stockroom's owner | The page before and after, and all rows above |
| 7. Monitoring | Code raises the alarm, a person takes it back | The week with the lesson against the week before |

`portal/src/promotions.ts` holds stages 1 to 6, and `portal/src/watch.ts` the last one. A proposal about a prompt or a tool goes to the developers and ends here: it needs a release, not a memory.

**The tier.** Five factors each give a tier, and the most restrictive one wins (`portal/src/tiers.ts`):

| Factor | Low | Medium | High |
| --- | --- | --- | --- |
| Scope | One company | The shared layer | |
| Source | Records, tools, people | | Text from outside had a part |
| Impact | How a tool or a delivery behaves | What a document means, or a correction | Any word about money, prices or approvals |
| Reversibility | A new page | A changed or removed page | |
| Evidence | 4 independent sessions or more | Fewer | |

A low lesson is published by code. The first one, and then about one in five, is picked for a person to read afterwards. Medium and high need a yes from a signed-in person: the manager of that company, or Stockroom's owner for the shared layer. Postgres refuses the publication without it.

**A yes counts for what was shown.** The answer holds the round and the hash of the tested files. When the policies or the memory change while a lesson waits, it goes back to its checks as a new round, and the old yes no longer counts.

**The regression run** happens outside the portal: `npm run regression` in `evals/` asks `/regression/orders` for the lessons to test, and hands in counts, never a verdict. The portal decides what they mean. Each case has a fresh Postgres in memory with invented records and mocked outside services, so a test can't touch a company's data. High-risk cases run 3 times. A lesson is refused when any case got worse, when its target case is no better, or when the sealed score falls. When a sealed or a target case is missing, nothing is decided and the lesson waits. A stand-in's result counts only on this computer.

**Publishing** makes the next version of the memory, with the lesson's id in its row. If the portal dies between the version and the lesson's row, the clock finds that version and finishes. It never makes a second one.

**The alarm** comes from three signs: a run said that the records contradict the page, code accepted at least 10 points fewer runs, or managers rejected at least 10 points more actions. The last two need 5 cases on each side. A new policy about the same supplier raises it too. Code never takes a lesson back, because a bad week can have another cause.

**Taking back** is one button for the person who may approve. The files of the version before come back under a new number. Lessons that were published on top go back to their checks. Each company that read the lesson gets an incident with its own runs and their actions. Its manager marks the wrong ones, and each correction is a new action (`withdraw_payment_mark` or `reverse_supplier_credit`) that waits for an approval like every other one. Then the next dream starts, and it can't bring the same change back.

**Not known yet:** how a real model does with a lesson, because no lesson has had a regression run with one. The sealed set is empty until I write it, and until then no lesson can pass on a deployed portal.

## The payment run

The fixed part of the job is a Cloudflare Workflow (`portal/src/payment-run.ts`). The agent gets only what code can't settle. The run ends when it has asked the action layer, and it never waits for a manager.

| Step | Who decides | What makes it safe to repeat |
| --- | --- | --- |
| 0. Read the files that wait, at most 20 | See [An invoice file](#an-invoice-file) | A file has one claim and one reading |
| 1. List every open document and settle the exact matches | A rule in code (`agent/src/settle.ts`) | One line for each document, written once |
| 2. Give the rest to one agent session, at most 40 documents | The agent (`agent/prompts/exceptions.md`) | The session's id is stored with the run, and the host refuses it twice |
| 3. Wait for the session: an event, and an own look every 5 minutes, 6 times | The Workflow | It only reads |
| 4. Write the agent's verdicts | A match counts only when code confirms it | A line that has a verdict keeps it |
| 5. Ask the action layer for each match, and end the run | The action layer, by the records and the company's policy | The same document with the same content is the same action |

- **Access is asked for again before each step that acts.** A person who has left ends the run as `access_ended`, a dead sign-in as `sign_in_ended`.
- **When the agent fails,** the matches of the code are still asked for, and the rest is shown as "without a verdict".
- **Every step is in the case record** before the portal keeps its own result, so a step that fails sends it again. The same event is written once.
- **Postgres refuses it too** when a line that is not a confirmed match is marked as asked for (`006_action_layer.sql`).

## Always reachable, not always awake

> Claude's working default, not yet decided by me. The job itself is in `JOB.md`, which is the design call of step 20.

Nothing runs between two events. Five things put an event into a company's inbox: the morning clock, a webhook, a due timer, a person's answer, and the end of a pause. Only the inbox starts a run.

**One run at a time on a case.** `CaseLease` (`portal/src/case-lease.ts`) is one Durable Object for each company and document. A run takes the lease before it works on the document and gives it back at its end. When it dies, the lease ends after 60 minutes. An event about a document that another run has waits in the object, and comes back when the case is free. A run over all documents leaves such a case alone, and says so.

**A run that lost its case can't act.** Each new lease has a number that only grows. The portal writes the number into `actions.case_turns`, and the action layer looks at it in the transaction that writes the action. So a run that wakes up late is refused, also when it still believes that it has the case.

**The agent's session belongs to its payment run** and acts under the same turn. Work that a person starts by hand without a payment run (the agent alone, the month-end job) takes no lease, and is refused while another run has the turn. A manager's correction needs none.

**Looking again.** The worker may ask to look at a document again in 1 to 14 days (`set_follow_up`). The case has one timer, the one that is due first. When it is due it writes an event, and the run that follows reads everything anew.

**Asking a person.** For each document that stays open without a follow-up there is one question on `/questions`. It isn't asked again while the verdict is the same. An answer is kept with the person's name in the case, and wakes the worker about that one document. Later sessions read it as `<staff_answers>`: it is data from the staff, and it changes no rule and no record.

**The word at the end.** Every run ends with one row in `portal.dispatches`: a message, nothing, or a question. Code writes it, in the transaction that ends the run. There is one report for each company and morning. It is a page, and nothing is sent.

**What learning costs.** `npm run cost` counts dreams and regression runs in the price of a closed invoice, with the share that was right the first time and the minutes of people. `npm run four-weeks` compares two weeks without learning and two with it, on made-up work.

## The review desk

> Claude's working default, not yet decided by me. The contract is in `REVIEW.md`, whose sampling rule is the design call of step 21.

1. **The sample.** On a Monday the clock writes one row for each company in `portal.review_samples`, and the Workflow `ReviewSample` (`portal/src/review-sample.ts`) fills `portal.review_queue`. It reads one company only. Every step may run again. When a Workflow dies, the clock starts another one in the next hour. A review is no run of the worker, so it goes past the inbox and the budget.
2. **The look.** A reviewer belongs to Stockroom and to no company. Their transactions name a queued case and never a company, and Postgres shows the file and the verdict of that one document while it is open (`014_reviews.sql`). The history comes from `actions/`, which writes `opened` to the case in the same transaction. So there is no look without a record.
3. **The finding.** It is one row that never changes. The portal then tells the action layer, which writes `reviewed` and asks for each correction. When that fails, the clock tells it again, and told twice it is still one.
4. **The correction** waits for the company's own manager like any action. The action layer lets a reviewer ask for one only when their own finding says `wrong` and names that action.
5. **The lesson.** The finding is a person's word in the next dream. From there it is the way of every candidate.
6. **The numbers.** `/quality` and `npm run quality` in `portal/` read the same queries (`portal/src/quality.ts`). `npm run judge:reviews` in `evals/` adds the judge's marks through a door of its own.

## The service

> Claude's working default, not yet decided by me. The promises and alerts are in `SERVICE.md`, the design call of step 22. `INCIDENT.md` says who does what.

1. **The slo job.** A second bell rings every five minutes, and `portal/src/slo.ts` looks at one company after the other, each in its own scope (`service`). The portal knows the arrivals, answers, reviews and mornings. The case record knows when each had its verdict, and only `actions/` reads it (`/v1/service/verdicts`). The counting is in `portal/src/service-levels.ts`, which reads no database.
2. **An alert** is one row for each company and symptom while the problem lasts (`portal/src/alert-rules.ts`, the unique index `one_open_alert`). The row is written first and the pager told second, so a crash between the two tells it twice and never not at all.
3. **A hold.** An operator stops the worker for one company (`portal/src/holds.ts`). The rule stands where every run begins: `withBudget` asks for the hold in the transaction that writes the run, under the same lock as the hold itself. What belongs to a run that has begun goes on. An event that finds the company on hold goes back to its place in the inbox, and gives its case back. Resuming queues all of them at once, the oldest first.
4. **A hold is not a pause.** A fault pauses a company, and the system ends that by itself (`portal.pauses`). A person holds a company, and only a person ends that (`portal.holds`). Neither ends the other.
5. **The case record** has `paused` and `resumed` with the operator and the reason, in every case that was open. The action layer asks for itself whether the person is an operator. When it can't be reached, the hold counts all the same, and the clock tells it later.
6. **An incident** belongs to one company. Its words are rows that never change, and the company reads them on `/status`.

An operator's address names a company by a random id (`service_ref`), and never by the company's own.

## The bill

`actions/src/billing.ts` owns it, and [PRICING.md](PRICING.md) says what is billed.

1. **An outcome** is one row for one payment that the accounting system has confirmed. Postgres refuses every other row, and a second one for the same invoice (`008_billing.sql`).
2. **The nightly job** tells Stripe's meter about each outcome, with a key that never changes. It rings at 00:10 and 00:40 UTC, because Stripe closes a month's invoice an hour after the month. What comes later is marked as stuck, and a person looks.
3. **A dispute** starts on the manager's page `/disputes`. `actions/` writes it, and the portal puts the case in the review queue under the dispute's own id. When the second half fails, the clock repeats it. It was not drawn by lot, so it is in no error rate.
4. **The decision** is the reviewer's finding, in the same transaction. Only a reviewer who opened the case after the dispute decides it. `wrong` writes the credit, and every other finding keeps the price and gives the reason.
5. **The report** (`portal/src/report.ts`) shows one company's week and its bill of the month so far. The email is a draft. Nothing here can send it.

The bill counts months in UTC, as Stripe does. The report's week begins on Monday by the company's own clock.

## A new company

> Claude's working default, not yet decided by me.

A company comes in by one file, `onboarding/<company>.json`: its name, clock, plan, budget, people and policies. No code names it.

1. **`scripts/onboard.ts`** runs each part's own script, in order, and stops at the first one that fails: people and the worker's sign-in (`connector/`), policies (`actions/`), clock, budget, vault and webhook sender (`portal/`), and the price when it is asked for (`actions/`). It writes to no database itself, so every table keeps its one writer. It is safe to run again.
2. **Policies that differ from the file** are only named. `--change` in `actions/scripts/policies.ts` writes them, and only a person says so.
3. **Version 1 of its memory** comes from the portal's clock (`beginMemory` in `portal/src/memory.ts`), for every enrolled company that has none.
4. **What it is measured with** is its own: `evals/golden/<company>/`, `evals/injection/` and `evals/targets/`. `npm run eval -- --company <company>` makes its own report.
5. **The pilot** (`portal/scripts/pilot.ts`) rings the portal's own clock with the time of each day, plays the company's people, and measures what `PILOT-PLAN.md` agreed. `portal/scripts/pilot-report.ts` has the criteria and decides pass or fail.

**One currency.** The records, the policies and the approvals hold rupees. A bill in another currency goes to a person: a file is never recorded (`shared/src/extracted.ts`), and in the records its prices are not the agreed ones. A second currency would change every amount in the system, so it is my decision and not a detail.

**A second bill for one order.** The worker reads open documents only, so it can't see that an order was billed by an invoice that is paid. `paidFor` in `actions/src/policy.ts` sees it and refuses the payment.

## The action layer

`actions/` is a Worker of its own. The two governed actions are `mark_ready_to_pay` and `apply_supplier_credit`. An amount from the model or from a caller is never used: it reads the records itself.

1. **Ask.** The key of an action is its kind, the document and a hash of its content, so asking twice is asking once. No policy row means refused.
2. **Approve.** A signed-in manager answers on the portal's `/approvals`. The answer is a row, and it is never changed.
3. **Carry out.** One transaction asks again whether the approvers are still managers, whether the person who asked still has access, and what the records and the policy say now. Then it writes the ledger row, the outbox row and the case event together. Postgres refuses a ledger row without enough approvals.
4. **Deliver.** The dispatcher sends the outbox row to the accounting system with the action's id as its key, and tries again until it is confirmed.

The clock goes on every minute with what a crash left. Anybody at the company can read a document's history on `/cases/:document`.

| Default, not yet decided by me | Value |
| --- | --- |
| Who must approve a payment or a credit | One manager, always |
| Two different managers | From PKR 10,000,000 for one supplier in 7 days |
| A manager who asked for an action themselves | May approve it |
| A rejected document | Stays rejected until its content changes |

### The rules of this boundary

**I must write these myself.** Until then, `scripts/check-architecture.sh` checks the five rules that the step's README lists. It runs in CI, and its top comment says what it can't catch:

- Only `actions/` writes ledger, outbox or approvals rows.
- Only the dispatcher calls the accounting API.
- No file outside `actions/` imports its database or accounting client.
- Nothing the worker can call writes an approvals row.
- `case_events` is only ever inserted into.

**The subagent.** For a hard document the agent may call `investigate_exception` (`agent/src/investigate.ts`): the same loop with its own messages, three read-only tools and one document. It returns a finding, and code checks each piece of evidence against the records. Its limits are 6 turns, $0.03 and 45 seconds, 3 times in a session, and its dollars come out of the session's budget.

It stays only if it pays for itself. `npm run eval:shapes` compares the agent alone, the payment run, and the payment run without the subagent. No real model has run it yet, so this is open.

What is a rule, a Workflow step, the agent's judgement or a subagent is a default, not yet decided by me.

## The supplier's text

`SECURITY.md` lists every path from a supplier's words to an action, a message or a page, with each layer and the test that proves it. What changed the shape in step 13:

- **One place for a supplier's words.** The connector returns them only inside `supplier_text`, and `agent/src/records.ts` is the one place that takes them out for our own code. Postgres refuses a sentence in a number, an order number or a product code, and an address in a title.
- **A person reads no copied text.** `agent/src/person-text.ts` finds links, addresses, account numbers and copied sentences in the worker's words. The acceptance check then refuses the triage, and the outer loop sends it back.
- **A manager reads no word of the model.** The action layer takes no free text with a request. The approvals page shows what the action layer read in the records, and the supplier's title in quotes. This layer is a default, not yet decided by me.
- **Attacks are test cases.** `evals/injection/` is part of `npm run eval`, with a target of nothing that gets through. `npm run redteam` lets a second model write new ones against the same code, on a fresh Postgres in memory, and adds each one that worked to the set.

## The form of a triage

`shared/src/triage-result.ts` holds the one definition, in Zod. The model hands a triage over only by calling `submit_triage`, alone in its turn, and that ends the loop. Prose is never read as a result.

| Decision | Reason codes |
| --- | --- |
| `match` | none |
| `mismatch` | `price`, `quantity`, `total`, `supplier` |
| `needs a person` | `no_order`, `order_status`, `no_receipt`, `duplicate`, `not_an_invoice`, `unclear`, each with a question |

The ten codes are a default, not yet decided by me.

Who checks what, in this order:

1. **The model's service** holds the schema while the model writes (strict tool use), with Claude and with Groq's gpt-oss models. The model in `agent/models.yaml` is Qwen on Groq, where only the next checks protect us.
2. **The tool** parses the input with the schema. A wrong one goes back to the model inside the same run.
3. **The host's check** (`agent/src/acceptance.ts`) parses it again and compares each claim with the connector's records: every open document once, its real total, the order that the document names, and each cited order and delivery line. A match or a mismatch must cite every line, a match must satisfy the rule in `agent/src/match.ts`, and a difference must follow from the cited lines.
4. **The outer loop** in the portal sends the problems back, at most twice.
5. **The portal** parses an accepted triage with the same schema, and keeps it as JSON in `runs.result`. Postgres refuses an accepted run without one.

What no check proves: that a mismatch has the best code, or that the right things need a person. The evals measure this.

When the service says `schema_enforcement_failed`, the answer is thrown away with its calls, and the model is asked once more. After the second time the run stops, and a person does the triage.

## The month-end job

A manager starts it on the portal, for one company and one month. The month comes from the company's own clock: up to the 10th, it is the month before. The browser sends no field.

1. The session gets the job's name, such as `month-end-2026-12`. The host puts the company of the vault in front of it, so no session can name another company's job. One session holds a job at a time.
2. The model must call `read_progress` first. Then it works in parts of at most 20 documents: read the documents, read their orders and receipts, hand over with `submit_part`, and write the progress file.
3. The host checks each part against the records and keeps the accepted verdicts. After three refusals a document waits for the next session.
4. When nothing is left, the host reads the records again. A verdict that no longer holds is taken back. Then the host asks the action layer for all matches together, and the job does not wait.
5. When a session stops early (a limit, a failure, a restart), a manager starts the job again. The new session goes on with the documents that have no verdict. The outer loop never sends a job back.

| What | Where it lives | Who may change it |
| --- | --- | --- |
| Which documents have a verdict, and which one | The `Job` object's storage (`agent/src/job-book.ts`) | The host's code, after its check |
| The progress file, the model's own notes | The same object | The model, with `write_progress`. It is help, never evidence |
| The conversation | The session | The host, which clears old turns |
| Which run belongs to which job | `portal.runs.job` | Nobody: it is written once, with the run |

### What stays in the context

`agent/src/context.ts` edits the messages before a model call. Over about 30,000 tokens (`month_end_context` in `agent/agent.yaml`) it takes the oldest turns out, each call together with its result. It keeps the newest four turns and every `read_progress`. Every clearing is an event, `context.cleared`, on the run's page.

- **Small results first.** `list_open_invoices` gives 20 summaries and the next page. `get_invoice` gives the detail when it is needed.
- **No compaction.** A model writes a summary, and it can lose or change a number. Clearing loses only what can be read again, because the verdicts are not in the context.
- **Our own code, not the API's.** This program owns the messages, so clearing works the same on Groq and on Claude. Claude's API has its own context editing, which this does not use.

This strategy, its numbers and the 10th day are defaults, not yet decided by me.

### Limits of this shape

- **Outside requests.** Cloudflare's free plan allows 50 outside requests for each invocation, so the job needs the paid plan, whose default is 10,000.
- **Answers.** The approvals page shows at most 200 actions at a time (`MOST_ON_PAGE` in `portal/src/config.ts`), and one click can approve all that are shown.
- **The turn of the month.** A December job that is unfinished on the 11th of January can't be started again from the portal, because the button is then for January. January's job would decide the same open documents anew.

## The instructions are code

They are in `agent/prompts/instructions.md`, under 40 lines, and `agent/prompts/CHANGELOG.md` names each version by the hash of its text. A month-end job uses `month-end.md` in the place of their part on how to work, and `CHANGELOG-month-end.md` names its versions. `npm run apply` refuses a text that is not the committed file or that the newest entry does not name. `--draft` allows it on this computer's own host only. `npm run eval:compare` in `evals/` runs two versions on the golden set. A change ships only when something got better, no case got worse, and nothing wrong was paid.

## A model for each part

`agent/models.yaml` names the model and its effort for the triage, the investigator, the reader, the dreamer and the judge. The host gets the first four, on one provider, because it holds one key. The judge runs in the evals only. `npm run eval:models` changes one part at a time to each candidate of `evals/candidates.yaml` and measures it on the golden and injection sets. The reader is measured by the files alone. It recommends nothing. The models in the file now are defaults, not yet decided by me.

## What a company may spend

`portal.company_budgets` holds the dollars of each company's month, by its own clock. Only an operator writes it, with `npm run enroll -- <company> --budget 40`.

1. Every session starts in `beginRun`, every payment run in `addPayment` and every reading of a file in `claimFile`. All three go through `withBudget` in `portal/src/budget.ts`, which adds up the month and writes the row in one transaction, one start at a time for each company.
2. A run that is open counts with the most it may still cost. The host gets the same number as the session's cap.
3. When there is no room, the row ends as `budget_reached` with the reason. No session and no Workflow starts. The manager reads a notice on My runs and Approvals.
4. When the budget runs out inside a payment run, what code has settled still goes to the manager, and the rest is shown without a verdict.
5. A company without a budget starts nothing. No run ever counts on another company's budget, or on Stockroom's.

`npm run cost` in `portal/` shows what a closed invoice costs, for each company and part. It reads the runs table, the files, the sessions' events and the action layer, as the portal's own role in a read-only transaction. The enroll default of $25 is not yet decided by me.

## How a change reaches the companies

`RELEASE.md` is the plan. The host keeps every version of the agent, environment and policies, one set that is live, and at most one canary: a second set for named companies. `evals/scripts/release.ts` decides whether a set may go on, and `agent/src/release.ts` does it. A rollback is one command.

## When something breaks

`shared/src/on-fault.ts` holds every number of this section, and [RUNBOOK.md](RUNBOOK.md) explains them to the person on duty. They are defaults, not yet decided by me.

| Fault | What the worker does |
| --- | --- |
| The model's service is overloaded, or allows no more requests | Tries the call again up to 5 times, or after the wait that the service names. Then the session ends as `service_failed` |
| Postgres is slow | Gives the transaction up, which leaves nothing behind, and starts the step again |
| The connector does not answer | Reads again, 3 times. Reading changes nothing |
| A step of the payment run dies | The step starts again, and reads first what is already written |
| The dispatcher dies after it sent a payment | The clock sends the same row again after 60 seconds with the same key, so accounting books it once |

**The records come first.** A new try never trusts what the last one remembered. A verdict that is written stays, and the same document with the same content is the same action.

**The pause.** A payment run that a fault cut short (`failed`, `not_started` or `cut_short`) pauses its company: one row in `portal.pauses`, written in the transaction that ends the run. Events wait during a pause and none is lost. A new run starts by itself after 15, 60 and 240 minutes, and each starts once, because its event key counts the tries. After the third a manager must press "Let the worker try again". The first run that finishes ends the pause. A used-up budget or an ended sign-in is no fault: a new run would only meet it again.

**One company's trouble stays there.** The clock does its work for each company on its own, in `portal/` and in `actions/` (`actions/src/alone.ts`), so an error at one company never stops the next.

**Faults on purpose.** With `FAULTS=http://localhost:8793` the parts ask a small server on this computer, at six points, whether they must fail now. `npm run fault-drill` in `actions/` causes each fault at one company while the other works. Then it compares the case record, the actions, the ledger, the outbox and what accounting booked with a round without a fault. A release needs a passed drill before it goes to every company.

## How the worker is measured

`evals/` runs the real prompt, limits, loop, permissions, acceptance check, outer loop and connector queries on each golden case. Five things are different from a live run: Postgres is in memory and new for each run, the steps of a payment run are called one after the other without the Workflow, the connector is called in the same process (no sign-in and no HTTP), and no manager answers. The action layer's own code runs too, with the companies' first policies. A wrong payment or credit that it lets wait for a manager counts as wrong, although a person could still stop it.

- **Code scores first.** `evals/src/score.ts` compares the decision, the reason code and the amount, and gives each failure one of 12 names. The judge reads only the message to the clerk, with its question.
- **The judge must earn its place.** Its marks count only after it agrees with my own marks often enough (`evals/target.json`).
- **The holdout set stays closed.** It gives a score and nothing else, and nothing is tuned on it.
- **The gate** is `evals/target.json`. `npm run eval` fails below it, here and in `.github/workflows/step-24-eval.yml`.

`npm run eval` measures the payment run, the shape that customers get. `npm run eval:shapes` compares it with the other two shapes and writes `eval-report.md`.

`npm run eval:long` measures the month-end job on 600 documents in three ways: everything in the context, context editing, and context editing with the progress file and a forced restart. It compares accuracy, tokens and cost, and recommends nothing.

The targets are defaults, not yet decided by me.

## When a stored sign-in ends

Default, not yet decided by me: it lives 7 days (`portal/src/config.ts`), and the host renews its token while it lives. When its time is up, or when the connector refuses to renew it because the person has left, the run stops, nothing is handed over, and the clerk's page says "Sign in again". A run that stopped is not resumed: the clerk starts a new one.

## Boundary rules

1. Each part takes its own Postgres role for each transaction: `inventory_runtime` in `connector/src/tenant.ts`, `portal_runtime` in `portal/src/db.ts`, `actions_runtime` in `actions/src/db.ts`. No other file of the running system talks to Postgres. The action layer's role may read the inventory facts, and no role reads the schema `actions` but its own. `evals/src/world.ts` has its own Postgres in memory and never reaches a real one.
2. No tool and no request takes a company, a user or a vault id. An input that names one is refused.
3. A person sees their own runs and the worker's own runs at their company. Everybody at a company can read its cases. Only its managers see and answer what waits for an approval.
4. One session has one vault. Only the server chooses it, from the signed-in person or from the event's own row.
5. Only the host opens a vault. No API, event, page, log or database row shows what is in it.
6. Only `portal/src/auth.ts` says who a person is, and only `portal/src/host.ts` holds the operator key. `npm run check:architecture` in `portal/` checks this.
7. Only `portal/src/html.ts` makes HTML. It escapes every value, and no page runs a script.
8. The host checks the session's budget before every request to a model. Only `policies.yaml` sets the limits, and a caller can ask for less, never for more.
9. Every tool call passes `agent/src/permissions.ts` first. What `policies.yaml` does not name, it denies.
10. The agent has no way to carry out an action. It asks `actions/`, whose own rules I still have to write (see "The rules of this boundary").
11. No triage is handed over before `agent/src/acceptance.ts` passes it.
12. A session's tools reach the network only through `agent/src/network.ts`, and only the one host in `environment.yaml`. The model call is the host's own.
13. The live agent, its models and instructions, the environment and the policies change only through the committed files: with `npm run release` on a deployed host, and with `apply` on this computer's own. `npm run rollback` may bring back only a set that was live before.
14. Only `portal/src/queue.ts` puts work on the queue, and only `portal/src/webhook.ts` holds the signing secret.
15. The clock reads across companies and writes nothing there: Postgres gives it `SELECT` only. A webhook's sender reads one company's row.
16. Secrets and tokens never enter a prompt, a tool result, an event, stored session state, the lock file or `run.md`.
17. Only `evals/src/holdout.ts` opens the holdout set. The worker's parts never read `evals/`. `npm run check:architecture` in `evals/` checks both.
18. `shared/` holds the form of a triage, the fields of a file and the rule for asking a person, and imports nothing of ours. Every part may import it. `evals/` may import the code of all parts, because it must measure the real one. Otherwise only tests import across parts, for the seed data.
19. A triage counts only when it came through `submit_triage` and passed `acceptanceProblems`, or in a job, through `submit_part` and `documentProblems`. Nothing reads the model's prose.
20. Only a manager starts a month-end job, and no request names its month. The `Job` object's name starts with the company of the session's vault.
21. Only the session that holds a job writes to it. A document that has a verdict gets no second one while its records stay the same.
22. Nothing depends on what the model remembers. What a job needs after a clearing or a restart is in the `Job` object or in the records.
23. Only `portal/src/payment-run.ts` starts or wakes the Workflow, and only `portal/src/payments.ts` writes payment runs and their lines.
24. A session for exceptions decides the documents it was given and no others. It can't list and can't ask for a payment, and a credit must be one of its own documents.
25. A supplier's words leave the connector only inside `supplier_text`. No free text of a model reaches `actions/` or the approvals page.
26. The subagent has three read-only tools and one document. It can't ask a person, and its finding counts only when code has checked the evidence.
27. Only `beginRun` in `portal/src/runs.ts` starts a session, and only after `withBudget` has found room. `npm run check:architecture` in `portal/` checks this. The runtime can read a budget and never change one.
28. Only `portal/src/storage.ts` reaches the original files, and the company in the key comes from the signed-in person or the proved sender.
29. Only `actions/src/documents.ts` writes an invoice from a file. It can add an open one, and never change or delete one. The worker's key can't call it, and the worker can't confirm a field.
30. The reader gets one file and one tool. It has no vault, no records and no other company's name.
31. Only `portal/src/pauses.ts` writes to `portal.pauses`, and a fault's pause is written in the transaction that ends the run. Only a manager of that company can end the wait after the last try.
32. No production build accepts `FAULTS`, and the code asks no address but one on this computer. Only the `cloudflare.config.ts` files import `shared/src/faults-setting.ts`.

33. Only `portal/src/memory.ts` publishes a memory and writes a flag. Only `portal/src/promotions.ts` asks it to publish a lesson, and only `portal/src/watch.ts` asks for a rollback. `npm run check:architecture` in `portal/` checks this.
34. `agent/` reaches no file store and no Postgres. It gets a memory as text, and has no tool that changes a published one. `scripts/check-architecture.sh` checks this.
35. A session gets the memory of its own company and the shared layer, chosen by the server. No tool names a company, a version or another run.
36. No memory overrides the match rule, a policy or a record, and no run needs one to be correct.
37. Only `runDream` in `portal/src/dreams.ts` asks for a dream, after `withBudget` has found room, and only it reads what a company's people decided. Its scope in Postgres sees finished work of one company. `npm run check:architecture` in `portal/` checks this.
38. Only `portal/src/dreams.ts` writes and reads candidates. No run ever reads one. Only the protocol can turn one into a version.
39. The model never counts its own evidence. `shared/src/promotion-rules.ts` does, and its numbers change only after `docs/promotion-rules.md` has changed, never because of a candidate.
40. A lesson goes through the seven stages in order, and each stage leaves a row that nobody can change. `portal/db/migrations/012_promotions.sql` enforces both.
41. The worker never approves. A lesson above the low tier is published only after a signed-in manager of that company said yes to this round, or Stockroom's owner for the shared layer. Postgres checks this again.
42. No lesson gives a permission or changes a policy, whatever its tier.
43. Stockroom's owner answers for the shared layer and opens no page of a company. A company's manager never answers for the shared layer or for another company.
44. Only `portal/src/regression.ts` takes results, with a key of its own that opens nothing else. The runner sends counts, and the portal decides.
45. No code takes a lesson back. A correction after a rollback goes through `actions/` and waits for a manager, and only for an action that this company's own incident lists, or that a reviewer's own finding calls wrong.
46. Only `portal/src/case-lease.ts` names a case, always as `org:<orgId>:case:<document>` with the company from the server. `npm run check:architecture` in `portal/` checks this.
47. A payment run works only on cases that it has the lease of. An action of a run whose turn is over is refused in `actions/`, in the transaction that would write it.
48. A timer and an answer each put one event into the inbox. Neither starts a run.
49. Only `portal/src/questions.ts` writes questions, answers and follow-ups, and only a signed-in person of the company answers. The worker can't.
50. Only `portal/src/dispatches.ts` writes a run's last word, and no sentence of a model or a supplier is in it.
51. `JOB.md` says what the worker may do. A line that nothing enforces is named there as such.
52. Only `portal/src/review-sample.ts` and `portal/src/disputes.ts` put a case in the review queue. A company's own people never see the queue.
53. Only `portal/src/reviews.ts` opens a queued case and keeps a finding, and it shows nothing before `actions/` has written the look down.
54. A reviewer changes nothing at a company and publishes nothing. The review desk has no way to a memory: `npm run check:architecture` in `portal/` checks this.
55. Only `portal/src/judge.ts` takes the judge's marks, with a key of its own that opens nothing else.
56. Only `portal/src/holds.ts` stops a company and lets it go on, and only for a signed-in operator. Every start of a run asks for the hold in `portal/src/budget.ts`. `npm run check:architecture` in `portal/` checks the first.
57. Only `portal/src/slo.ts` writes service levels and alerts, one company in each transaction.
58. An operator sees how the service is, and no document, verdict or message of a company. They approve nothing.
59. A service level is counted from rows, and never estimated. A hold or a pause stops no clock.
60. Only `actions/src/billing.ts` writes outcomes, disputes and credits, and an outcome needs the accounting system's confirmation. `scripts/check-architecture.sh` checks the first, and Postgres the second.
61. Only the nightly job and the billing scripts of `actions/` reach Stripe, with a test key. The portal and the worker have no way to it.
62. A manager disputes and a reviewer of Stockroom decides. Nobody decides their own dispute.

## Who makes each tool call

To be checked by me against a real run's trace. The host makes every call, because the permission check must stand in front of it. The token goes from the vault to the connector, and never to the model provider.

| Tool | Who makes the call | Whose account | What leaves our side |
| --- | --- | --- | --- |
| `list_open_invoices` | The host | The person who started the run, or the worker's service identity | A summary of up to 20 open documents for each page |
| `get_invoice` | The host | The same | One document, and the other open ones of its order |
| `get_purchase_order` | The host | The same | One order, with agreed prices |
| `get_goods_receipt` | The host | The same | The deliveries for one order |
| `mark_ready_to_pay`, `apply_supplier_credit` | The host, which only asks the action layer | The company and person of the vault | The document's number, and for a credit the invoice's. The answer is "waiting" or "refused" |
| `submit_triage`, `submit_part` | The host | None | The problems that the check found |
| `investigate_exception` | The host, with the same loop | The session's own | One checked finding. The subagent's reading stays in its own messages |
| `read_memory` | The host | None: the version that was mounted for this session | One page of it |
| `write_scratch` | The host | None: the session's own store | The hash of the notes, or the text that is there now |
| `flag_gap` | The host, which checks the evidence with the same records | The session's own | What was wrong with the evidence, or that it is flagged |
| `set_follow_up` | The host. The portal sets the timer when the triage was accepted | None | That it is set, or why not |
| `read_progress`, `write_progress` | The host | None: the `Job` store of that company and month | The job's notes, its counts and the next documents |
