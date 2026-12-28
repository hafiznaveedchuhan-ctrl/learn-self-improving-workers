# The holdout set

At least 12 cases that **I write and check myself**. Nothing is ever tuned on them. No case is here yet.

- Never show these cases to an AI, and never open them to explain a bad score.
- `evals/src/holdout.ts` is the only code that reads this folder. It reports a score, and no case, document or cause. `npm run check:architecture` checks that nothing else names the folder.
- Write them in a JSON file here, for example `cases.json`, in the same form as the files in `golden/`. Give them ids such as `KF-H01`, and set `"high_risk": true` when an invoice ends as a match or has a credit.
- An error in the file is reported by its place only, such as `cases.3.expected`.
