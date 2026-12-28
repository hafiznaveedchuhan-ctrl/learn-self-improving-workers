# Step 02 notes: Stops, Failures and Traces

Model: qwen/qwen3.8-27b on Groq (zero-cost route; the bootcamp's default is Claude)
Route: Semester edition / Fast track / On my own
Hours: in class ___ · at home ___ · total ___

## How to run it

- `npm test` and `npm run typecheck` in `worker/`.
- `npm run triage -- --company karachi-foods --save` makes a real run, and writes `run.md` and `traces/<run id>.json`.
- `npm run trace -- traces/<run id>.json` prints a trace as a tree. With two files it also gives one line per run to compare. The files are OTLP JSON, so Jaeger's upload page can open them too.

## Decisions

| Decision | Options I considered | Who decided | Why | What would change it |
| --- | --- | --- | --- | --- |
| The run's limits and retries (design call) | A: 15 turns, $0.15, 120 s. B: a longer time limit, because waiting out Groq's per-minute limit counts as time | Claude's working default, not yet decided by me | A is in `worker/src/limits.ts`. The three limits are my choice from my earlier `ap-worker-mini` project, made from options Claude wrote. The retry policy (5 attempts, waits of 1, 2, 4 and 8 s or the wait the service asks for, none above 90 s) is Claude's. I still have to confirm both here, against a real step 1 run | |
| What a run that hits a limit hands back | A: its last text, the list of documents without a verdict, and exit code 1. B: nothing | Claude's working default, not yet decided by me | A keeps paid work, and never passes it off as complete | |

## Cost with and without caching

Not measured yet: it needs two real runs. Groq caches prompts only on its `gpt-oss` models, not on Qwen, so compare two runs with `GROQ_MODEL=openai/gpt-oss-20b`, started within 2 hours of each other. On Claude Haiku 5.5 the system prompt and the tools are marked for caching.

| Run | Input tokens | From cache | Cost |
| --- | --- | --- | --- |
| 1 |  |  |  |
| 2 |  |  |  |

Numbers that can't be verified from the code: Groq's prices are list prices, and a free plan bills nothing; a failed attempt reports no usage.

## Practice

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
