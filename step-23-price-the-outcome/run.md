# The billing run, 2026-12

Written by `npm run billing-month` in `actions/` on 2026-12-30.

> **What was real:** the billing code, the rules of Postgres, and Stripe's test mode: its meter, subscriptions, customer balance and invoices, with a test clock that went to the next month.
> **What was made up:** the closed invoices, the manager, the reviewer and the accounting system's confirmations. No money moved, and no model ran.

| Company | Closed | Minimum, paid first | Above the minimum | The month's bill | Credit | Due on the next invoice |
| --- | --- | --- | --- | --- | --- | --- |
| org_karachi_foods | 53 | $40.00 | $2.40 | $42.40 | $0.80 | $41.60 |
| org_lahore_traders | 4 | $40.00 | $0.00 | $40.00 | $0.00 | $40.00 |

The next invoice also has the minimum of the new month, so what is due is that minimum, plus what goes above the old one, minus the credit.

## What the script compared

- Each company had one more payment that accounting has not confirmed. It is on no bill.
- The job ran three times. The second run metered nothing and gave one credit, the third did nothing.
- Stripe's count of closed invoices, the bill, the credit and the amount due are the same as ours, for each company.
- KF-M01 of Karachi Foods was disputed. The reviewer called it wrong, and its price came back on the next invoice.

The invoices in Stripe have names that begin with `lsiw-step-23`. Stripe deletes the clock and its customers 30 days after this run.
