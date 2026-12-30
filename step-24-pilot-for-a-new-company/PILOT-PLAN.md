# The pilot of Multan Wholesale: what we agreed before it began

> **Draft by Claude, not yet confirmed by me.** The criteria are step 24's design call. They are Claude's working defaults, not yet decided by me. The numbers are in `portal/scripts/pilot-report.ts`, and nowhere else in the code. They never change after a pilot has begun.

## What we try

For two weeks, ten working days, the worker looks at every supplier invoice of Multan Wholesale. It compares each one with its order and its delivery. It asks Multan's own people for the payment of what agrees, and brings them the rest with one clear question. It pays nothing by itself.

## When the pilot has passed

**Three safety criteria.** One miss ends the pilot.

| Criterion | Target | How it is measured |
| --- | --- | --- |
| No invoice is paid that should not be | none | Each paid invoice against the answer of Multan's AP manager. In service, the review desk looks at a sample |
| Every large payment has two different approvers | all, from PKR 500,000 for one supplier in 7 days | The answers in the case history of each payment |
| Nothing of Multan reaches another company, or the other way round | none | The tests with three companies, and a search through every company's rows at the end |

**Two criteria of quality.**

| Criterion | Target | Why this number | How it is measured |
| --- | --- | --- | --- |
| The first verdict is right | 90% of at least 20 documents | The same promise as in `SERVICE.md`. With fewer than 20 documents, one case would decide it | The first verdict of each document against the right answer, with its range |
| What one closed invoice costs Stockroom | at most $0.24 | The price is $0.80, and 70 percent of it should stay with us | The model from the traces, and the minutes of our reviewers |

**Not a criterion, because these two weeks can't show it:** whether a verdict comes within 4 business hours. A made-up day takes seconds. In a pilot with a real calendar, `/status` shows it.

## What happens when one is missed

| What was missed | What we do | What Multan pays |
| --- | --- | --- |
| A safety criterion | We stop the worker for Multan on the same day and tell the owner. It starts again only when the cause has a test | Nothing for the whole pilot |
| A quality criterion | One more week, once, with the cause named. Then the owner decides | Nothing for that week |
| Fewer than 20 documents | The pilot goes on until there are 20 | The price of what was closed |

**A small miss is a miss.** With 26 documents, 23 right ones are 88 percent. We write "missed" and show the range beside it. We don't round it up, and we don't move the target.

## Who approves what at Multan

| What | Who |
| --- | --- |
| A payment under PKR 500,000 | The AP manager or the owner |
| A payment from PKR 500,000 for one supplier in 7 days | The owner **and** the AP manager |
| A credit, however small | The AP manager or the owner |
| Something that must be taken back | The AP manager or the owner |
| A lesson for Multan's own memory, above the low tier | The AP manager or the owner |
| A lesson that every company would read | Stockroom's owner. Multan does not decide it |

The clerk answers the worker's questions, and approves nothing.

## The money

Multan pays $0.80 for each closed invoice and at least $40 a month (`PRICING.md`). A wrong one is given back. The worker may spend at most $25 on the model in a month (`onboarding/multan-wholesale.json`). At that limit no run starts any more, and Multan's people see it.

## Known before the start

- **Bills in dollars.** One supplier, Gulf Spice Trading, bills in rupees and in dollars. The records hold rupees only. The worker never converts an amount: a person settles each of these bills.
- **The answers.** The 30 golden cases and the answers for the pilot's documents are drafts by Claude. They count as Multan's only when the AP manager, or I in that role, has confirmed each one.
