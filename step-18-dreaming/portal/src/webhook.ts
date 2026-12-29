import { z } from "zod";
import { companyOfSender } from "./companies.ts";
import { WEBHOOK_MINUTES } from "./config.ts";
import { forActor, SERVICE, type Actor } from "./db.ts";
import { HostError, lookUpInvoice } from "./host.ts";
import { cleanName, FileRefused, takeIn } from "./intake.ts";
import { queueEvent, rememberEvent } from "./queue.ts";

// POST /webhooks/invoice, signed as standardwebhooks.com describes, plus one header that names the sender.
// The signature proves the sender, the sender gives the company, and the company's own records give the facts.

const utf8 = (text: string) => new TextEncoder().encode(text);
const hmac = async (key: Uint8Array | ArrayBuffer, usage: "sign" | "verify") => crypto.subtle.importKey("raw", key as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, [usage]);
/** Every sender has their own key, so one sender can't sign as another. */
export const senderKey = async (secret: string, source: string) => crypto.subtle.sign("HMAC", await hmac(utf8(secret), "sign"), utf8(`webhook sender:${source}`));
export const signature = async (key: ArrayBuffer, id: string, time: string, body: string) => `v1,${new Uint8Array(await crypto.subtle.sign("HMAC", await hmac(key, "sign"), utf8(`${id}.${time}.${body}`))).toBase64()}`;

const Body = z.strictObject({ type: z.literal("invoice.received"), org_id: z.string().min(1).max(100), invoice_id: z.string().regex(/^[\w./-]{1,40}$/) });
/** An email, as a mail service would hand it over. It names no company: the sender's own key does that. */
const Email = z.strictObject({ type: z.literal("email.received"), subject: z.string().max(500).default(""), attachments: z.array(z.strictObject({ name: z.string().max(300), content: z.string() })).min(1).max(5) });
/** Two files of the largest size, in base64. */
const MOST_EMAIL = 14_000_000;
const say = (status: number, body: object) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

async function proved(env: Env, request: Request, body: string): Promise<{ source: string; id: string } | undefined> {
  const [source, id, time, given] = ["stockroom-source", "webhook-id", "webhook-timestamp", "webhook-signature"].map((name) => request.headers.get(name) ?? "") as [string, string, string, string];
  if (!(env.WEBHOOK_SIGNING_SECRET?.length >= 32)) throw new Error("WEBHOOK_SIGNING_SECRET is missing or too short.");
  if (!/^[\w-]{1,60}$/.test(source) || !/^[\w.-]{1,100}$/.test(id) || !/^\d{1,12}$/.test(time)) return undefined;
  if (Math.abs(Date.now() / 1000 - Number(time)) > WEBHOOK_MINUTES * 60) return undefined;
  const key = await hmac(await senderKey(env.WEBHOOK_SIGNING_SECRET, source), "verify");
  for (const one of given.split(" ").slice(0, 5)) {
    if (!one.startsWith("v1,")) continue;
    try {
      if (await crypto.subtle.verify("HMAC", key, Uint8Array.fromBase64(one.slice(3)), utf8(`${id}.${time}.${body}`))) return { source, id };
    } catch {
      // Not base64, so not a signature.
    }
  }
  return undefined;
}

export async function onInvoiceWebhook(env: Env, request: Request): Promise<Response> {
  const body = new TextDecoder().decode(await request.arrayBuffer());
  if (body.length > 10_000) return say(413, { error: "Too long." });
  const sender = await proved(env, request, body);
  if (!sender) return say(401, { error: "The signature is missing, wrong or too old." });
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {}
  const parsed = Body.safeParse(json);
  if (!parsed.success) return say(400, { error: "Send type, org_id and invoice_id, and nothing else." });
  const { org_id, invoice_id } = parsed.data;
  // The body may name a company, but only the sender's own, and it is never what we use.
  const company = await companyOfSender(sender.source);
  if (!company || company.org_id !== org_id) return say(403, { error: "This sender does not belong to that company." });

  const actor: Actor = { orgId: company.org_id, userId: SERVICE };
  const key = `invoice:${sender.id}`;
  const [seen] = await forActor(actor, (q) => q<{ request_id: string; queued_at: Date | null }>("SELECT request_id,queued_at FROM inbox_events WHERE org_id=$1 AND event_key=$2", [actor.orgId, key]));
  if (seen) {
    if (!seen.queued_at) await queueEvent(actor, key, seen.request_id);
    return say(200, { duplicate: true });
  }
  if (!company.service_vault) return say(503, { error: "This company is not ready yet. Send it again later." });
  let found: Awaited<ReturnType<typeof lookUpInvoice>>;
  try {
    found = await lookUpInvoice(company.org_id, company.service_vault, invoice_id);
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    return say(503, { error: "The records could not be read. Send it again later." });
  }
  if (!found) return say(422, { error: "The company's records have no such document." });
  if (found.status !== "open") return say(200, { ignored: `The document is ${found.status}.` });
  const requestId = crypto.randomUUID();
  const added = await rememberEvent(actor, { key, trigger: `webhook, invoice ${invoice_id}`, requestId, invoice: invoice_id, contentHash: found.content_hash });
  if (!added) return say(200, { duplicate: true });
  await queueEvent(actor, key, requestId);
  return say(202, { accepted: true, request_id: requestId });
}

/** POST /webhooks/email: the attachments of an email to the company's invoice address. Nothing else of the email is kept or read by a model. */
export async function onEmailWebhook(env: Env, request: Request): Promise<Response> {
  if (Number(request.headers.get("content-length") ?? 0) > MOST_EMAIL) return say(413, { error: "Too long." });
  const body = new TextDecoder().decode(await request.arrayBuffer());
  if (body.length > MOST_EMAIL) return say(413, { error: "Too long." });
  const sender = await proved(env, request, body);
  if (!sender) return say(401, { error: "The signature is missing, wrong or too old." });
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {}
  const parsed = Email.safeParse(json);
  if (!parsed.success) return say(400, { error: "Send type, subject and attachments, and nothing else." });
  const company = await companyOfSender(sender.source);
  if (!company) return say(403, { error: "This sender belongs to no company." });
  if (!company.service_vault) return say(503, { error: "This company is not ready yet. Send it again later." });
  const files = [];
  for (const { name, content } of parsed.data.attachments) {
    try {
      const { added } = await takeIn({ orgId: company.org_id, userId: SERVICE }, { name, bytes: decoded(content), source: "email", sentBy: sender.source });
      files.push({ name: cleanName(name), taken: added, ...(!added && { why: "This file is here already." }) });
    } catch (error) {
      if (!(error instanceof FileRefused)) throw error;
      files.push({ name: cleanName(name), taken: false, why: error.message });
    }
  }
  return say(files.some((f) => f.taken) ? 202 : 200, { files });
}
function decoded(content: string): Uint8Array {
  try {
    return Uint8Array.fromBase64(content);
  } catch {
    throw new FileRefused("This attachment is not in base64.");
  }
}
