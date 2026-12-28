# The long golden set

`karachi-foods.json` has 60 of the 600 documents of a month's end, 20 from each third, with every kind of planted problem in every third. The 600 documents come from `connector/db/month-end.ts`, always the same ones. `npm run eval:long` runs the month-end job on them.

The answers come from the problem that the generator planted. They are Claude's draft until a person confirms them with `npm run sign-off:long`, in `evals/`.
