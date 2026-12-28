import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { RunState } from "./loop.ts";
import type { Company } from "./companies.ts";
import type { Provider } from "./config.ts";

/** A paused run on disk. It holds the conversation, and so the company's documents: runs/ is git-ignored. */
export interface SavedRun {
  version: 1;
  runId: string;
  company: Company;
  provider: Provider;
  model: string;
  startedAt: string;
  /** 1 for the first stretch, one more after each pause. Every part has its own trace. */
  part: number;
  status: "waiting" | "resumed";
  state: RunState;
  /** Each proposal and what became of it, for run.md. */
  approvals: { invoiceId: string; answer: "approved" | "rejected"; because: string; time: string }[];
}

const RUN_ID = /^[A-Za-z0-9-]+$/;

export class RunFiles {
  private readonly folder: URL;
  constructor(folder: URL) {
    this.folder = folder;
  }

  private file(runId: string): URL {
    if (!RUN_ID.test(runId)) throw new Error("That is not a run id.");
    return new URL(`${runId}.json`, this.folder);
  }

  save(run: SavedRun): void {
    mkdirSync(this.folder, { recursive: true });
    writeFileSync(this.file(run.runId), JSON.stringify(run, null, 2));
  }

  /** Reads a waiting run and leaves it waiting. */
  peek(runId: string): SavedRun {
    const file = this.file(runId);
    let run: SavedRun;
    try {
      run = JSON.parse(readFileSync(file, "utf8")) as SavedRun;
    } catch {
      throw new Error(`There is no saved run ${runId}.`);
    }
    if (run.version !== 1 || run.runId !== runId) throw new Error(`runs/${runId}.json is not a run of this worker.`);
    if (run.status !== "waiting") throw new Error(`Run ${runId} was already resumed.`);
    return run;
  }

  /** Uses the pause up, so that it can't be answered twice. */
  take(runId: string): void {
    this.save({ ...this.peek(runId), status: "resumed" });
  }
}
