// Signs in as the worker for one company and lists what it can see. No model, no cost.
//   npm run check:connector -- --company karachi-foods
import { parseArgs } from "node:util";
import { parseCompany } from "./companies.ts";
import { connectorSettings, getToken, openConnector } from "./connector.ts";

const { values } = parseArgs({ options: { company: { type: "string" } } });
const company = parseCompany(values.company);
const settings = connectorSettings(process.env, company);
const connector = await openConnector(settings.url, await getToken(settings));
console.log(`${company} at ${settings.url}`);
console.log(`Tools: ${connector.tools.map((t) => t.definition.name).join(", ")}`);
console.log(`Open documents: ${(await connector.records.openInvoices()).map((i) => i.id).join(", ")}`);
await connector.close();
