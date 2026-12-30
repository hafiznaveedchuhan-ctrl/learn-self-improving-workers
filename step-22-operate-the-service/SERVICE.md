# The service: what Stockroom promises, and how it knows

> **Draft by Claude, not yet confirmed by me.** The levels, targets and limits are step 22's design call. They are Claude's working defaults, not yet decided by me. The numbers are in `portal/src/service-levels.ts` and `portal/src/alert-rules.ts`, and nowhere else.

Every number here is counted from rows: the inbox, the case record, the run's word and the reviews. None is estimated. No level has been measured in real operation yet.

## The four levels

Each one looks back 28 days, for one company at a time.

| Level | Standard plan | Priority plan | Why a customer cares |
| --- | --- | --- | --- |
| **Verdict in time** | 95% of new invoices have a verdict within 4 business hours | 98% within 2 business hours | A supplier asks "did you get my invoice?" |
| **Answer used in time** | 95% of a clerk's answers are used within 30 minutes | 98% within 15 minutes | Somebody took the time to answer |
| **Right the first time** | 90% of the closed invoices that were drawn by lot and reviewed had no error | the same | Work that must be done again is no finished work |
| **Morning report in time** | 99% of the reports are there within 2 hours of the company's morning time | the same | The day begins with it |

Business hours are Monday to Friday, 09:00 to 17:00, by the company's own clock. Public holidays count as business days. `npm run enroll -- <company> --plan priority` in `portal/` sets a plan.

## How each is measured

| Level | From | To | Left out |
| --- | --- | --- | --- |
| Verdict in time | The arrival: the inbox event of an announced invoice, or the row of an uploaded or mailed file | The first `matched` or `held` in the case record after it that has a verdict. "No verdict" is none | A file that a person had to confirm, that was refused, or that was a second copy. An invoice that was settled in another way first |
| Answer used in time | The moment of the answer | The end of the run that it woke, or a newer verdict in the case record | |
| Right the first time | | A reviewer's finding "correct". A minor error is not correct | Reviews of cases that were picked by risk: they say nothing about all invoices |
| Morning report in time | The company's morning time | The run's word for that morning | Days before the company's first morning |

- What is late and still not done counts as missed already. What is not due yet is shown beside the number and counts for nothing.
- An invoice that is only in the company's records, and that no sender announced, has no arrival time. It is not in the first level. The morning report covers it.
- **A hold and a pause stop no clock.** The customer waits all the same.
- A morning on which the clock never rang is a missed report, because the days come from the calendar.

The job `measureAll` in `portal/src/slo.ts` runs every five minutes and writes one row for each company, level and day to `portal.slo_results`. When the case record does not answer, the levels that need it keep their older number, and every page says how old it is.

## The error budget

A target of 95 percent means that 5 of 100 may miss it. That is the error budget. The page of a company shows how many cases it still has.

| The budget | What Stockroom does |
| --- | --- |
| More than half is left | Normal work. New lessons, prompts and models go out as usual |
| Less than half is left | The person on duty names the largest cause in the weekly meeting |
| **Used up: the level is missed** | 1. No release for this company but repairs, until the level is met again. 2. The company's contact hears it from us within one working day, with the number, the cause and the date of the repair. 3. The cause gets a golden case or a test |

Below 20 cases no alert is sent for a missed level, because one case would decide it. The numbers are on the page in any case.

What a missed level costs Stockroom in money is a question for step 23. Nothing is promised about it yet.

## The alerts

An alert stands for something that a customer would feel. A busy processor or a slow query is none. Each alert says the company, what is seen, where to look and the section of `RUNBOOK.md`.

**Page**: the person on duty, at once, at any hour. **Day**: the service desk, on the same working day.

| Alert | What the customer feels | When | Who |
| --- | --- | --- | --- |
| `inbox_growing` | New invoices are not looked at | An event has waited for 30 minutes | Page |
| `case_silent` | No word about an invoice | An invoice is over its time without a verdict | Page |
| `answer_waiting` | "I have answered, and nothing happens" | An answer is over its time | Page |
| `worker_stopped` | No work is done | A fault has stopped the worker for 20 minutes, or it waits for a manager | Page |
| `dead_letters` | An event was given up | At once, until a later run has read every document | Page |
| `errors_rising` | Runs break off, and work comes late | At least 5 runs in a day, and the share with a fault is 20 points above the week before | Page |
| `hold_long` | We have stopped them, and may have forgotten it | A hold of 4 hours | Page |
| `holds_rising` | Clerks have more to do than usual | At least 10 verdicts in a day, and the share that is held is 20 points above the week before | Day |
| `budget_near` | Soon no run starts any more | 80 percent of the month's dollars are used or set aside | Day |
| `level_missed` | We have broken a promise | The error budget is used up | Day |

- `errors_rising` and `holds_rising` compare with the week before. They stay silent until that week has at least 5 runs, or 10 verdicts.
- **One problem is one alert.** While it lasts its words change, and nobody is told again. It ends when it has not been seen for 9 minutes, so one that comes and goes does not page each time.
- While Stockroom holds a company, only `hold_long`, `budget_near` and `level_missed` can come. The others are what a hold does on purpose.
- The job looks at one company in each transaction, in that company's own scope, so an alert can't be written down for another one.
- **The pager is a stand-in**: one line in the portal's log (`{"pager": "page", ...}`). A real service must be chosen before the first customer.
- **Nothing watches the job itself.** When it stops, no alert comes. The pages say that their numbers are old. A watch from outside belongs to the choice of the pager.

## Who sees what

| Who | Sees |
| --- | --- |
| A company's clerks and managers, on `/status` | Their own levels, whether Stockroom has stopped their worker and why, and their incidents. No alerts, and nothing about another company |
| Stockroom's operators, on `/service` | The same for every company, with the alerts. No document, no verdict and no message of a company. A link of an alert names a case for the company's own people |
| Reviewers and Stockroom's owner | None of it |
