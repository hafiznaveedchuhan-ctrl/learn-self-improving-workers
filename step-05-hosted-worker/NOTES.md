# Step 05 notes: A Hosted Worker on Claude Managed Agents

**This is a substitute.** Claude Managed Agents run only Claude, and I am on the zero-cost route. So this step hosts our own loop in a Cloudflare Worker, in the same shape: an agent, an environment, policies and sessions with events. It does not use Managed Agents, and it has no container: the "sandbox" is the one door that all of a session's tools fetch through.

Host: not deployed yet
Connector: not deployed yet
Resources: none created yet (planned: `lsiw-step-05-agent`, `lsiw-step-05-connector`, its D1 and Hyperdrive, Neon branch `step-05`)
Agent id:
Environment id:
Policies id:
Model: qwen/qwen3.8-27b on Groq (zero-cost route; the bootcamp's default is Claude)
Route: Semester edition / Fast track / On my own
Hours: in class ___ · at home ___ · total ___

## How to run it on this computer

1. In `connector/`: `npm run dev:local`, and leave it open.
2. In `agent/`, in another window: `npm run dev`, and leave it open. It takes the model key from the repo's `.env` without copying it.
3. In `agent/`, in a third window: `npm run apply` shows the plan and asks.
4. `npm run session -- --company karachi-foods --save` runs a session and writes `run.md`. It pauses when the worker proposes invoices.
5. `npm run session -- --company karachi-foods --budget 0.0001` stops at its budget.
6. `npm run session -- --probe https://example.com` tests the network door.

Tests: `npm test` and `npm run typecheck` in `agent/`, `worker/` and `connector/`.

To deploy, `agent.yaml` and `environment.yaml` must first name the deployed connector. The host then needs two secrets, `MODEL_API_KEY` and `OPERATOR_KEY`, and `apply` writes `agent.lock.json`, which is committed. The local host's lock file is git-ignored.

## Decisions

| Decision | Options I considered | Who decided | Why | What would change it |
| --- | --- | --- | --- | --- |
| What the hosted worker may do alone, and a session's budget (design call) | A: the four read-only tools run at once, `propose_ready_to_pay` asks a person, and a session may use 15 turns, $0.15 and 120 s. B: `list_open_invoices` asks too, because it sends every open document to the model provider. C: a smaller budget, from measured costs | Claude's working default, not yet decided by me | A keeps people for the one tool with a consequence. The limits are the ones I chose in `ap-worker-mini`. I have no step 4 costs yet, so C can't be worked out. All of it is in `agent/policies.yaml` | |
| Where the hosted loop keeps its state | A: a Durable Object per session, one per company for proposals. B: Neon | Claude's working default, not yet decided by me | A needs no new account and separates companies by construction. Step 12 moves proposals into the action layer | |
| Local and deployed lock files | A: two files, and only the deployed one is committed. B: one file | Claude's working default, not yet decided by me | Local ids mean nothing on another computer | |

## Why a session stops at its budget

Explain it here from a real session's events: `session.started` has the budget, each `model.completed` has its cost, and `session.ended` has the reason. The budget is checked before each model call, so the last call can take a session a little over it.

## Why every host on the allow list is a whole open door

(In my own words, with book lesson 23.7.)

## What is checked, and what is not

- Checked by tests, inside the Workers runtime with a stand-in for the model and the connector: plan, apply, the refusal of a change made outside the files, a finished session with one approval and one rejection, a budget stop, a refused host, and both companies kept apart.
- Checked on this computer: the real host and the real connector together, up to the model's API, with a fake key that Groq refused. `apply` refused a change that was made by hand.
- Not done yet: a session with a real model, Neon, and the deployment.
- Known limits: if the host restarts in the middle of a session, that session shows as `interrupted` and does not go on by itself. The operator's key is one shared key, and identities for people come in step 6.

## Practice

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
