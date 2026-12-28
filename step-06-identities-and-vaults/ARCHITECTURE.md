# Architecture

> **Draft by Claude, not yet confirmed by me.** The bootcamp asks me to own this file. I will check it, correct it and remove this note.

```mermaid
flowchart LR
  clerk[Clerk or manager in a browser] -- "sign-in, start, answers" --> portal[portal/ the product's pages]
  portal -- "who is this, which company, which role" --> d1[(D1: people, companies, members)]
  portal -- "portal_runtime, one person's rows" --> pgp[(Postgres, schema portal: vault ids and runs)]
  clerk -- "sign-in and consent, once" --> auth[connector/ sign-in]
  auth --> d1
  auth -- "that person's token" --> portal
  portal -- "operator key: vault, session, answers" --> host[agent/ the host: loop, budget, permissions, events]
  host --> vault[(Vault: one sign-in for one owner at one company, encrypted)]
  host -- "prompt and results, model key" --> model[Model API]
  host -- "through the one open door, with the vault's token" --> mcp[connector/ MCP server, four read-only tools]
  mcp -- "forTenant(), company from the token" --> pgi[(Postgres, schema inventory, forced row-level security)]
  host -- "one row per approved proposal" --> desk[(Desk, one store per company)]
  files[agent.yaml, environment.yaml, policies.yaml] -- "apply, after a yes" --> host
```

An operator can still start a session from the command line with `agent/scripts/start-session.ts`. It uses the worker's own identity.

## Three identities

| Identity | What it reaches | What it never reaches | Where its credential is |
| --- | --- | --- | --- |
| The product (the portal) | The agent host's API, its own `portal` schema, the list of members, its OAuth client | Supplier documents; a person's data without their consent | `OPERATOR_KEY` and the client's secret, as Worker secrets |
| The worker (one service identity per company) | The four read-only AP tools, for one company | Another company, any other tool, any write | A vault with the owner `service`, for one day |
| A person | The same four tools, as themselves, at their own company | Another company; any other tool through this connection | A vault for that person and company, for 7 days |

The operator key is strong: whoever holds it can start a session with any vault whose id they know. That is why only `portal/src/host.ts` uses it, and why no page shows a vault's id.

## Where a run's company comes from

The portal reads the person from its session cookie, and their company and role from the `member` table, again on every request. It looks up that person's vault and starts the session with exactly that one. A request that names a company, a person or a vault is refused. The host checks that the vault is the company's, and that the company in the vault's token is the same. The connector reads the company from the token and checks the membership again on every call.

An account that belongs to no company, or to more than one, can't use the portal yet.

## When a stored sign-in ends

Default, not yet decided by me: it lives 7 days (`portal/src/config.ts`), and the host renews its token while it lives. When its time is up, or when the connector refuses to renew it because the person has left, the run stops, nothing is handed over, and the clerk's page says "Sign in again". A run that stopped is not resumed: the clerk starts a new one.

## Boundary rules

1. Each part takes its own Postgres role for each transaction: `inventory_runtime` in `connector/src/tenant.ts`, `portal_runtime` in `portal/src/db.ts`. No other file talks to Postgres, and neither role reads the other's schema.
2. No tool and no request takes a company, a user or a vault id. An input that names one is refused.
3. A person sees only their own runs. A manager also sees the open proposals of their company, and only managers answer them.
4. One session has one vault. Only the server chooses it, from the signed-in person.
5. Only the host opens a vault. No API, event, page, log or database row shows what is in it.
6. Only `portal/src/auth.ts` says who a person is, and only `portal/src/host.ts` holds the operator key. `npm run check:architecture` in `portal/` checks this.
7. Only `portal/src/html.ts` makes HTML. It escapes every value, and no page runs a script.
8. The host checks the session's budget before every request to a model. Only `policies.yaml` sets the limits, and a caller can ask for less, never for more.
9. Every tool call passes `agent/src/permissions.ts` first. What `policies.yaml` does not name, it denies.
10. Only `Desk` stores proposals, one store per company, and only after a full match and a manager's yes. Nothing here pays.
11. No triage is handed over before `agent/src/acceptance.ts` passes it.
12. A session's tools reach the network only through `agent/src/network.ts`, and only the one host in `environment.yaml`. The model call is the host's own.
13. The live agent, environment and policies change only through the files and `apply`.
14. Secrets and tokens never enter a prompt, a tool result, an event, stored session state, the lock file or `run.md`.

## Who makes each tool call

To be checked by me against a real run's trace. The host makes every call, because the permission check must stand in front of it. The token goes from the vault to the connector, and never to the model provider.

| Tool | Who makes the call | Whose account | What leaves our side |
| --- | --- | --- | --- |
| `list_open_invoices` | The host | The person who started the run, or the worker's service identity | Every open document of that company goes to the model provider |
| `get_invoice` | The host | The same | One document |
| `get_purchase_order` | The host | The same | One order, with agreed prices |
| `get_goods_receipt` | The host | The same | The deliveries for one order |
| `propose_ready_to_pay` | The host, after a manager's yes | None: the `Desk` store | The model's own proposal, and the manager's answer goes back to the model |
