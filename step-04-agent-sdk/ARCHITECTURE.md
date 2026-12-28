# Architecture

> **Draft by Claude, not yet confirmed by me.** The bootcamp asks me to own this file. I will check it, correct it and remove this note.

```mermaid
flowchart LR
  person[Person at the command line] -- "--company, approve or reject" --> worker[worker/ the loop, budget, retries, trace]
  worker -- "client id and secret" --> auth[connector/ sign-in, D1]
  auth -- "token for one company" --> worker
  worker -- "prompt and results" --> model[Model API]
  worker -- "MCP calls, for the model and for our own checks" --> mcp[connector/ MCP server, four read-only tools]
  mcp -- "forTenant(company from the token)" --> neon[(Postgres on Neon, forced row-level security)]
  worker -- "one row per approved proposal" --> csv[(approvals.csv)]
```

## Where a run's company comes from

The person names it on the command line. That picks one client id and secret. The connector looks the client up in its own `service_identity` table on every request, and that row names the company. Nothing the model writes can change it. A resumed run keeps the company it started with.

## Boundary rules

1. Only the connector touches the database, and only through `forTenant()` in `connector/src/tenant.ts`.
2. No tool takes a company or a user id, and an input that names one is refused.
3. The worker's identity reaches the four read-only AP tools and nothing else. People never get its scope.
4. The worker checks its budget before every request to a model, and only `worker/src/limits.ts` sets the limits.
5. Every tool call passes `worker/src/permissions.ts` first. What it does not know, it denies.
6. Only `worker/src/proposals.ts` writes `approvals.csv`, and only after a full match and a person's yes. Nothing here pays.
7. No triage is handed over before `worker/src/acceptance.ts` passes it.
8. Secrets and tokens never enter a prompt, a tool result, a trace, a saved run or `run.md`.

## Who makes each tool call

To be checked by me against a real run's trace. From this step our own program makes every call, because the permission check must stand in front of it, so the token stays on our side.

| Tool | Who makes the call | Whose account | What leaves our side |
| --- | --- | --- | --- |
| `list_open_invoices` | Our program | The AP worker's service identity for one company | Every open document of that company goes to the model provider |
| `get_invoice` | Our program | The same | One document |
| `get_purchase_order` | Our program | The same | One order, with agreed prices |
| `get_goods_receipt` | Our program | The same | The deliveries for one order |
| `propose_ready_to_pay` | Our program, after a person's yes | None: a local file | The model's own proposal, and the person's answer goes back to the model |
