import { env } from "cloudflare:workers";
import { z } from "zod";
import { Checked, type EvidenceLine } from "../../shared/src/candidate.ts";
import { SOURCES } from "../../shared/src/promotion-rules.ts";
import { Evidence } from "../../shared/src/finding.ts";
import { MOST_DAYS, WAITS_FOR } from "../../shared/src/follow-ups.ts";
import { MemoryVersion, type Snapshot } from "../../shared/src/memory.ts";
import { Reading } from "../../shared/src/extracted.ts";
import { Match, TriageResult } from "../../shared/src/triage-result.ts";
import type { Who } from "./auth.ts";
import { DREAM_WAIT_SECONDS } from "./config.ts";
import type { Actor } from "./db.ts";
import type { StaffAnswer } from "./questions.ts";

// The portal's calls to the agent host, with the product's own identity. The key is used here and nowhere else.

/** Another part of the system, the agent host or the action layer, refused a call or did not answer. */
export class HostError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call(method: string, path: string, body?: unknown, seconds = 20): Promise<unknown> {
  const response = await fetch(`${env.AGENT_HOST_URL}/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${env.OPERATOR_KEY}`, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    redirect: "manual",
    signal: AbortSignal.timeout(seconds * 1000),
  }).catch(() => undefined);
  if (!response) throw new HostError(503, "The agent host did not answer.");
  const reply: unknown = await response.json().catch(() => undefined);
  if (response.ok) return reply;
  const reason = z.object({ error: z.string() }).safeParse(reply);
  throw new HostError(response.status, reason.success ? reason.data.error : `The agent host answered HTTP ${response.status}.`);
}

export interface PersonCredential {
  access_token: string;
  expires_at: number;
  refresh_token: string;
}
const Id = z.object({ id: z.string().min(1) });

/** Puts a person's sign-in in their vault, or in a new one. Returns the vault's id. */
export async function storeSignIn(who: Who, credential: PersonCredential, endsAt: Date, oldVault?: string): Promise<string> {
  const vault = {
    org_id: who.orgId,
    owner: who.userId,
    ends_at: endsAt.toISOString(),
    credential: { type: "refresh_token", client_id: env.CONNECTOR_CLIENT_ID, client_secret: env.CONNECTOR_CLIENT_SECRET, ...credential },
  };
  if (oldVault) {
    try {
      return Id.parse(await call("PUT", `vaults/${oldVault}`, vault)).id;
    } catch (error) {
      if (!(error instanceof HostError && error.status === 404)) throw error;
    }
  }
  return Id.parse(await call("POST", "vaults", vault)).id;
}

const VaultInfo = z.object({ org_id: z.string(), owner: z.string(), ends_at: z.string(), ended: z.string().optional() });
/** True while the vault is this person's and its sign-in can still be used. */
export async function vaultWorks(who: Actor, vaultId: string): Promise<boolean> {
  try {
    const info = VaultInfo.parse(await call("GET", `vaults/${vaultId}`));
    return info.org_id === who.orgId && info.owner === who.userId && !info.ended && Date.parse(info.ends_at) > Date.now();
  } catch (error) {
    if (error instanceof HostError && error.status === 404) return false;
    throw error;
  }
}

/** Starts one session with the id that we choose. Asking twice with the same id starts it once. It may cost `dollars`, or less when the policy says so. With `job` it goes on with that long job, and with `documents` it decides only those, with what the staff has answered about them. `memory` is what it reads of it, from beginning to end. */
export async function startSession(sessionId: string, orgId: string, company: string, vaultId: string, trigger: string, dollars: number, memory: Snapshot[], { job, documents, answers = [] }: { job?: string; documents?: string[]; answers?: StaffAnswer[] } = {}): Promise<void> {
  try {
    await call("POST", "sessions", { id: sessionId, org_id: orgId, company_name: company, vault_id: vaultId, trigger, budget_dollars: dollars, memory, stream: false, ...(job && { job }), ...(documents && { documents }), ...(answers.length > 0 && { staff_answers: answers }) });
  } catch (error) {
    if (!(error instanceof HostError && error.status === 409)) throw error;
    // Either this session runs already, which is fine, or the host is not ready.
    await readSession(sessionId).catch(() => Promise.reject(error));
  }
}

const Looked = z.object({ status: z.string(), content_hash: z.string().min(1) });
/** Reads a document in the company's own records, with the company's own vault. Undefined when it has none with this number. */
export async function lookUpInvoice(orgId: string, vaultId: string, invoiceId: string): Promise<z.infer<typeof Looked> | undefined> {
  try {
    return Looked.parse(await call("POST", "lookups", { org_id: orgId, vault_id: vaultId, invoice_id: invoiceId }));
  } catch (error) {
    if (error instanceof HostError && error.status === 404) return undefined;
    throw error;
  }
}

export const Credit = z.object({ id: z.string(), form: z.string(), total: z.number() });
export type Credit = z.infer<typeof Credit>;
const Refused = z.array(z.object({ document: z.string(), why: z.string() }));
const SortedDocuments = z.object({ matches: z.array(z.object({ document: z.string(), supplier: z.string(), rule: z.string().min(1), result: Match, credits: z.array(Credit) })), exceptions: Refused });
export type SortedDocuments = z.infer<typeof SortedDocuments>;
/** The company's exact matches, found by the host's code with the company's own vault, and everything else. No model is asked. */
export const matchByCode = async (orgId: string, vaultId: string, documents?: string[]): Promise<SortedDocuments> =>
  SortedDocuments.parse(await call("POST", "matches", { org_id: orgId, vault_id: vaultId, ...(documents && { documents }) }, 120));

const Read = z.intersection(
  z.union([z.object({ reading: Reading }), z.object({ failed: z.string(), again: z.boolean() })]),
  z.object({ dollars: z.number().min(0), turns: z.int().min(0), input_tokens: z.int().min(0), output_tokens: z.int().min(0), model: z.string(), versions: z.object({ agent: z.number(), policies: z.number() }) }),
);
/** Has one invoice file read. The host gets the bytes and no vault: a reader needs no records. */
export const readInvoice = async (orgId: string, company: string, bytes: Uint8Array, dollars: number): Promise<z.infer<typeof Read>> =>
  Read.parse(await call("POST", "readings", { org_id: orgId, company_name: company, bytes: bytes.toBase64(), budget_dollars: dollars }, 150));

const Dreamt = z.object({
  candidates: z.array(Checked).max(100),
  refused: z.int().min(0),
  stop: z.object({ reason: z.string(), detail: z.string() }),
  dollars: z.number().min(0),
  turns: z.int().min(0),
  input_tokens: z.int().min(0),
  output_tokens: z.int().min(0),
  events: z.array(z.looseObject({ seq: z.int(), type: z.string() })),
  /** The sessions that it had in front of it. */
  read: z.array(z.string()),
  model: z.string(),
  versions: z.object({ agent: z.number(), policies: z.number() }),
});
export type Dreamt = z.infer<typeof Dreamt>;
export interface NewDream {
  sessions: { id: string; work: string; day: string }[];
  flags: { session: string; document: string; kind: string; page: string | null; what: string }[];
  people: { document: string; said: string }[];
  memory: Snapshot[];
}
/** One dream over one company's finished sessions. The host answers with proposals, and stores none. */
export const dreamAt = async (orgId: string, company: string, { sessions, flags, people, memory }: NewDream, dollars: number): Promise<Dreamt> =>
  Dreamt.parse(await call("POST", "dreams", { org_id: orgId, company_name: company, sessions, flags, people, memory, budget_dollars: dollars }, DREAM_WAIT_SECONDS));

const LookedUp = z.object({
  lines: z.array(z.object({ session: z.string(), line: z.int(), document: z.string().nullable(), source: z.enum(SOURCES) })),
  /** Cited lines that no session has now, or that say something else. */
  gone: z.int().min(0),
  outside_text: z.boolean(),
  supplier_says_it: z.boolean(),
  /** Names of this company, its suppliers or its documents in the words. */
  names: z.array(z.string()),
});
export type LookedUp = z.infer<typeof LookedUp>;
/** Looks the cited lines up again in the sessions themselves. No model is asked. The sessions and the people's words must be those of the dream, or the line numbers differ. */
export async function evidenceAt(orgId: string, company: string, { sessions, people }: Pick<NewDream, "sessions" | "people">, words: string, evidence: readonly EvidenceLine[]): Promise<LookedUp> {
  const cited = evidence.map(({ session, line, quote }) => ({ session, line, quote }));
  try {
    return LookedUp.parse(await call("POST", "evidence", { org_id: orgId, company_name: company, sessions, people, words, evidence: cited }, 120));
  } catch (error) {
    // None of these sessions is there any more, so nothing stands behind the lesson.
    if (error instanceof HostError && error.status === 404) return { lines: [], gone: evidence.length, outside_text: true, supplier_says_it: false, names: [] };
    throw error;
  }
}

/** Sends a refused triage back to its own session. False when somebody else did it first. */
export async function sendBack(sessionId: string, after: number): Promise<boolean> {
  try {
    await call("POST", `sessions/${sessionId}/feedback`, { after, stream: false });
    return true;
  } catch (error) {
    if (error instanceof HostError && error.status === 409) return false;
    throw error;
  }
}

export async function answerSession(sessionId: string, answers: { approve: string[]; reject: string[]; because: string }): Promise<void> {
  await call("POST", `sessions/${sessionId}/answers`, { ...answers, stream: false });
}

export const Pending = z.array(z.object({ subject: z.string(), summary: z.string() }));
export type Pending = z.infer<typeof Pending>;
const spent = { dollars: z.number(), turns: z.number() };
const common = { seq: z.number(), time: z.string() };
/** Only the events and the fields that the portal shows. */
const Event = z.union([
  z.object({ ...common, type: z.literal("tool.completed"), name: z.string(), permission: z.string(), input: z.string(), error: z.string().optional(), parent: z.string().optional() }),
  z.object({ ...common, type: z.literal("model.failed"), error: z.string() }),
  z.object({ ...common, type: z.literal("session.waiting"), pending: Pending, ...spent }),
  z.object({ ...common, type: z.literal("session.ended"), stop: z.object({ reason: z.string(), detail: z.string() }), accepted: z.boolean(), sign_in_again: z.boolean().default(false), problems: z.array(z.string()), result: TriageResult.nullable(), ...spent }),
  z.object({ ...common, type: z.literal("context.cleared"), turns: z.number(), tokens_before: z.number(), tokens_after: z.number() }),
  z.object({ ...common, type: z.literal("session.started"), memory: z.array(MemoryVersion) }),
  z.object({ ...common, type: z.literal("gap.flagged"), document: z.string(), kind: z.enum(["missing", "wrong"]), page: z.string().nullable(), what: z.string(), evidence: z.array(Evidence) }),
  z.object({ ...common, type: z.literal("follow_up.set"), document: z.string(), in_days: z.int().min(1).max(MOST_DAYS), waits_for: z.enum(WAITS_FOR) }),
  z.object({ ...common, type: z.enum(["model.completed", "network.refused", "session.feedback"]) }),
]);
export type HostEvent = z.infer<typeof Event>;
const Session = z.object({ status: z.enum(["running", "waiting", "ended", "interrupted"]), events: z.array(Event), scratch: z.object({ text: z.string() }).nullable() });
export type HostSession = z.infer<typeof Session>;

export const readSession = async (sessionId: string): Promise<HostSession> => Session.parse(await call("GET", `sessions/${sessionId}`));
