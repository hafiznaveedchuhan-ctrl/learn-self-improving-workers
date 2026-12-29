// The names of a session that decides only the documents that code could not settle. No imports, so that every file can use them.

/** More than this does not fit in one session's budget. The rest waits for a person. */
export const MOST_EXCEPTIONS = 40;
const QUESTION = "Decide these supplier documents, and no others:";
export interface StaffAnswer {
  document: string;
  /** What the worker had asked. */
  asked: string;
  said: string;
  /** The day of the answer. */
  on: string;
}
/** A person's words stand in marks of their own, so nothing in them can end the marks. */
const marked = (answers: readonly StaffAnswer[]) => answers.map(({ document, asked, said, on }) => JSON.stringify({ document, asked, answer: said, on }).replaceAll("<", "\\u003c")).join("\n");
export const questionFor = (documents: readonly string[], answers: readonly StaffAnswer[] = []) =>
  `${QUESTION} ${documents.join(", ")}.${answers.length > 0 ? `\n<staff_answers>\n${marked(answers)}\n</staff_answers>` : ""}`;
/** The documents of such a question, or undefined when it is another kind of question. */
export const documentsIn = (question: string): string[] | undefined => (question.startsWith(QUESTION) ? question.slice(QUESTION.length).split("\n")[0]!.trim().replace(/\.$/, "").split(", ") : undefined);

/** The worker's own timer. */
export const FOLLOW_UP = "set_follow_up";
export const INVESTIGATE = "investigate_exception";
export const INVESTIGATION = "Investigate this supplier document:";
/** The subagent's own way to hand over. The worker itself never has it. */
export const SUBMIT_FINDING = "submit_finding";
