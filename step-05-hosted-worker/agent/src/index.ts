import { exports } from "cloudflare:workers";
import { z } from "zod";
import { COMPANIES, type Company } from "./companies.ts";
import { checkSet, KINDS, parseConfig, type ConfigSet, type Kind } from "./resources.ts";
import type { SessionPlan } from "./session.ts";

export { Desk, Registry } from "./registry.ts";
export { Session } from "./session.ts";

// The host's small API, in the shape of Claude Managed Agents: resources that are made once,
// and sessions that are made for one run. Only the operator's key opens it.

const problem = (status: number, error: string) => Response.json({ error }, { status });
const SESSION_ID = /^sess_[a-f0-9-]{36}$/;

const token = z.string().min(1).max(8000);
const NewSession = z.union([
  z.strictObject({ company: z.enum(Object.keys(COMPANIES) as [Company, ...Company[]]), token, budget_dollars: z.number().positive().optional() }),
  z.strictObject({ probe_url: z.url(), budget_dollars: z.number().positive().optional() }),
]);
const Answers = z.strictObject({ token, approve: z.array(z.string()).default([]), reject: z.array(z.string()).default([]), because: z.string().max(300).default("") });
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
  const most = config.policies.session_budget;
  const id = `sess_${crypto.randomUUID()}`;
  const versionOf = (r: { id: string; version: number }) => ({ id: r.id, version: r.version });
  const plan: SessionPlan = {
    id,
    company: "company" in wanted ? wanted.company : "none",
    // A caller can ask for less than the policy allows, never for more.
    budget: { ...most, dollars: Math.min(most.dollars, wanted.budget_dollars ?? most.dollars) },
    config,
    versions: { agent: versionOf(agent), environment: versionOf(environment), policies: versionOf(policies) },
    trigger: "start-session, by hand",
    ...("probe_url" in wanted && { probeUrl: wanted.probe_url }),
  };
  return exports.Session.getByName(id).start(plan, "token" in wanted ? wanted.token : "");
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
    case "POST sessions":
      return startSession(request);
    case "GET sessions/:id":
    case "POST sessions/:id/answers": {
      if (!SESSION_ID.test(id!)) return problem(404, "There is no such session.");
      const session = exports.Session.getByName(id!);
      if (action) {
        const { token, ...answers } = await bodyOf(request, Answers);
        return session.answer(token, answers);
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
