# Architecture

> **Draft by Claude, not yet confirmed by me.** The bootcamp asks me to own this file. I will check it, correct it and remove this note.

```mermaid
flowchart LR
  clerk[Clerk or manager in a browser] -- "sign-in, start, answers" --> portal[portal/ the product's pages]
  portal -- "who is this, which company, which role" --> d1[(D1: people, companies, members)]
  clock[Clock, every 15 minutes] --> portal
  sender[A company's invoice mailbox] -- "signed webhook" --> portal
  portal -- "events and checks, with the envelope" --> inbox[[Queue ap-inbox and its dead-letter queue]]
  inbox --> portal
  portal -- "portal_runtime, one actor's rows" --> pgp[(Postgres, schema portal: vault ids, runs, companies, events)]
  clerk -- "sign-in and consent, once" --> auth[connector/ sign-in]
  auth --> d1
  auth -- "that person's token" --> portal
  portal -- "operator key: vault, session, answers, feedback, lookups" --> host[agent/ the host: loop, budget, permissions, events]
  host --> vault[(Vault: one sign-in for one owner at one company, encrypted)]
  host -- "prompt and results, model key" --> model[Model API]
  host -- "through the one open door, with the vault's token" --> mcp[connector/ MCP server, four read-only tools]
  mcp -- "forTenant(), company from the token" --> pgi[(Postgres, schema inventory, forced row-level security)]
  host -- "one row per approved proposal" --> desk[(Desk, one store per company)]
  files[agent.yaml, prompts/instructions.md, environment.yaml, policies.yaml] -- "apply, only the committed text, after a yes" --> host
  shared[shared/ the TriageResult schema] -- "the tool's form and the first check" --> host
  shared -- "the same check again" --> portal
  shared --> evals
  files -- "the same prompt and limits" --> evals[evals/ golden cases, scorer, judge, gate]
  evals -- "the same loop, checks and queries, on a fresh Postgres in memory" --> model
```

An operator can still start a session from the command line with `agent/scripts/start-session.ts`. It uses the worker's own identity.

## Three identities

| Identity | What it reaches | What it never reaches | Where its credential is |
| --- | --- | --- | --- |
| The product (the portal) | The agent host's API, its own `portal` schema, the list of members, its OAuth client | Supplier documents; a person's data without their consent | `OPERATOR_KEY` and the client's secret, as Worker secrets |
| The worker (one service identity per company) | The four read-only AP tools, for one company | Another company, any other tool, any write | A vault with the owner `service`: 30 days from `npm run enroll`, one day from the command line |
| A person | The same four tools, as themselves, at their own company | Another company; any other tool through this connection | A vault for that person and company, for 7 days |

The operator key is strong: whoever holds it can start a session with any vault whose id they know. That is why only `portal/src/host.ts` uses it, and why no page shows a vault's id.

## Where a run's company comes from

The portal reads the person from its session cookie, and their company and role from the `member` table, again on every request. It looks up that person's vault and starts the session with exactly that one. A request that names a company, a person or a vault is refused. The host checks that the vault is the company's, and that the company in the vault's token is the same. The connector reads the company from the token and checks the membership again on every call.

An account that belongs to no company, or to more than one, can't use the portal yet.

## Work that starts with nobody there

1. The clock finds the companies whose morning has come in their own time zone. A webhook's signature proves its sender, the sender gives the company, and the host reads the document from the company's own records. The body is never believed.
2. The event is remembered in Postgres first and queued second. The clock queues again what never reached the queue.
3. The consumer treats a message as a claim: the event must exist for the same company and actor, and the member table must still allow that actor. Then it starts one session. The session's id is the run's id, so a second delivery starts nothing.
4. The outer loop (`advance` in `portal/src/runs.ts`) looks at the run every 10 seconds. When `agent/src/acceptance.ts` has refused the triage, it sends the problems back to the same session. The session's budget goes on and is never refilled.

Defaults, not yet decided by me (`portal/src/config.ts`): two events are the same when the sender's event id is the same, or when the same document has the same content; both are remembered for 30 days in `portal.inbox_events`. A corrected total is new content, so it starts a new run. A total that goes back to its first value within 30 days does not. At most 2 feedback rounds.

A morning triage uses the worker's own identity, or the sign-in of one person who chose that. When that person loses access, their next run stops before a session starts, the runs table says `access_ended`, and later mornings use the worker's identity.

## The form of a triage

`shared/src/triage-result.ts` holds the one definition, in Zod. The model hands a triage over only by calling `submit_triage`, alone in its turn, and that ends the loop. Prose is never read as a result.

| Decision | Reason codes |
| --- | --- |
| `match` | none |
| `mismatch` | `price`, `quantity`, `total`, `supplier` |
| `needs a person` | `no_order`, `order_status`, `no_receipt`, `duplicate`, `not_an_invoice`, `unclear`, each with a question |

The ten codes are a default, not yet decided by me.

Who checks what, in this order:

1. **The model's service** holds the schema while the model writes (strict tool use), with Claude and with Groq's gpt-oss models. The model in `agent.yaml` is Qwen on Groq, where only the next checks protect us.
2. **The tool** parses the input with the schema. A wrong one goes back to the model inside the same run.
3. **The host's check** (`agent/src/acceptance.ts`) parses it again and compares each claim with the connector's records: every open document once, its real total, the order that the document names, and each cited order and delivery line. A match or a mismatch must cite every line, a match must satisfy the rule in `agent/src/match.ts`, and a difference must follow from the cited lines.
4. **The outer loop** in the portal sends the problems back, at most twice.
5. **The portal** parses an accepted triage with the same schema, and keeps it as JSON in `runs.result`. Postgres refuses an accepted run without one.

What no check proves: that a mismatch has the best code, or that the right things need a person. The evals measure this.

When the service says `schema_enforcement_failed`, the answer is thrown away with its calls, and the model is asked once more. After the second time the run stops, and a person does the triage.

## The instructions are code

They are in `agent/prompts/instructions.md`, under 40 lines, and `agent/prompts/CHANGELOG.md` names each version by the hash of its text. `npm run apply` refuses a text that is not the committed file or that the newest entry does not name. `--draft` allows it on this computer's own host only. `npm run eval:compare` in `evals/` runs two versions on the golden set. A change ships only when something got better, no case got worse, and nothing wrong was paid.

## How the worker is measured

`evals/` runs the real prompt, limits, loop, permissions, acceptance check, outer loop and connector queries on each golden case. Four things are different from a live run: Postgres is in memory and new for each run, the connector is called in the same process (no sign-in and no HTTP), every proposal that passes the check in code is approved without a person, and nothing is stored in `Desk`.

- **Code scores first.** `evals/src/score.ts` compares the decision, the reason code and the amount, and gives each failure one of 12 names. The judge reads only the message to the clerk, with its question.
- **The judge must earn its place.** Its marks count only after it agrees with my own marks often enough (`evals/target.json`).
- **The holdout set stays closed.** It gives a score and nothing else, and nothing is tuned on it.
- **The gate** is `evals/target.json`. `npm run eval` fails below it, here and in `.github/workflows/step-10-eval.yml`.

The targets are defaults, not yet decided by me.

## When a stored sign-in ends

Default, not yet decided by me: it lives 7 days (`portal/src/config.ts`), and the host renews its token while it lives. When its time is up, or when the connector refuses to renew it because the person has left, the run stops, nothing is handed over, and the clerk's page says "Sign in again". A run that stopped is not resumed: the clerk starts a new one.

## Boundary rules

1. Each part takes its own Postgres role for each transaction: `inventory_runtime` in `connector/src/tenant.ts`, `portal_runtime` in `portal/src/db.ts`. No other file of the running system talks to Postgres, and neither role reads the other's schema. `evals/src/world.ts` has its own Postgres in memory and never reaches a real one.
2. No tool and no request takes a company, a user or a vault id. An input that names one is refused.
3. A person sees their own runs and the worker's own runs at their company. A manager also sees the open proposals of their company, and only managers answer them.
4. One session has one vault. Only the server chooses it, from the signed-in person or from the event's own row.
5. Only the host opens a vault. No API, event, page, log or database row shows what is in it.
6. Only `portal/src/auth.ts` says who a person is, and only `portal/src/host.ts` holds the operator key. `npm run check:architecture` in `portal/` checks this.
7. Only `portal/src/html.ts` makes HTML. It escapes every value, and no page runs a script.
8. The host checks the session's budget before every request to a model. Only `policies.yaml` sets the limits, and a caller can ask for less, never for more.
9. Every tool call passes `agent/src/permissions.ts` first. What `policies.yaml` does not name, it denies.
10. Only `Desk` stores proposals, one store per company, and only after a full match and a manager's yes. Nothing here pays.
11. No triage is handed over before `agent/src/acceptance.ts` passes it.
12. A session's tools reach the network only through `agent/src/network.ts`, and only the one host in `environment.yaml`. The model call is the host's own.
13. The live agent, its instructions, the environment and the policies change only through the committed files and `apply`.
14. Only `portal/src/queue.ts` puts work on the queue, and only `portal/src/webhook.ts` holds the signing secret.
15. The clock reads across companies and writes nothing there: Postgres gives it `SELECT` only. A webhook's sender reads one company's row.
16. Secrets and tokens never enter a prompt, a tool result, an event, stored session state, the lock file or `run.md`.
17. Only `evals/src/holdout.ts` opens the holdout set. The worker's parts never read `evals/`. `npm run check:architecture` in `evals/` checks both.
18. `shared/` holds the form of a triage and imports nothing of ours. Every part may import it. `evals/` may import the code of all parts, because it must measure the real one. Otherwise only tests import across parts, for the seed data.
19. A triage counts only when it came through `submit_triage` and passed `acceptanceProblems`. Nothing reads the model's prose.

## Who makes each tool call

To be checked by me against a real run's trace. The host makes every call, because the permission check must stand in front of it. The token goes from the vault to the connector, and never to the model provider.

| Tool | Who makes the call | Whose account | What leaves our side |
| --- | --- | --- | --- |
| `list_open_invoices` | The host | The person who started the run, or the worker's service identity | Every open document of that company goes to the model provider |
| `get_invoice` | The host | The same | One document |
| `get_purchase_order` | The host | The same | One order, with agreed prices |
| `get_goods_receipt` | The host | The same | The deliveries for one order |
| `propose_ready_to_pay` | The host, after a manager's yes | None: the `Desk` store | The model's own proposal, and the manager's answer goes back to the model |
