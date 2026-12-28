# Step 03 notes: The Connector as Hands

Connector: not deployed yet
Resources: none created yet (planned: `lsiw-step-03-connector`, its D1 and Hyperdrive, Neon branch `step-03`)
Model: qwen/qwen3.8-27b on Groq (zero-cost route; the bootcamp's default is Claude)
Route: Semester edition / Fast track / On my own
Hours: in class ___ · at home ___ · total ___

## How to run it

On this computer, with no Neon and no deploy:

1. In `connector/`: `npm run dev:local`, and leave it open. It starts a seeded Postgres in memory and the connector on http://localhost:8787, and writes the worker's sign-in to `worker/.env.connector` (git-ignored).
2. In `worker/`: `npm run check:connector -- --company karachi-foods` lists what the worker can see, with no model and no cost.
3. In `worker/`: `npm run triage -- --company karachi-foods --save` makes a real run.

Tests: `npm test` and `npm run typecheck` in both folders, and `npm run check:architecture` and `npm run check:security` in `connector/`.

The worker has two routes to the connector. `--via remote` is the step's MCP connector: the model's API calls our server (Claude's MCP connector, or Groq's remote MCP tool as the free stand-in). It needs a deployed https address, and is the default there. `--via client` is our own program calling the server over MCP, which also works on localhost.

## Decisions

| Decision | Options I considered | Who decided | Why | What would change it |
| --- | --- | --- | --- | --- |
| How the tables record credits, short shipments and duplicates (design call) | A: every supplier document is a row in `supplier_invoices` as the supplier wrote it, with its form title, a positive total and a `kind` that stays `unclassified` until somebody decides; a short shipment is the difference between the order and the receipt; a duplicate is stored and left for the worker to catch. B: credits in their own table, or as negative invoices. C: a unique key on supplier and order that blocks a duplicate | Claude's working default, not yet decided by me | A loses nothing the supplier sent, and does not hide the planted problems from the worker. B needs the answer (is it a credit?) before the row is stored. C would refuse a real second invoice for a part delivery | |
| How the worker's identity gets its company | A: a `service_identity` table, read on every request. B: a company claim inside the token | Claude's working default, not yet decided by me | A can be switched off at once, and a forged claim changes nothing | |
| Who calls the connector | A: the model's API when the connector is deployed. B: always our own program | Claude's working default, not yet decided by me | A is what the step teaches. B keeps the token on our side and checks the budget on every turn, and is there with `--via client` | |

"What do we owe this supplier after credits?" in one query, once documents have a `kind`: `select sum(case kind when 'credit' then -total_paisa else total_paisa end) from supplier_invoices where supplier = $1 and status = 'open' and kind <> 'unclassified'`. Today every `kind` is `unclassified`, so the honest answer is "not known yet".

## What is checked, and what is not

- Checked: the connector's tests with both companies' tokens, the worker's tests, and the worker's sign-in and reads against the connector running on this computer.
- Not done yet: a real run with a model, either remote route against its real API, Neon, and the deployment.

## Practice

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
