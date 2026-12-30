# The review contract

**Written:** 2026-12-30, before the first sample. **Who decided:** Claude's working default, not yet decided by me. The sampling rule is step 21's design call, so I still have to read every line, change what I would decide differently, and say so in the Decisions table of `NOTES.md`.

**In two sentences.** Managers approve before the worker acts, and nobody reads every closed invoice again. So Stockroom's reviewers check a sample after the fact, against the original document, and what they find is corrected, counted and learned from.

## What a reviewer checks

A closed invoice is one that accounting has confirmed as ready to pay. The reviewer has the original file, the triage, the actions and the case history on one page, and answers five questions:

1. Is the amount the one on the original, and does it agree with the order and the delivery?
2. Is it the right supplier, and the right order?
3. Was a credit of the same order still open when it was paid?
4. Was the action the right one for what the documents say?
5. Should a person have been asked first?

They also say whether a clerk would understand the worker's message without asking. The judge of step 8 answers the same question later, and the report says how often the two agree.

## Outcomes and error types

| Outcome | When |
| --- | --- |
| correct | All five answers are good |
| minor error | Something was wrong, and the payment is still right |
| wrong | The payment should not have been made as it was. When the invoice is still marked ready to pay, the reviewer must tick what has to be taken back |

| Error type | What it means |
| --- | --- |
| wrong amount | The sum is not what the original, the order and the delivery say |
| wrong supplier | It was booked for somebody else |
| missed credit | An open credit of the same order was left out |
| wrong action | The worker asked for the wrong thing |
| should have been held | A person had to be asked first |

Every finding has a reason in the reviewer's own words. The first finding of a case counts, and nobody can change it.

## The sampling rule

The numbers are in `portal/src/sampling.ts`, for each company alone.

| Rule | Number |
| --- | --- |
| When | Every Monday from 05:00 by the company's own clock, over everything closed since the last sample. The first one looks back 28 days |
| By lot | 20 percent, at least 5, and all when fewer were closed |
| Always, by risk | From PKR 500,000. A supplier with fewer than 3 closed invoices before. A case whose session had read a lesson that is not older than 14 days |
| It grows | One wrong invoice among those drawn by lot doubles the share, up to 100 percent |
| It shrinks | To half, never below 10 percent, when the error rate of 8 samples is below 5 percent with 95 percent certainty |
| It waits | While cases drawn by lot are not reviewed, the share stays |

**Why only the lot counts for the error rate.** A risk rule looks where errors are likely. Its finds would make the rate look worse than the work is. So the lot is drawn from all closed invoices first, and the report counts nothing else.

**What a small company learns from it.** With 5 reviews a week and no error, the rate can still be as high as 9 percent after 8 weeks (0 of 40). To say "below 5 percent" takes about 74 reviews without one error. The report always shows the range beside the rate.

## A disputed invoice

A manager can dispute a closed invoice for 60 days ([PRICING.md](PRICING.md)). The case goes to the front of the same queue. It differs from a sampled one in three ways:

- The page shows the manager's reason, and that the company disputes the invoice. It never shows who.
- It was not drawn by lot. So it is in no error rate, no share grows because of it, and Quality lists its finding apart.
- The finding decides the dispute. `wrong` gives the price back, and everything else keeps it. The company reads what you write as the reason, so write it for them.

Only a look after the dispute counts. When the case was opened before, open it again.

## After a wrong finding

1. It is written to the company's case record, with the reviewer's name.
2. For each ticked action a correction is asked for in the action layer. It waits for the company's own manager on Approvals, with the reviewer's reason. Nobody at Stockroom can approve it. When it is approved, accounting takes the mark back. **The worker never asks for the payment of that invoice again,** because one document is marked once (`done_once` in `actions/db/migrations/001_actions.sql`). A person pays it in accounting, with the right amount.
3. The manager sees a note on My runs, and the finding on Quality.
4. The next weekly dream reads the finding as a person's word about that document. The same kind of error in two independent sessions can become a candidate, and the candidate goes through the promotion protocol like any other. The reviewer has no way to a memory. **A finding reaches a dream only when the agent worked on that document or on its credit.** An invoice that code matched alone has no session about it, and no memory could change what code does there. Such a finding stays in the case record and on Quality, and Stockroom's developers have to act on it.

## Who may review

A reviewer is a member of Stockroom's own organization with the role `reviewer`, made with `npm run provision -- --reviewer` in `connector/`. They belong to no company and open no page of one. They see the list of waiting cases, and behind each one only that document, until it is reviewed. Unless a company disputes the invoice, the page does not say why a case was picked, so that nobody looks less closely at the ones drawn by lot. Every look is written to the company's case record before anything is shown.

**Nothing yet:** nobody checks whether two reviewers would say the same about one case. Nothing warns when cases wait too long. And nothing lists the invoices that were taken back and that a person still has to pay.
