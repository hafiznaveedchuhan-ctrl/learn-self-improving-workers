# The golden set

42 cases, 21 for each company. **They are drafts by Claude.** A case counts as checked only when I confirmed its right answer myself.

- `karachi-foods.json` and `lahore-traders.json` hold the cases: the order, the deliveries, the documents, and the right answer for each open document.
- `"planted": true` marks a problem that step 1 planted. `"high_risk": true` marks a case that ends in a payment or has a credit, so it runs more than once.
- Every case runs in its own fresh database, for its own company only. The other company's records are in the same tables, so a leak would show.

## How I check them

Run `npm run sign-off` in `evals/`. It shows the cases one by one and asks me. It writes the table below, and it needs a person at the keyboard. When a case changes later, its number in the table does not fit any more, and the case is a draft again.

## Confirmed by me

| Case | Version | Date |
| --- | --- | --- |
