import { DurableObject, exports } from "cloudflare:workers";
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { JobBook } from "./job-book.ts";

/** One month-end job of one company. Its name starts with the company of the session's vault, so no session can name another's. */
export class Job extends DurableObject<Env> {
  private readonly book = new JobBook(this.ctx.storage.kv);

  /** Gives the job to this session. Answers with the other session when that one is still at work. */
  async claim(session: string): Promise<string | undefined> {
    const holder = this.book.holder;
    if (holder !== undefined && holder !== session) {
      const status = await exports.Session.getByName(holder).status();
      if (status === "running" || status === "waiting") return holder;
      // Somebody else may have claimed it while this one asked.
      if (this.book.holder !== holder) return this.book.holder;
    }
    this.book.hold(session);
    return undefined;
  }

  read() {
    return this.book.read();
  }
  writeProgress(session: string, text: string): void {
    this.book.writeProgress(session, text);
  }
  decide(session: string, results: DocumentResult[]): string[] {
    return this.book.decide(session, results);
  }
  reopen(session: string, documents: string[]): void {
    this.book.reopen(session, documents);
  }
  reject(session: string, document: string): void {
    this.book.reject(session, document);
  }
}
