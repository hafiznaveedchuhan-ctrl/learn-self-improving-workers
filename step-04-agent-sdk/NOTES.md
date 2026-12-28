# Step 04 notes: The Same Worker on the Claude Agent SDK

**This is a substitute.** The Claude Agent SDK runs only Claude, and I am on the zero-cost route. So this step builds the same behaviour in our own loop: permissions, an approval that pauses and resumes, and an acceptance check. It does not use the SDK.

Connector: not deployed yet
Resources: none created yet (planned: `lsiw-step-04-connector`, its D1 and Hyperdrive, Neon branch `step-04`)
Model: qwen/qwen3.8-27b on Groq (zero-cost route; the bootcamp's default is Claude)
Route: Semester edition / Fast track / On my own
Hours: in class ___ · at home ___ · total ___
Defence video:

## How to run it

1. In `connector/`: `npm run dev:local`, and leave it open.
2. In `worker/`: `npm run triage -- --company karachi-foods --save`. The run pauses when the worker proposes invoices. In a terminal it asks y or n for each one.
3. Without a terminal it saves the run and stops. Go on with `npm run triage -- --resume <run id> --approve KF-501 --reject KF-503 --because "<why>" --save`. Every waiting proposal needs an answer.

An approved proposal is one row in `worker/approvals.csv`. A triage that passes the acceptance check is saved in `worker/handover/accepted/`, any other in `worker/handover/refused/` with the reasons. All of these, and `runs/`, are git-ignored.

Tests: `npm test` and `npm run typecheck` in both folders.

## Decisions

| Decision | Options I considered | Who decided | Why | What would change it |
| --- | --- | --- | --- | --- |
| What counts as done (design call) | A: every open document once, a reason on every mismatch and every "needs a person", and every "match" confirmed by our own rule in code. B: only nothing skipped and nothing twice. C: also refuse a full match that the worker calls something else | Claude's working default, not yet decided by me | A catches a wrong "match", the expensive mistake. C could refuse a triage for being careful. The rule is in `worker/src/acceptance.ts` | |
| What happens to a triage that fails | A: it is saved as refused with its reasons, and the command ends with an error. B: the worker tries again by itself | Claude's working default, not yet decided by me | A never hides a failure and never spends twice. At 2 a.m. it waits until somebody looks, because nothing sends an alert yet | |
| Approval while the worker waits | A: save the run and resume it, with the match checked again. B: keep the process open | Claude's working default, not yet decided by me | A survives a closed laptop, and the records may have changed in between. The waiting time does not count towards the 120 s | |
| Who approves | A: managers only. B: anyone at the command line | Claude's working default, not yet decided by me | I chose managers in my earlier `ap-worker-mini` project. The command line can't check who types, so today it is B. Real identities come in step 6 | |

## The map: where each part of my step 3 loop went

The SDK column is from the Agent SDK's TypeScript reference and permissions pages, read on 2026-12-28. I have not run the SDK.

| Part of my loop | In this substitute | On the Agent SDK |
| --- | --- | --- |
| Call, keep, check, run, return (`loop.ts`) | Still mine | The SDK runs it inside `query()` |
| The messages array | Mine, and saved as JSON in `runs/` at a pause | The SDK keeps it, on disk under `~/.claude/projects/` |
| Turn limit | `limits.ts` | `maxTurns`; no limit by default |
| Dollar cap | `limits.ts`, checked before every call | `maxBudgetUsd`; no cap by default, an estimate the run can pass, and a resumed session's earlier spend is not counted |
| Time limit | `limits.ts` | Left to me |
| Retries | `retry.ts`, 5 attempts | Done for me, 10 retries by default (`CLAUDE_CODE_MAX_RETRIES`) |
| Tools from the connector | `connector.ts`, four names | `mcpServers`, with `tools: []` and `strictMcpConfig` so that nothing else comes in |
| Permission before a call | `permissions.ts`, denies by default | Deny and ask rules, the mode, `allowedTools`, then `canUseTool` |
| Approval that outlives the process | `--resume` with a saved run | A `PreToolUse` hook that answers `defer`, then `resume` |
| Trace | `tracing.ts`, one file per part of a run | Left to me to join to my own trace |
| Acceptance check | `acceptance.ts` | Left to me |

## The SDK's defaults that matter for an unattended worker

- Built-in tools: Claude Code's own tools are there unless `tools` says otherwise, and `allowedTools` only approves, it does not restrict.
- Permission mode: `default`, which asks when no rule decides. An unattended run wants `dontAsk`, which denies instead, but then `canUseTool` is never called.
- Sessions are written to disk unless `persistSession` is `false`.
- Settings files of the user and the project are loaded unless `settingSources` is `[]`.
- No turn limit and no dollar cap.

Our substitute's own defaults: no built-in tools, deny by default, saved runs only at a pause, and all three limits on.

## What is checked, and what is not

- Checked by tests: allow, deny, approve, reject, a repeated proposal, records that changed during the pause, and the acceptance check on both companies' seed data.
- Not done yet: a real run with a model, one approval and one rejection by me, Neon, and the deployment.

## Practice

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
