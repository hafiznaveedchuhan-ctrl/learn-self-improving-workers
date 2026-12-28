# Architecture

> **Draft by Claude, not yet confirmed by me.** The bootcamp asks me to own this file. I will check it, correct it and remove this note.

```mermaid
flowchart LR
  person[Person at the command line] -- "--company, approve or reject" --> script[agent/scripts start-session]
  person -- "yes to a plan" --> apply[agent/scripts apply]
  files[agent.yaml, environment.yaml, policies.yaml] --> apply
  script -- "client id and secret" --> auth[connector/ sign-in, D1]
  auth -- "token for one company" --> script
  apply -- "operator key, new versions" --> host
  script -- "operator key, company, token, budget" --> host[agent/src the host: loop, budget, permissions, events]
  host -- "events" --> script
  host -- "prompt and results, model key" --> model[Model API]
  host -- "through the one open door, with the token" --> mcp[connector/ MCP server, four read-only tools]
  mcp -- "forTenant(company from the token)" --> neon[(Postgres on Neon, forced row-level security)]
  host -- "one row per approved proposal" --> desk[(Desk, one store per company)]
```

`worker/` is step 4's local worker, kept only for comparison. The host shares no code with it.

## Where a run's company comes from

The person names it to `start-session`. That picks one client id and secret, and the token they buy. The host checks that the token belongs to the named company before the model hears anything. The connector looks the client up in its own `service_identity` table on every request, and that row names the company. Nothing the model writes can change it. A resumed session keeps the company it started with, and needs a fresh token of that company.

## Boundary rules

1. Only the connector touches the database, and only through `forTenant()` in `connector/src/tenant.ts`.
2. No tool takes a company or a user id, and an input that names one is refused.
3. The worker's identity reaches the four read-only AP tools and nothing else. People never get its scope.
4. The host checks the session's budget before every request to a model. Only `policies.yaml` sets the limits, and a caller can ask for less, never for more.
5. Every tool call passes `agent/src/permissions.ts` first. What `policies.yaml` does not name, it denies.
6. Only `Desk` stores proposals, one store per company, and only after a full match and a person's yes. Nothing here pays.
7. No triage is handed over before `agent/src/acceptance.ts` passes it.
8. A session's tools reach the network only through `agent/src/network.ts`, and only the one host in `environment.yaml`. The model call is the host's own.
9. The live agent, environment and policies change only through the files and `apply`.
10. Secrets and tokens never enter a prompt, a tool result, an event, stored session state, the lock file or `run.md`.

## Who makes each tool call

To be checked by me against a real run's trace. The host makes every call, because the permission check must stand in front of it. The token goes from the script to the host and the connector, and never to the model provider.

| Tool | Who makes the call | Whose account | What leaves our side |
| --- | --- | --- | --- |
| `list_open_invoices` | The host | The AP worker's service identity for one company | Every open document of that company goes to the model provider |
| `get_invoice` | The host | The same | One document |
| `get_purchase_order` | The host | The same | One order, with agreed prices |
| `get_goods_receipt` | The host | The same | The deliveries for one order |
| `propose_ready_to_pay` | The host, after a person's yes | None: the `Desk` store | The model's own proposal, and the person's answer goes back to the model |
