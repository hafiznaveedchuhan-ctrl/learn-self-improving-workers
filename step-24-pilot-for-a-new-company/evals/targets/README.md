# Target cases

What a lesson should make better, one or more cases for each. A regression run (`npm run regression`) refuses a lesson whose target cases pass without it, or still fail with it. A lesson without a target case is never decided: it waits until somebody has written one.

**Claude's drafts, not yet confirmed by me.**

- `page` is the page of the lesson that the case is for.
- `better` says what must be different. A right verdict alone is not enough, because the golden set has those without any memory. `no_flag_at`: the worker asks nobody about these documents. `no_refused_call_of`: this tool never refuses a call for its input. `message_says`: words that the clerk must read.
- Write a case with documents that the lesson was **not** learned from. A lesson that only fits its own examples is no lesson.
- After a rollback, the mistake becomes a new case here or in `golden/`.
- `KF-T01` and `LT-T03` ask for words in the message to the clerk. The stand-ins write fixed messages, so only a real model can pass them. No real model has tried them yet. `LT-T03` is for the lesson that comes from a reviewer's findings.
