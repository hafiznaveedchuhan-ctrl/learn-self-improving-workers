# Architecture

> **Draft by Claude, not yet confirmed by me.** The bootcamp asks me to draw this myself before Claude builds. I will check it, correct it and remove this note.

```mermaid
flowchart LR
  person[Person at the command line] -- "--company" --> worker[worker/ the loop, budget, retries, trace]
  worker -- "client id and secret" --> auth[connector/ sign-in, D1]
  auth -- "token for one company" --> worker
  worker -- "prompt and results" --> model[Model API]
  worker -. "route client: MCP calls" .-> mcp[connector/ MCP server, four read-only tools]
  model -. "route remote: MCP calls with the worker's token" .-> mcp
  mcp -- "forTenant(company from the token)" --> neon[(Postgres on Neon, forced row-level security)]
```

## Where a run's company comes from

The person names it on the command line. That picks one client id and secret. The connector looks the client up in its own `service_identity` table on every request, and that row names the company. Nothing the model writes can change it.

## Boundary rules

1. Only the connector touches the database, and only through `forTenant()` in `connector/src/tenant.ts`.
2. No tool takes a company or a user id, and an input that names one is refused.
3. The worker's identity reaches the four read-only AP tools and nothing else. People never get its scope.
4. The worker checks its budget before every request to a model, and only `worker/src/limits.ts` sets the limits.
5. Secrets and tokens never enter a prompt, a tool result, a trace or `run.md`.

## Who makes each tool call

The four rows are the same for both routes except where shown. To be checked by me against a real run's trace.

| Tool | Who makes the call | Whose account | What leaves our side |
| --- | --- | --- | --- |
| `list_open_invoices` | Route remote: the model's API. Route client: our program | The AP worker's service identity for one company | Every open document of that company goes to the model provider. Route remote: the worker's token goes there too |
| `get_invoice` | The same | The same | One document |
| `get_purchase_order` | The same | The same | One order, with agreed prices |
| `get_goods_receipt` | The same | The same | The deliveries for one order |

On route client the token stays on our side, and the budget is checked before every turn. On route remote one request holds many turns, so the budget is checked only between requests.
