import { env, exports } from "cloudflare:workers";
import { z } from "zod";
import type { Connector } from "./connector.ts";
import { MOST_EXCEPTIONS } from "./exceptions.ts";
import { sandboxFetch } from "./network.ts";
import { lineTo, modelFor } from "./on-purpose.ts";
import { JOB_NAME } from "./job-names.ts";
import { dreamerSystem, readerSystem } from "./instructions.ts";
import { nameOf, readyModel } from "./models.ts";
import { readFile } from "./reader.ts";
import { dream, type DreamSession } from "./dream.ts";
import { lookUpEvidence } from "./evidence.ts";
import { checkSet, hashOf, KINDS, parseConfig, type ConfigSet, type Kind } from "./resources.ts";
import { PURPOSES, type SessionPlan } from "./session.ts";
import { isWhole, memoryProblems, SHARED, Snapshot } from "../../shared/src/memory.ts";
import { MOST_BYTES } from "../../shared/src/file-type.ts";
import { sortDocuments } from "./settle.ts";
import { echoes } from "./transcript.ts";

export { Job } from "./job.ts";
export { Registry } from "./registry.ts";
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
    /** An eval or a trial says so here, and no dream ever reads it. */
    purpose: z.enum(PURPOSES).default("work"),
    /** The caller's own id for this session. The same id twice never starts a second session. */
    id: z.string().regex(SESSION_ID).optional(),
    /** false answers at once with the session's id, and the session goes on alone. */
    stream: z.boolean().default(true),
    budget_dollars: z.number().positive().optional(),
    /** The name of a long job. A second session with the same name goes on where the first one stopped. */
    job: z.string().regex(JOB_NAME).optional(),
    /** Decide these documents only: the ones that a payment run could not settle by code. */
    documents: z.array(z.string().min(1).max(40)).min(1).max(MOST_EXCEPTIONS).optional(),
    /** What the company's staff answered about these documents. The portal knows who wrote it, and says only that somebody did. */
    staff_answers: z.array(z.strictObject({ document: z.string().min(1).max(40), asked: z.string().max(700), said: z.string().min(1).max(500), on: z.iso.date() })).max(100).optional(),
    /** The company's published memory and Stockroom's own, each at one version. Without them the session works without memory. */
    memory: z.array(Snapshot).max(2).default([]),
  }),
  z.strictObject({ probe_url: z.url(), budget_dollars: z.number().positive().optional() }),
]);
const Answers = z.strictObject({ stream: z.boolean().default(true), approve: z.array(z.string()).default([]), reject: z.array(z.string()).default([]), because: z.string().max(300).default("") });
const Feedback = z.strictObject({ after: z.int().positive(), stream: z.boolean().default(true) });
const Company = { org_id: z.string().min(1).max(100), vault_id: z.string().regex(VAULT_ID) };
const Lookup = z.strictObject({ ...Company, invoice_id: z.string().min(1).max(40) });
const Documents = z.array(z.string().min(1).max(40)).min(1).max(1000);
const Matching = z.strictObject({ ...Company, documents: Documents.optional() });
const NewReading = z.strictObject({
  org_id: z.string().min(1).max(100),
  company_name: z.string().min(1).max(100),
  /** The file, in base64. */
  bytes: z.string().min(1).max(Math.ceil(MOST_BYTES / 3) * 4),
  budget_dollars: z.number().positive().optional(),
});
const document = z.string().min(1).max(40);
const NewDream = z.strictObject({
  org_id: z.string().min(1).max(100),
  company_name: z.string().min(1).max(100),
  /** The sessions that the portal has selected, and what each was started for. */
  sessions: z.array(z.strictObject({ id: z.string().regex(SESSION_ID), work: z.string().min(1).max(300), day: z.iso.date() })).min(1).max(100),
  flags: z.array(z.strictObject({ session: z.string().regex(SESSION_ID), document, kind: z.enum(["missing", "wrong"]), page: z.string().nullable(), what: z.string().max(400) })).max(500),
  /** What people of the company answered or corrected, from its case record. It never says who they are. */
  people: z.array(z.strictObject({ document, said: z.string().min(1).max(600) })).max(500),
  memory: z.array(Snapshot).max(2),
  budget_dollars: z.number().positive().optional(),
});
/** One candidate whose evidence is looked up again. `words` is everything that it says. */
const NewEvidence = NewDream.pick({ org_id: true, company_name: true, sessions: true, people: true }).extend({
  words: z.string().min(1).max(5_000),
  evidence: z.array(z.strictObject({ session: z.string().regex(SESSION_ID), line: z.int().positive(), quote: z.string().min(1).max(400) })).min(1).max(30),
}).strict();
const Change = z.strictObject({ config: z.unknown(), expected_version: z.int().min(0) });
const Versions = z.strictObject({ agent: z.int().positive(), environment: z.int().positive(), policies: z.int().positive() });
const NewCanary = z.strictObject({ org_ids: z.array(z.string().min(1).max(100)).min(1).max(100), versions: Versions });
const GoLive = z.strictObject({ versions: Versions, expected: Versions.partial() });
const registry = () => exports.Registry.getByName("live");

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

/** Why this memory can't be mounted here. The portal has checked it too, and the host does not take its word for whose memory it is. */
async function whyNotMounted(memory: Snapshot[], orgId: string): Promise<string | undefined> {
  if (new Set(memory.map((m) => m.owner)).size !== memory.length || memory.some((m) => m.owner !== orgId && m.owner !== SHARED)) return "A session gets its own company's memory and the shared layer, each once.";
  for (const snapshot of memory) if (!(await isWhole(snapshot)) || memoryProblems(snapshot.files).length > 0) return `The memory of ${snapshot.owner}, version ${snapshot.version}, is not what was published.`;
  return undefined;
}

async function startSession(request: Request): Promise<Response> {
  const wanted = await bodyOf(request, NewSession);
  // A canary company runs the release that is being tried. Every other one runs what is live.
  const { agent, environment, policies } = await registry().listFor("org_id" in wanted ? wanted.org_id : "none");
  if (!agent || !environment || !policies) return problem(409, "Apply the agent, the environment and the policies first.");
  const config: ConfigSet = {
    agent: parseConfig("agent", agent.config),
    environment: parseConfig("environment", environment.config),
    policies: parseConfig("policies", policies.config),
  };
  checkSet(config);
  const job = "job" in wanted ? wanted.job : undefined;
  const documents = "documents" in wanted ? wanted.documents : undefined;
  if (job && documents) return problem(400, "A month-end job finds its documents itself.");
  const answers = "staff_answers" in wanted ? wanted.staff_answers : undefined;
  if (answers?.some((a) => !documents?.includes(a.document))) return problem(400, "An answer is about a document of its session.");
  const most = job ? config.policies.month_end_budget : config.policies.session_budget;
  const vaultId = "vault_id" in wanted ? wanted.vault_id : undefined;
  const vault = vaultId ? await exports.Vault.getByName(vaultId).info() : undefined;
  // One session, one owner, one company: the vault must be this company's.
  if ("org_id" in wanted && vault?.org_id !== wanted.org_id) return problem(403, "This vault is not this company's.");
  const memory = "memory" in wanted ? wanted.memory : [];
  const unfit = "org_id" in wanted ? await whyNotMounted(memory, wanted.org_id) : undefined;
  if (unfit) return problem(403, unfit);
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
    purpose: "purpose" in wanted ? wanted.purpose : "eval",
    trigger: "trigger" in wanted ? wanted.trigger : "network test, by hand",
    ...(job && { job }),
    ...(documents && { documents: [...new Set(documents)] }),
    ...(answers && answers.length > 0 && { answers }),
    ...("probe_url" in wanted && { probeUrl: wanted.probe_url }),
  };
  return answerWith(await exports.Session.getByName(id).start(plan, memory), "stream" in wanted ? wanted.stream : true);
}

/** Without a stream, the caller gets the id and reads the events later. The session does not need a listener. */
async function answerWith(response: Response, stream: boolean): Promise<Response> {
  if (stream || !response.ok) return response;
  await response.body?.cancel();
  return Response.json({ id: response.headers.get("x-session-id") }, { status: 202 });
}

/** Reads one company's records with its own vault, for the product's code. No model is asked, and no session starts. */
async function withRecords({ org_id, vault_id }: { org_id: string; vault_id: string }, use: (connector: Connector) => Promise<Response>): Promise<Response> {
  const { agent, environment } = await registry().listFor(org_id);
  if (!agent || !environment) return problem(409, "Apply the agent, the environment and the policies first.");
  if ((await exports.Vault.getByName(vault_id).info())?.org_id !== org_id) return problem(403, "This vault is not this company's.");
  let connector: Connector | undefined;
  try {
    connector = await connectWithVault(vault_id, org_id, agent.config.mcp_server.url, sandboxFetch(environment.config.network.allowed_hosts, () => {}, lineTo(org_id)));
    return await use(connector);
  } catch (error) {
    // 424: somebody must sign in again. A second try does not help.
    return error instanceof CredentialEnded ? problem(424, error.message) : problem(502, "The records could not be read.");
  } finally {
    await connector?.close().catch(() => {});
  }
}

/** Is this document really in the company's records, and what does it hold? Answers with a hash of it, not with the document. */
async function lookUp(request: Request): Promise<Response> {
  const wanted = await bodyOf(request, Lookup);
  return withRecords(wanted, async (connector) => {
    const found = await connector.document(wanted.invoice_id);
    if (!found) return problem(404, "This company has no such document.");
    // Paying a document does not make it another document, and neither does one that arrives beside it.
    const { status, same_order: _, ...content } = found;
    return Response.json({ status, content_hash: await hashOf(content) });
  });
}

/** A payment run's first step: the exact matches, by code, and the numbers of everything else. It writes nothing. */
async function sortByCode(request: Request): Promise<Response> {
  const wanted = await bodyOf(request, Matching);
  return withRecords(wanted, async ({ records }) => Response.json(await sortDocuments(records, wanted.documents)));
}

/** Reads one invoice file for the product's code. It gets no vault, so it can't reach a company's records. The answer names what it cost, also when it failed. */
async function readOne(request: Request): Promise<Response> {
  const wanted = await bodyOf(request, NewReading);
  const { agent, policies } = await registry().listFor(wanted.org_id);
  if (!agent || !policies) return problem(409, "Apply the agent, the environment and the policies first.");
  const [config, { reading_budget: most }] = [parseConfig("agent", agent.config), parseConfig("policies", policies.config)];
  let bytes: Uint8Array;
  try {
    bytes = (Uint8Array as unknown as { fromBase64(text: string): Uint8Array }).fromBase64(wanted.bytes);
  } catch {
    return problem(400, "The file is not in base64.");
  }
  const { call, costOf } = readyModel(config.models.reader, env.MODEL_API_KEY, env.FAKE_MODEL_URL);
  const read = await readFile({
    call: modelFor(wanted.org_id, call),
    costOf,
    bytes,
    system: readerSystem(config, wanted.company_name),
    limits: { ...most, dollars: Math.min(most.dollars, wanted.budget_dollars ?? most.dollars) },
  });
  return Response.json({ ...read, model: env.FAKE_MODEL_URL ? "stand-in, not a model" : nameOf(config.models.reader), versions: { agent: agent.version, policies: policies.version } });
}

/**
 * The finished sessions of one company as lines, for a dream or for its evidence. The host looks at each session itself:
 * one of another company or of an eval ends the request.
 */
async function transcriptsOf({ org_id, sessions: wanted, people }: Pick<z.infer<typeof NewDream>, "org_id" | "sessions" | "people">): Promise<DreamSession[] | Response> {
  const sessions: DreamSession[] = [];
  for (const { id, work, day } of wanted) {
    const found = await exports.Session.getByName(id).transcript();
    if (!found) continue; // It never started, or it is open again.
    if (found.org_id !== org_id) return problem(403, "A dream reads the sessions of one company only.");
    if (found.purpose !== "work") return problem(403, "A dream reads no session of an eval.");
    const { transcript } = found;
    const about = new Set(transcript.lines.flatMap((l) => l.document ?? []));
    // A person who only passes on a supplier's note adds nothing of their own.
    const said = people.filter((p) => about.has(p.document)).map((p, i) => ({ line: transcript.lines.length + i + 1, from: transcript.notes.some((n) => echoes(p.said, n.text)) ? ("supplier" as const) : ("person" as const), document: p.document, text: p.said }));
    sessions.push({ id, work, day, transcript: { ...transcript, lines: [...transcript.lines, ...said] } });
  }
  return sessions.length > 0 ? sessions : problem(404, "The host knows none of these sessions.");
}

/** Looks one candidate's evidence up again. No model is asked, so it costs nothing. */
async function evidenceOnce(request: Request): Promise<Response> {
  const wanted = await bodyOf(request, NewEvidence);
  const sessions = await transcriptsOf(wanted);
  return sessions instanceof Response ? sessions : Response.json(lookUpEvidence(wanted.words, wanted.evidence, wanted.company_name, sessions));
}

/** One dream over one company's finished sessions. The answer is a list of proposals. The host stores none of them. */
async function dreamOnce(request: Request): Promise<Response> {
  const wanted = await bodyOf(request, NewDream);
  const { agent, policies } = await registry().listFor(wanted.org_id);
  if (!agent || !policies) return problem(409, "Apply the agent, the environment and the policies first.");
  const unfit = await whyNotMounted(wanted.memory, wanted.org_id);
  if (unfit) return problem(403, unfit);
  const sessions = await transcriptsOf(wanted);
  if (sessions instanceof Response) return sessions;
  const [config, { dream_budget: most, candidates_per_dream }] = [parseConfig("agent", agent.config), parseConfig("policies", policies.config)];
  const { call, costOf } = readyModel(config.models.dreamer, env.MODEL_API_KEY, env.FAKE_MODEL_URL);
  const done = await dream({
    system: dreamerSystem(config, wanted.company_name),
    company: wanted.company_name,
    sessions,
    flags: wanted.flags,
    memory: wanted.memory,
    limits: { ...most, dollars: Math.min(most.dollars, wanted.budget_dollars ?? most.dollars) },
    most: candidates_per_dream,
    callModel: modelFor(wanted.org_id, call),
    costOf,
  });
  return Response.json({ ...done, read: sessions.map((s) => s.id), model: env.FAKE_MODEL_URL ? "stand-in, not a model" : nameOf(config.models.dreamer), versions: { agent: agent.version, policies: policies.version } });
}

async function route(request: Request): Promise<Response> {
  const [version, area, id, action, ...rest] = new URL(request.url).pathname.split("/").slice(1);
  const at = `${request.method} ${area}${id ? "/:id" : ""}${action ? `/${action}` : ""}`;
  if (version !== "v1" || rest.length > 0) return problem(404, "Not found.");
  switch (at) {
    case "GET resources":
      return Response.json(await registry().list());
    case "PUT resources/:id": {
      if (!(KINDS as readonly string[]).includes(id!)) return problem(404, "Not found.");
      const { config, expected_version } = await bodyOf(request, Change);
      const checked = parseConfig(id as Kind, config);
      const next = await registry().put(id as Kind, checked, expected_version);
      return next ? Response.json(next) : problem(409, `The live ${id} is no longer version ${expected_version}, or a canary is on.`);
    }
    // A release: new versions are stored, given to the canary companies, and then made live for all. A rollback is the last step with old versions.
    case "POST versions/:id": {
      if (!(KINDS as readonly string[]).includes(id!)) return problem(404, "Not found.");
      const { config } = await bodyOf(request, z.strictObject({ config: z.unknown() }));
      return Response.json(await registry().add(id as Kind, parseConfig(id as Kind, config)));
    }
    case "GET canary":
      return Response.json(await registry().canary());
    case "PUT canary": {
      const { org_ids, versions } = await bodyOf(request, NewCanary);
      const why = await registry().startCanary([...new Set(org_ids)], versions);
      return why ? problem(409, why) : Response.json(await registry().canary());
    }
    case "DELETE canary":
      await registry().endCanary();
      return new Response(null, { status: 204 });
    case "PUT live": {
      const { versions, expected } = await bodyOf(request, GoLive);
      const why = await registry().goLive(versions, expected);
      return why ? problem(409, why) : Response.json(await registry().list());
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
    case "POST matches":
      return sortByCode(request);
    case "POST readings":
      return readOne(request);
    case "POST dreams":
      return dreamOnce(request);
    case "POST evidence":
      return evidenceOnce(request);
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
