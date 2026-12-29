// The names of a month-end job. They have no imports, so that every file can use them.

/** Which month. It names no company: the host adds the company of the session's vault. */
export const JOB_NAME = /^month-end-\d{4}-(0[1-9]|1[0-2])$/;
export const MONTH_END_QUESTION = "Do the month-end job: give every open supplier document a verdict.";
export const READ_PROGRESS = "read_progress";
export const WRITE_PROGRESS = "write_progress";
export const SUBMIT_PART = "submit_part";
export const JOB_TOOLS = [READ_PROGRESS, WRITE_PROGRESS, SUBMIT_PART] as const;
