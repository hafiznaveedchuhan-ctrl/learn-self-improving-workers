import { TriageResult } from "../../shared/src/triage-result.ts";
import { defineTool, type WorkerTool } from "./tools.ts";

export const SUBMIT = "submit_triage";

/** How the worker hands over its triage. It stores nothing: the loop keeps the input, and the check by code decides. */
export const submitTool = (which = "all open documents"): WorkerTool =>
  defineTool(
    SUBMIT,
    `Hand over the finished triage of ${which}. Call it once, alone, when every document is compared and you have asked for every action. Code checks each line you cite against the records.`,
    TriageResult,
    ({ documents }) => ({ received: documents.length, checked: false }),
    { strict: true },
  );
