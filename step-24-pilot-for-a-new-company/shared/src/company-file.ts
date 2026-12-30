// A company is one file, onboarding/<company>.json. This is what the file may say. Every script that adds a company reads it
// through this check, so a bad file changes nothing anywhere.
import { z } from "zod";

/** The company's short name, in every address and id: letters and single hyphens. */
const SLUG = /^[a-z]+(-[a-z]+)*$/;
/** Stockroom owns the shared memory. As a company it would own what every other company reads. */
export const isCompanyName = (value: string): boolean => SLUG.test(value) && value.length <= 40 && value !== "stockroom";
/** "multan-wholesale" is Multan Wholesale, unless its file says otherwise. */
export const titleOf = (company: string) => company.split("-").map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");

/** Every action that the worker may ask for, or a person may take back. Without a rule for one, nobody can ever approve it. */
export const APPROVED_ACTIONS = ["mark_ready_to_pay", "apply_supplier_credit", "withdraw_payment_mark", "reverse_supplier_credit"] as const;
const Id = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(40);
const Rupees = z.number().min(0).max(1_000_000_000_000).multipleOf(0.01);
const note = z.string().min(1).max(300);

const Policy = z.discriminatedUnion("rule", [
  // From this amount on, for one supplier in 7 days, so many managers say yes. The highest number that applies wins.
  z.strictObject({ id: Id, rule: z.literal("approvals"), action: z.enum(APPROVED_ACTIONS), supplier: z.string().min(1).max(200).optional(), from_pkr: Rupees, approvers: z.int().min(1).max(5), note }),
  z.strictObject({ id: Id, rule: z.literal("hold"), supplier: z.string().min(1).max(200), note }),
  // How far a bill may be over its order.
  z.strictObject({ id: Id, rule: z.literal("over_order"), from_pkr: Rupees, note }),
]);
export type CompanyPolicy = z.infer<typeof Policy>;

const Person = z.strictObject({
  role: z.enum(["clerk", "manager", "owner"]),
  name: z.string().trim().min(1).max(100),
  email: z.string().max(200).regex(/^[a-z0-9]+([._-][a-z0-9]+)*@[a-z0-9-]+(\.[a-z0-9-]+)+$/, "write the address in small letters"),
});
export type CompanyPerson = z.infer<typeof Person>;

const isZone = (zone: string) => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: zone }));
  } catch {
    return false;
  }
};

export const CompanyFile = z
  .strictObject({
    company: z.string().refine(isCompanyName, "small letters and single hyphens, such as multan-wholesale, and not stockroom"),
    name: z.string().trim().min(1).max(100),
    time_zone: z.string().refine(isZone, "there is no such time zone"),
    /** When its daily run begins, by its own clock. */
    morning: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    plan: z.enum(["standard", "priority"]),
    monthly_dollars: z.number().min(0).max(999_999).multipleOf(0.01),
    people: z.array(Person).min(1).max(50),
    policies: z.array(Policy).min(1).max(100),
  })
  .superRefine((file, ctx) => {
    const no = (message: string) => ctx.addIssue({ code: "custom", message });
    const twice = (values: string[]) => values.find((v, i) => values.indexOf(v) !== i);
    const [email, id] = [twice(file.people.map((p) => p.email)), twice(file.policies.map((p) => p.id))];
    if (email) no(`${email} is there twice`);
    if (id) no(`the policy ${id} is there twice`);
    const local = twice(file.people.map((p) => userIdOf(file.company, p.email)));
    if (local && !email) no(`two people would get the id ${local}`);
    if (!file.people.some((p) => p.role === "clerk")) no("nobody is a clerk, so nobody answers the worker's questions");
    const approvers = file.people.filter((p) => p.role !== "clerk").length;
    for (const p of file.policies) if (p.rule === "approvals" && p.approvers > approvers) no(`the policy ${p.id} needs ${p.approvers} approvers, and only ${approvers} of these people may approve`);
    for (const action of APPROVED_ACTIONS)
      if (!file.policies.some((p) => p.rule === "approvals" && p.action === action && p.from_pkr === 0 && p.supplier === undefined)) no(`no policy says who approves ${action} from PKR 0 on, for every supplier`);
    if (file.policies.filter((p) => p.rule === "over_order").length > 1) no("there may be one over_order rule");
  });
export type CompanyFile = z.infer<typeof CompanyFile>;

/** A person's id in the sign-in database. It never changes, so a second run finds the same person. */
export const userIdOf = (company: string, email: string) => `user_${company}_${email.slice(0, email.indexOf("@"))}`;

/** Reads the text of one company's file. The error names every problem in one line each. */
export function parseCompanyFile(text: string, company: string): CompanyFile {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`onboarding/${company}.json is not JSON.`);
  }
  const read = CompanyFile.safeParse(json);
  const problems = read.success ? (read.data.company === company ? [] : [`it is about ${read.data.company}`]) : read.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") + ": " : ""}${i.message}`);
  if (!read.success || problems.length > 0) throw new Error(`onboarding/${company}.json can't be used:\n- ${problems.join("\n- ")}`);
  return read.data;
}
