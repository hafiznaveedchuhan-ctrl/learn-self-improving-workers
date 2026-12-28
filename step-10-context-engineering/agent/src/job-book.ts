import type { DocumentResult } from "../../shared/src/triage-result.ts";

// What a month-end job keeps outside the model's context, for one company and one month.
// The Job object in job.ts keeps it in its storage. The evals keep it in a Map.

export interface KeyValue {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): unknown;
  list<T>(options: { prefix: string }): Iterable<[string, T]>;
}
type Soon<T> = T | Promise<T>;

/** The part of it that one session uses. */
export interface JobNotes {
  read(): Soon<{ progress: string; decided: DocumentResult[]; rejected: string[] }>;
  writeProgress(session: string, text: string): Soon<void>;
  /** Keeps each verdict once. Answers with the documents that got theirs now. */
  decide(session: string, results: DocumentResult[]): Soon<string[]>;
  reopen(session: string, documents: string[]): Soon<void>;
  reject(session: string, document: string): Soon<void>;
}

export class JobBook implements JobNotes {
  private readonly store: KeyValue;
  constructor(store: KeyValue) {
    this.store = store;
  }

  get holder(): string | undefined {
    return this.store.get<string>("holder");
  }
  /** From now on only this session may write. */
  hold(session: string): void {
    this.store.put("holder", session);
  }
  private check(session: string): void {
    if (this.holder !== session) throw new Error("Another session has taken over this job, so this one may not write any more.");
  }

  read() {
    return {
      progress: this.store.get<string>("progress") ?? "",
      decided: [...this.store.list<DocumentResult>({ prefix: "verdict:" })].map(([, result]) => result),
      rejected: [...this.store.list<string>({ prefix: "rejected:" })].map(([, id]) => id),
    };
  }
  writeProgress(session: string, text: string): void {
    this.check(session);
    this.store.put("progress", text);
  }
  decide(session: string, results: DocumentResult[]): string[] {
    this.check(session);
    return results.flatMap((result) => {
      const key = `verdict:${result.document}`;
      if (this.store.get(key) !== undefined) return [];
      this.store.put(key, result);
      return [result.document];
    });
  }
  /** Only for a document whose records changed after its verdict. */
  reopen(session: string, documents: string[]): void {
    this.check(session);
    for (const id of documents) this.store.delete(`verdict:${id}`);
  }
  reject(session: string, document: string): void {
    this.check(session);
    this.store.put(`rejected:${document}`, document);
  }
}
