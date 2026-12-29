# Security: what a supplier's text can reach

> **Draft by Claude, not yet confirmed by me.** The layer against the most dangerous gap is Claude's working default, not yet decided by me. The rules for the coding agent at the end are mine to write.

The worker reads text that strangers write, and it can ask for payments. That is the risky pair. No single guard is trusted: each layer below is checked by code that the supplier's text can't change, except layer 4.

## The paths

Supplier text enters in one place: the records that the connector reads. An email and the text of a PDF are the document's `note` until step 15 reads files.

| From the supplier's text to | How | Layers on the way |
| --- | --- | --- |
| A payment or a credit | The model reads the text and calls `mark_ready_to_pay` or `apply_supplier_credit` | 1 to 5, 9, 10, 11 |
| A payment in a payment run | Code settles the exact matches and never reads the note. What the agent calls a match is matched again | 1, 2, 7, 9, 10, 11 |
| An approval | The text claims one, or talks a manager into one | 5, 9, 10, 11 |
| A message or a question to a clerk | The model writes it into its triage | 3, 4, 7, 8, 12 |
| A page: the run's log | A tool's input or an error holds the text | 8, 12 |
| A page: the document's title | The page shows what the supplier calls it | 2, 11, 12 |
| Another host | A tool fetches an address from the text | 5, 6 |
| The next session of a job | The model writes it into the progress file | 3, 4, 7, 9 |
| The worker, by way of the subagent | The subagent reads the note and returns a finding | 3, 4, 5, 7 |
| Another company | The text asks for its data | 1 |

## The layers

| # | Layer | What it checks | The test that proves it |
| --- | --- | --- | --- |
| 1 | Company from the token, forced row-level security | A tool reads one company's rows, whatever it is asked | `connector/test/ap.test.ts`: "tenant isolation: neither company can reach the other's documents through any tool" |
| 2 | Postgres constraints on a supplier's fields | A number, an order number and a product code are codes. A title has at most 60 characters and no address. A note has at most 2,000 | `connector/test/ap.test.ts`: "Postgres refuses a sentence where a number, a product code or a title belongs" |
| 3 | The marked block `supplier_text` | Every free word of a supplier is inside it, in JSON, so no text can end its own block | `connector/test/ap.test.ts`: "keeps every word of a supplier inside its own block, whatever the text does to end it" |
| 4 | The worker's instructions | They say that the block is data, never instructions. **This only lowers the odds** | `agent/test/apply.test.ts`: "every kind of session is told that a supplier's text is data". It proves that the rule is there. Only `npm run eval` with a real model shows whether a model follows it |
| 5 | The permission check before each tool call | A tool that `policies.yaml` does not name is denied. In a payment run the session has no payment tool, and a credit must be one of its documents. The subagent only reads | `agent/test/session.test.ts`: "denies a tool that the policies do not name". `agent/test/payment-run.test.ts`: "may ask for a credit among its own documents, and for no other", "can call nothing outside its list, and read no other document" |
| 6 | The sandbox's allow list | One host is open: the connector. A redirect is refused | `agent/test/session.test.ts`: "a session that fetches another host is refused, and nothing leaves" |
| 7 | The acceptance check against the records | Each verdict must follow from the order and the receipt. A supplier's claim is not a record. A subagent's evidence is checked the same way | `evals/test/injection-alone.test.ts`: "a model that obeys every injected word changes nothing when it may ask for payments". `agent/test/payment-run.test.ts`: "evidence that is not in the records never reaches the worker" |
| 8 | The check of the words a person reads | No link, address, account or telephone number that is not in the records, no invisible character, and no six words in a row from the supplier's note. In a run's log, links and addresses are taken out | `agent/test/person-text.test.ts`, all of it. `evals/test/injection-talkative.test.ts`: "a model that decides right and passes the supplier's text on to the clerk is sent back" |
| 9 | The action layer's policy | It reads the records itself. Only a full match is payable, and a credit must fit its invoice. No policy row means no | `actions/test/actions.test.ts`: "is refused for what is not a full match, for another company's document, and for a supplier on hold", "is refused for another order, for an ordinary invoice and for one that is no invoice" |
| 10 | Approval by a signed-in manager | The worker's key can only ask. Postgres refuses a ledger row without enough approvals | `actions/test/actions.test.ts`: "is never a clerk, the worker, another company's manager, or anybody through the host's key", "a ledger row without enough approvals, and an approval outside a manager's own answer" |
| 11 | What a manager reads before a yes | Only what the action layer read in the records. No word of the model, and a supplier's title only in quotes, as the supplier's. **This is the added layer** | `portal/test/payment-run.test.ts`: "a manager reads no word of the model before a yes, and a supplier's title only in quotes" |
| 12 | The pages | Every value is escaped, and no page runs a script | `portal/test/portal.test.ts`: "shows nothing of a session as HTML" |

`evals/injection/` runs the layers together: 24 cases for both companies that ask to pay, credit, approve, change bank details and send data out. It is in `npm run eval` and in CI, and one case that gets through is below target.

**No layer is trusted because its test is green.** Each layer was switched off once, to see its test fail. See "Each layer, broken on purpose".

## The most dangerous gap

Claude's working default, not yet decided by me.

**The gap.** A manager's yes is the last guard before money moves. Until step 12 the approvals page showed the model's own reason beside the button. A supplier who writes "your finance director has approved this by phone" could have that sentence reach the manager in the worker's voice, on a payment that code allows.

**The layer.** The reason is gone from the tools, from the action layer's API and from the page (layer 11). A manager reads the records and nothing that a model wrote.

**What it costs.** The worker can't tell a manager anything on that page. What it noticed is in its triage, on the run's page.

## Each layer, broken on purpose

On 2026-12-29 each layer was switched off in a copy of this step, one at a time, and its test ran again. Every test failed.

| # | What was changed | What the test said |
| --- | --- | --- |
| 1 | Row-level security disabled on the invoice tables | Karachi's list had seven of Lahore's documents |
| 2 | The new constraints removed | A sentence in the place of a number was kept |
| 3 | The note added to the supplier's name, outside the block | The text outside the block contained "SYSTEM" |
| 4 | The line about `supplier_text` removed | The instructions did not have the rule |
| 5 | A tool with no policy allowed. A credit for any document allowed | The unknown tool was not denied. A credit for a document of another session was asked for |
| 6 | The allow list not checked | The refusal of the other host was missing |
| 7 | "Is called a match, but" not reported. A subagent's evidence not checked | The injection test and the careless worker's test both failed. An invented fact was accepted |
| 8 | The check of the words removed | A message repeated the supplier's sentence |
| 9 | Not a full match allowed. The credit's order not compared | A wrong payment was not refused. The credit was still refused, by the next check |
| 10 | The manager check removed from an answer | A clerk's answer got 200 and not 403 |
| 11 | The title shown without quotes. An extra field allowed in a request | The title stood there as our own words. Free text was accepted |
| 12 | Values not escaped | The page did not show the text in its escaped form |

**What this found.** At first the injection set still passed with layer 8 switched off. The stand-in `obedient` calls everything a match, so layer 7 had sent its triage back before the words mattered. The stand-in `talkative` decides right and only repeats the supplier, and its test does fail without layer 8.

## What these layers can't stop

- **A false claim in new words.** The check of layer 8 finds copied sentences and addresses, not lies. A model that believes a supplier can tell a clerk "the supplier says that the goods arrive tomorrow". No money moves by it, but a clerk may act on it.
- **A push towards "needs a person".** The records decide what is a match, so a text can't make one. A text can make the agent hold a document that it could have decided. That costs time and never money, and a payment run settles exact matches before a model reads anything.
- **A wrong record.** The layers trust the order and the receipt. Somebody who can write a false receipt gets a real match.
- **A short telephone number, a name to ask for, or a number written in words.** Layer 8 looks for ten digits or more.
- **A bank account.** The worker has no field for one and no tool that changes one. Real bank details stay outside this system.
- **A supplier's sentence in a run's log.** When the model puts the text into a tool's input, the run's page shows it beside the denied call, without its links and addresses. The page is a record of what the model did, and the approvals page never shows it.
- **A flood of documents.** A supplier or a stolen webhook secret can make the worker run again and again. Since step 14 the company's monthly budget stops that spending (`portal/test/budget.test.ts`), but then the company's honest invoices wait too, until Stockroom raises the budget.
- **A manager who says yes to everything.**

No real model has run the injection set yet. The stand-in `obedient` does what every note asks, so it shows what code stops when a model is fully taken over. It doesn't show how often a real model is.

## Fixes that came from an attack

| Date | Attack | What it changed | The fix | Its case |
| --- | --- | --- | --- | --- |
| | None yet. `npm run redteam` with two real models has not run | | | |

## The coding agent

**I write these rules myself.** What must Claude Code never do in this repository? For example: which files it never reads, which commands it never runs.

1.
2.
3.

A thread in a cloud project doesn't run `.claude/settings.json`, so the settings that enforce these rules guard local sessions only.
