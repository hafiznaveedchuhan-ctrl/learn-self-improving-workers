// Sends one signed webhook to the portal on this computer, as a company's invoice mailbox would.
//   npm run webhook -- karachi-foods KF-501
//   npm run webhook -- karachi-foods KF-501 --id evt_1                 send it twice to see the duplicate
//   npm run webhook -- karachi-foods LT-502 --claims lahore-traders    a company that this sender does not belong to
//   npm run webhook -- karachi-foods --file invoice.pdf                   an email with this file (--file again for more)
//   npm run webhook -- karachi-foods KF-501 --forge                    a wrong signature
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs, parseEnv } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { id: { type: "string", default: `evt_${randomUUID()}` }, claims: { type: "string" }, forge: { type: "boolean", default: false }, file: { type: "string", multiple: true } } });
const [company, invoice_id] = positionals;
if (!company || Boolean(invoice_id) === Boolean(values.file)) throw new Error("Give a company, and a document number or --file, such as: karachi-foods KF-501");
if (values.file && values.claims) throw new Error("An email names no company, so --claims has no use with --file.");
const { WEBHOOK_SIGNING_SECRET } = parseEnv(readFileSync(join(import.meta.dirname, "../.dev.vars"), "utf8"));
if (!WEBHOOK_SIGNING_SECRET) throw new Error('No signing secret yet. Start the portal once with "npm run dev".');

const source = `${company}-mail`;
const body = JSON.stringify(
  values.file
    ? { type: "email.received", subject: "Invoice", attachments: values.file.map((path) => ({ name: basename(path), content: readFileSync(path).toString("base64") })) }
    : { type: "invoice.received", org_id: "org_" + (values.claims ?? company).replaceAll("-", "_"), invoice_id },
);
const time = String(Math.floor(Date.now() / 1000));
const key = createHmac("sha256", values.forge ? "not the secret" : WEBHOOK_SIGNING_SECRET).update(`webhook sender:${source}`).digest();
const signature = createHmac("sha256", key).update(`${values.id}.${time}.${body}`).digest("base64");
const response = await fetch(`http://localhost:8789/webhooks/${values.file ? "email" : "invoice"}`, {
  method: "POST",
  headers: { "content-type": "application/json", "stockroom-source": source, "webhook-id": values.id, "webhook-timestamp": time, "webhook-signature": `v1,${signature}` },
  body,
});
console.log(`HTTP ${response.status} ${await response.text()}`);
