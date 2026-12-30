import type { Evidence } from "../../shared/src/finding.ts";
import type { WaitsFor } from "../../shared/src/follow-ups.ts";
import type { MemoryVersion } from "../../shared/src/memory.ts";
import type { TriageResult } from "../../shared/src/triage-result.ts";
import type { Said } from "./actions.ts";
import type { Cleared } from "./context.ts";
import type { Stop } from "./limits.ts";
import { ModelCallError, type ModelReply } from "./model.ts";
import { withoutAddresses } from "./person-text.ts";
import type { Usage } from "./prices.ts";

/** What let a tool call run, or stopped it. "asked" is a call that waits for a person. */
export type Permission = "allowed" | "denied" | "asked" | "approved" | "rejected";

/** On an event of a subagent: the id of the worker's call that started it. */
interface Inside {
  parent?: string;
}
interface Version {
  id: string;
  version: number;
}

/** Everything a session tells the outside. No event holds a key, a token, a prompt or a tool's result. */
export type SessionEvent =
  | { type: "session.started"; part: number; org_id: string; owner: string; trigger: string; model: string; /** The subagent's. An event from before step 14 has none. */ investigator_model?: string; provider: string; agent: Version; environment: Version; policies: Version; /** What was mounted: the version of each layer, and never its text. Empty when the run works without memory. */ memory: MemoryVersion[]; budget: { turns: number; dollars: number; seconds: number } }
  | ({ type: "model.completed"; started: string; turn: number; attempt: number; request_id: string; stop_reason: string | null; dollars: number } & Usage & Inside)
  | ({ type: "model.failed"; started: string; turn: number; attempt: number; request_id?: string; status?: number; error: string } & Inside)
  | ({ type: "tool.completed"; started: string; id: string; name: string; permission: Permission; input: string; error?: string } & Inside)
  /** A gap in what the worker was told. It is an observation: nothing in the host reads it again. */
  | { type: "gap.flagged"; id: string; document: string; kind: "missing" | "wrong"; page: string | null; what: string; evidence: Evidence[] }
  /** The worker wants to look at a document again. The portal makes a timer of it. */
  | { type: "follow_up.set"; id: string; document: string; in_days: number; waits_for: WaitsFor }
  | { type: "network.refused"; host: string; why: string }
  | ({ type: "context.cleared"; turn: number } & Cleared)
  /** What a month-end job asked the action layer for at its end, all matches together. */
  | { type: "actions.asked"; counts: Partial<Record<Said["status"], number>>; refused: { document: string; why: string }[] }
  | { type: "session.feedback"; problems: string[] }
  | { type: "session.waiting"; pending: { subject: string; summary: string }[]; dollars: number; turns: number; seconds: number }
  | { type: "session.ended"; stop: Stop; accepted: boolean; sign_in_again?: true; problems: string[]; result: TriageResult | null; answer: string; dollars: number; turns: number; seconds: number };

export type StoredEvent = SessionEvent & { seq: number; time: string };
export type Emit = (event: SessionEvent) => void;

/** A person reads these on a run's page, so an address that a model or a document put there is taken out first. */
const safe = (text: string) => shorten(withoutAddresses(text));
const shorten = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}...` : text);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Turns what the loop does into events. */
export class Recorder {
  private readonly emit: Emit;
  constructor(emit: Emit) {
    this.emit = emit;
  }

  /** The recorder of a subagent. Its events go to the same session, and each names the call that started it. */
  inside(parent: string): Recorder {
    return new Recorder((event) => this.emit({ ...event, parent } as SessionEvent));
  }

  /** Old turns left the context before this turn. */
  cleared(turn: number, what: Cleared): void {
    this.emit({ type: "context.cleared", turn, ...what });
  }

  asked(said: Said[]): void {
    const counts: Partial<Record<Said["status"], number>> = {};
    for (const { status } of said) counts[status] = (counts[status] ?? 0) + 1;
    this.emit({ type: "actions.asked", counts, refused: said.filter((s) => s.status === "refused").map(({ document, why }) => ({ document, why: shorten(why) })) });
  }

  async modelCall(turn: number, attempt: number, costOf: (usage: Usage) => number, call: () => Promise<ModelReply>): Promise<ModelReply> {
    const started = new Date().toISOString();
    try {
      const reply = await call();
      const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = reply;
      this.emit({ type: "model.completed", started, turn, attempt, request_id: reply.requestId, stop_reason: reply.stopReason, dollars: costOf(reply), inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens });
      return reply;
    } catch (error) {
      const { requestId, status } = error instanceof ModelCallError ? error : { requestId: undefined, status: undefined };
      this.emit({ type: "model.failed", started, turn, attempt, error: shorten(messageOf(error)), ...(requestId && { request_id: requestId }), ...(status && { status }) });
      throw error;
    }
  }

  /** `run` reports its own failure, because a failed tool is a result and not an exception. */
  async toolCall<T>(call: { id: string; name: string; input: unknown }, permission: Permission, run: () => Promise<T>, errorOf: (result: T) => string | undefined): Promise<T> {
    const started = new Date().toISOString();
    const result = await run();
    const error = errorOf(result);
    this.emit({ type: "tool.completed", started, id: call.id, name: call.name, permission, input: safe(JSON.stringify(call.input) ?? ""), ...(error !== undefined && { error: safe(error) }) });
    return result;
  }
}
