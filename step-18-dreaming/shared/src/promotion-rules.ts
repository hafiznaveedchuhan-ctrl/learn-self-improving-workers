// The numbers of docs/promotion-rules.md, for the code. A test compares the two. Change the text first, and never because of
// a candidate that somebody has already seen.

export const KINDS = ["tool", "document", "supplier", "correction"] as const;
export type Kind = (typeof KINDS)[number];
/** worker: a prompt or a tool, changed through git. company: this company's memory. stockroom: the shared layer. */
export const SCOPES = ["worker", "company", "stockroom"] as const;
export type Scope = (typeof SCOPES)[number];
/** Who wrote a line of a session: a tool's own error, a business record, our own code, a person, the worker, or a supplier. */
export const SOURCES = ["tool", "records", "code", "person", "worker", "supplier"] as const;
export type Source = (typeof SOURCES)[number];

export const RULES: Record<Kind, { sessions: number; cites: readonly Source[]; scopes: readonly Scope[] }> = {
  tool: { sessions: 3, cites: ["tool"], scopes: ["worker", "stockroom"] },
  document: { sessions: 3, cites: ["code", "records", "person"], scopes: ["company"] },
  supplier: { sessions: 3, cites: ["records"], scopes: ["company"] },
  correction: { sessions: 2, cites: ["person"], scopes: ["company"] },
};
/** Below this a pattern is a one-off, and no candidate. */
export const ONE_OFF_BELOW = 2;

export interface Cited {
  session: string;
  /** What the session was started for: its event or its long job. Two sessions of one work are a try and its retry. */
  work: string;
  document: string | null;
  source: Source;
}

/** How many sessions stand behind this evidence, when those of one work or about one document count together. */
export function independentSessions(kind: Kind, evidence: readonly Cited[]): number {
  const counting = evidence.filter((e) => RULES[kind].cites.includes(e.source));
  const group = new Map<string, string>();
  const top = (key: string): string => {
    const up = group.get(key) ?? key;
    return up === key ? key : top(up);
  };
  const join = (a: string, b: string) => void group.set(top(a), top(b));
  for (const { session, work, document } of counting) {
    join(`session ${session}`, `work ${work}`);
    if (document !== null) join(`session ${session}`, `document ${document}`);
  }
  return new Set(counting.map((e) => top(`session ${e.session}`))).size;
}
