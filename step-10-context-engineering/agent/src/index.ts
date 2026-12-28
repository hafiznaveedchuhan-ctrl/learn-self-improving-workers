import { exports } from "cloudflare:workers";
import { z } from "zod";
import type { Connector } from "./connector.ts";
import { sandboxFetch } from "./network.ts";
import { JOB_NAME } from "./job-names.ts";
import { checkSet, hashOf, KINDS, parseConfig, type ConfigSet, type Kind } from "./resources.ts";
import type { SessionPlan } from "./session.ts";

export { Job } from "./job.ts";
export { Desk, Registry } from "./registry.ts";
export { Session } from "./session.ts";
export { Vault } from "./vault.ts";
import { CredentialEnded, NewVault } from "./vault.ts";
import { connectWithVault } from "./vault-connector.ts";

// The host's small API, in the shape of Claude Managed Agents: resources that are made once,
// and sessions that are made for one run. Only the operator's key opens it.

const problem = (status: number, error: string) => Response.json({ error }, { status });
const VAULT_ID = /^vault_[a-f0-9-]{36}$/;
const SESSION_ID = /^sess_[a-f0-9-]{36}$/;

const NewSession = z.union([
  z.strictObject({
    org_id: z.string().min(1).max(100),
    company_name: z.string().min(1).max(100),
    vault_id: z.string().regex(VAULT_ID),
    trigger: z.string().min(1).max(100).default("by hand"),
    /** The caller's own id for this session. The same id twice never starts a second session. */
    id: z.string().regex(SESSION_ID).optional(),
    /** false answers at once with the session's id, and the session goes on alone. */
    stream: z.boolean().default(true),
    budget_dollars: z.number().positive().optional(),
    /** The name of a long job. A second session with the same name goes on where the first one stopped. */
    job: z.string().regex(JOB_NAME).optional(),
  }),
  z.strictObject({ probe_url: z.url(), budget_dollars: z.number().positive().optional() }),
]);
const Answers = z.strictObject({ stream: z.boolean().default(true), approve: z.array(z.string()).default([]), reject: z.array(z.string()).default([]), because: z.string().max(300).default("") });
const Feedback = z.strictObject({ after: z.int().positive(), stream: z.boolean().default(true) });
const Lookup = z.strictObject({ org_id: z.string().min(1).max(100), vault_id: z.string().regex(VAULT_ID), invoice_id: z.string().min(1).max(40) });
const Change = z.strictObject({ config: z.unknown(), expected_version: z.int().min(0) });

async function isOperator(request: Request, env: Env): Promise<boolean> {
  const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const given = request.headers.get("authorization") ?? "";
  // Hashes have one length, so the comparison tells nothing about the key.
  return env.OPERATOR_KEY.length >= 32 && crypto.subtle.timingSafeEqual(await digest(given), await digest(`Bearer ${env.OPERATOR_KEY}`));
}

async function bodyOf<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S>> {
  const parsed = schema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) throw new BadRequest(z.prettifyError(parsed.error));
  return parsed.data;
}
class BadRequest extends Error {}

async function startSession(request: Request): Promise<Response> {
  const wanted = await bodyOf(request, NewSession);
  const live = await exports.Registry.getByName("live").list();
  const { agent, environment, policies } = live;
  if (!agent || !environment || !policies) return problem(409, "Apply the agent, the environment and the policies first.");
  const config: ConfigSet = {
    agent: parseConfig("agent", agent.config),
    environment: parseConfig("environment", environment.config),
    policies: parseConfig("policies", policies.config),
  };
  checkSet(config);
  const job = "job" in wanted ? wanted.job : undefined;
  const most = job ? config.policies.month_end_budget : config.policies.session_budget;
  const vaultId = "vault_id" in wanted ? wanted.vault_id : undefined;
  const vault = vaultId ? await exports.Vault.getByName(vaultId).info() : undefined;
  // One session, one owner, one company: the vault must be this company's.
  if ("org_id" in wanted && vault?.org_id !== wanted.org_id) return problem(403, "This vault is not this company's.");
  const id = "id" in wanted && wanted.id ? wanted.id : `sess_${crypto.randomUUID()}`;
  const versionOf = (r: { id: string; version: number }) => ({ id: r.id, version: r.version });
  const plan: SessionPlan = {
    id,
    org_id: vault?.org_id ?? "none",
    owner: vault?.owner ?? "none",
    vault_id: vaultId ?? "none",
    company_name: "company_name" in wanted ? wanted.company_name : "Stockroom",
    // A caller can ask for less than the policy allows, never for more.
    budget: { ...most, dollars: Math.min(most.dollars, wanted.budget_dollars ?? most.dollars) },
    config,
    versions: { agent: versionOf(agent), environment: versionOf(environment), policies: versionOf(policies) },
    trigger: "trigger" in wanted ? wanted.trigger : "network test, by hand",
    ...(job && { job }),
    ...("probe_url" in wanted && { probeUrl: wanted.probe_url }),
  };
  return answerWith(await exports.Session.getByName(id).start(plan), "stream" in wanted ? wanted.stream : true);
}

/** Without a stream, the caller gets the id and reads the events later. The session does not need a listener. */
async function answerWith(response: Response, stream: boolean): Promise<Response> {
  if (stream || !response.ok) return response;
  await response.body?.cancel();
  return Response.json({ id: response.headers.get("x-session-id") }, { status: 202 });
}

/** Is this document really in the company's records, and what does it hold? Answers with a hash of it, not with the document. */
async function lookUp(request: Request): Promise<Response> {
  const { org_id, vault_id, invoice_id } = await bodyOf(request, Lookup);
  const { agent, environment } = await exports.Registry.getByName("live").list();
  if (!agent || !environment) return problem(409, "Apply the agent, the environment and the policies first.");
  if ((await exports.Vault.getByName(vault_id).info())?.org_id !== org_id) return problem(403, "This vault is not this company's.");
  let connector: Connector | undefined;
  try {
    connector = await connectWithVault(vault_id, org_id, agent.config.mcp_server.url, sandboxFetch(environment.config.network.allowed_hosts, () => {}));
    const found = await connector.document(invoice_id);
    if (!found) return problem(404, "This company has no such document.");
    // Paying a document does not make it another document, and neither does one that arrives beside it.
    const { status, same_order: _, ...content } = found;
    return Response.json({ status, content_hash: await hashOf(content) });
  } catch (error) {
    return problem(502, error instanceof CredentialEnded ? error.message : "The records could not be read.");
  } finally {
    await connector?.close().catch(() => {});
  }
}

async function route(request: Request): Promise<Response> {
  const [version, area, id, action, ...rest] = new URL(request.url).pathname.split("/").slice(1);
  const at = `${request.method} ${area}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;
  if (version !== "v1" || rest.length > 0) return problem(404, "Not found.");
  switch (at) {
    case "GET resources":
      return Response.json(await exports.Registry.getByName("live").list());
    case "PUT resources/:id": {
      if (!(KINDS as readonly string[]).includes(id!)) return problem(404, "Not found.");
      const { config, expected_version } = await bodyOf(request, Change);
      const checked = parseConfig(id as Kind, config);
      const next = await exports.Registry.getByName("live").put(id as Kind, checked, expected_version);
      return next ? Response.json(next) : problem(409, `The live ${id} is no longer version ${expected_version}.`);
    }
    case "POST vaults": {
      const vaultId = `vault_${crypto.randomUUID()}`;
      const info = await exports.Vault.getByName(vaultId).put(vaultId, await bodyOf(request, NewVault));
      return Response.json({ id: vaultId, ...info });
    }
    case "GET vaults/:id":
    case "PUT vaults/:id":
    case "DELETE vaults/:id": {
      const vault = VAULT_ID.test(id!) ? exports.Vault.getByName(id!) : undefined;
      if (!vault || !(await vault.info())) return problem(404, "There is no such vault.");
      if (request.method === "DELETE") {
        await vault.remove();
        return new Response(null, { status: 204 });
      }
      const info = request.method === "PUT" ? await vault.put(id!, await bodyOf(request, NewVault)) : await vault.info();
      return info ? Response.json({ id, ...info }) : problem(409, "A vault never moves to another person or company.");
    }
    case "POST lookups":
      return lookUp(request);
    case "POST sessions":
      return startSession(request);
    case "GET sessions/:id":
    case "POST sessions/:id/answers":
    case "POST sessions/:id/feedback": {
      if (!SESSION_ID.test(id!)) return problem(404, "There is no such session.");
      const session = exports.Session.getByName(id!);
      if (action === "feedback") {
        const { stream, after } = await bodyOf(request, Feedback);
        return answerWith(await session.feedback(after), stream);
      }
      if (action) {
        const { stream, ...answers } = await bodyOf(request, Answers);
        return answerWith(await session.answer(answers), stream);
      }
      const found = await session.read();
      return found ? Response.json(found) : problem(404, "There is no such session.");
    }
    default:
      return problem(404, "Not found.");
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    if (!(await isOperator(request, env))) return problem(401, "The operator's key is missing or wrong.");
    try {
      return await route(request);
    } catch (error) {
      // Our own checks name what is wrong with the request. They hold no secret.
      return problem(400, error instanceof Error ? error.message : "Bad request.");
    }
  },
} satisfies ExportedHandler<Env>;
