// Goes through the portal as a clerk's browser does, over HTTP, with all three parts running on this computer:
//   npm run journey                                 the Karachi Foods clerk and a payment run
//   npm run journey -- manager@lahore-traders.example
//   npm run journey -- --agent-alone                a triage of every document by the agent, as in step 10
//   npm run journey -- --month-end                  the Karachi Foods manager and the month-end job
// It signs in, allows the worker to read, starts a run and shows how it ends. It answers no proposal.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";

const PORTAL = "http://localhost:8789";
const CONNECTOR = "http://localhost:8787";
const monthEnd = process.argv.includes("--month-end");
const button = monthEnd ? "/month-end" : process.argv.includes("--agent-alone") ? "/runs" : "/payment-runs";
const email = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? `${monthEnd ? "manager" : "clerk"}@karachi-foods.example`;
const password = parseEnv(readFileSync(join(import.meta.dirname, "../.env.people"), "utf8"))[email];
if (!password) throw new Error(`${email} is not in portal/.env.people.`);

/** One set of cookies for each part, as a browser would keep for two sites. */
const jars = new Map<string, Map<string, string>>([[PORTAL, new Map()], [CONNECTOR, new Map()]]);
async function visit(url: string, init: RequestInit = {}): Promise<Response> {
  const { origin } = new URL(url);
  const jar = jars.get(origin);
  if (!jar) throw new Error(`The portal sent the browser to ${origin}.`);
  const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
  const response = await fetch(url, { redirect: "manual", ...init, headers: { cookie, ...(init.method === "POST" && { origin }), ...init.headers } });
  for (const line of response.headers.getSetCookie()) {
    const [pair = ""] = line.split(";");
    jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
  }
  return response;
}
const form = (path: string, fields: Record<string, string> = {}) => visit(PORTAL + path, { method: "POST", body: new URLSearchParams(fields) });
const next = (response: Response, step: string): string => {
  const location = response.headers.get("location");
  if (!location) throw new Error(`${step}: HTTP ${response.status} and no next page.`);
  return new URL(location, PORTAL).href;
};
/** The connector answers a browser with a redirect, and a fetch like this one with the address in JSON. */
async function authorize(url: string): Promise<string> {
  const response = await visit(url);
  const to = response.headers.get("location") ?? ((await response.json()) as { url?: string }).url;
  if (!to) throw new Error(`authorize: HTTP ${response.status} and no next page.`);
  return new URL(to, CONNECTOR).href;
}
/** What the connector's own pages do: send the signed query back with the person's answer. */
async function connectorPage(page: string, path: string, body: object): Promise<string> {
  const response = await visit(CONNECTOR + "/api/auth" + path, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ ...body, oauth_query: new URL(page).search.slice(1) }) });
  const reply = (await response.json()) as { url?: string; redirect_uri?: string; message?: string };
  const to = reply.url ?? reply.redirect_uri;
  if (!to) throw new Error(`${path}: HTTP ${response.status} ${reply.message ?? "and no next page"}`);
  return new URL(to, CONNECTOR).href;
}

if (next(await form("/sign-in", { email, password }), "sign in") !== `${PORTAL}/runs`) throw new Error("The portal did not sign this person in.");
console.log(`1. ${email} is signed in to the portal.`);

let at = await authorize(next(await visit(`${PORTAL}/connect`), "connect"));
if (new URL(at).pathname !== "/sign-in") throw new Error(`The connector should ask who it is first, but went to ${new URL(at).pathname}.`);
at = await connectorPage(at, "/sign-in/email", { email, password });
if (new URL(at).pathname === "/api/auth/oauth2/authorize") at = await authorize(at);
if (new URL(at).pathname === "/consent") at = await connectorPage(at, "/oauth2/consent", { accept: true });
const done = await visit(at);
if (done.headers.get("location") !== "/runs") throw new Error(`The callback answered HTTP ${done.status}: ${(await done.text()).match(/<p>(.*?)<\/p>/)?.[1]}`);
console.log("2. The worker may read as this person. Their sign-in is in their vault.");

const run = next(await form(button), monthEnd ? `start the month-end job (first "npm run enroll" for this company)` : "start a run");
if (!run.startsWith(`${PORTAL}${button === "/payment-runs" ? button : "/runs"}/`)) throw new Error(`No run was started: the portal went to ${run}.`);
console.log(`3. A run has started: ${run}`);
for (let tries = 0; ; tries++) {
  const page = await visit(run);
  const text = (await page.text()).replace(/<style.*?<\/style>/gs, "").replace(/<\/(p|h1|h2|tr|li|pre)>/g, "\n").replace(/<[^>]+>/g, " ");
  if (!page.headers.has("refresh") || tries > (monthEnd ? 600 : 60)) {
    console.log(`4. The run's page now says:\n${text.trim()}`);
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
