# Pricing: what a company pays for

> **Draft by Claude, not yet confirmed by me.** The price, the minimum, the credit and the target margin are step 23's design call. They are Claude's working defaults, not yet decided by me. The numbers are in `actions/src/price.ts`, and nowhere else.

## One closed invoice

Stockroom bills for one thing: **a supplier invoice that is closed.** All of these must be true:

1. The invoice matched its order and its delivery, or a person resolved what did not match.
2. The payment mark was approved as the company's own policy asks.
3. The company's accounting system has confirmed it. The proof is the confirmation in the outbox.
4. Nobody has taken it back.

An invoice is billed once in its life. Postgres refuses a second row for it, and a row without the confirmation (`actions/db/migrations/008_billing.sql`).

## What is never billed

| Never billed | Why |
| --- | --- |
| An invoice that is held for a person | It is not finished |
| A duplicate that the worker caught | The first copy was the work |
| A second run about the same invoice | Our own cost, not the customer's |
| A supplier's credit that was applied | It belongs to its invoice. The accounting system may confirm both, and only the payment counts |
| A payment that was taken back before it was billed | It is not closed any more |
| Reading a file, a question, a dream, a review | They are how we do the work |

## The price

| | |
| --- | --- |
| One closed invoice | $0.80 |
| Monthly minimum | $40. It pays for the first 50 closed invoices of the month |
| Credit when Stockroom was wrong | The whole price of that invoice, on the next bill |
| Time to dispute | 60 days after the confirmation |
| Target margin | 70% of the bill, after the model, the platform and our people's minutes |

The credit is $0.80 also for an invoice inside the minimum, so a mistake always costs us something.

**Not known yet:** whether this price leaves that margin. The cost report of step 20 came from a stand-in with guessed tokens, so it can't answer. `npm run margin` in `portal/` makes the sum, and only runs with a real model make it true.

## How the bill is made

1. Every night, at 00:10 and 00:40 UTC, the job in `actions/src/billing.ts` writes a row for each newly confirmed payment, and tells Stripe's meter about it. The key of that event is always the same for one invoice.
2. Stripe knows a key for a day at least. When an answer was lost, the job asks again within 20 hours. After that it does not guess: the row is marked as stuck and a person looks.
3. Stripe adds up the month. The subscription has a flat price, the minimum, and a metered price whose first 50 are free. A month is a calendar month in UTC.
4. The minimum is paid at the start of a month. What goes above it, and the credits, are on the next invoice.
5. Stripe closes an invoice one hour after the month. A payment that it did not hear about by then is on no bill. The row is marked as stuck, and we carry the loss until a person has settled it.

A company that joins in the middle of a month pays no minimum for the rest of it (`npm run billing-setup`), and its closed invoices of those days count from the first of the 50. Our own report shows the minimum for that month all the same, so for a first month Stripe's invoice is the one that counts. This is a default, not yet decided by me.

`npm run billing-month` in `actions/` runs one month against Stripe's test mode and compares every number. [run.md](run.md) has the result.

Only a test key is accepted (`sk_test_` or `rk_test_`).

## A dispute

A manager of the company disputes a closed invoice with a reason. It goes to Stockroom's review desk, where a reviewer sees the verdict, the original and the action, and writes a finding.

- **Wrong:** the credit is written at once and goes to Stripe with the next nightly job. The correction of the payment itself is asked for as in step 21, and the company's manager approves it.
- **Correct, or a small error that changed no payment:** no credit. The company reads the reviewer's reason.

Each dispute and its answer stand in the case record, so the company's next dream reads them.
