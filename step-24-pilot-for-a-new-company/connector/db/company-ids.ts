/** The two made-up companies that the seeds, the tests and the drills use. A real one is not in a list: it has a file in onboarding/. */
export const COMPANIES = ["karachi-foods", "lahore-traders"] as const;
/** Any company's short name, such as multan-wholesale. */
export type Company = string;
/** Stockroom itself, the owner of the shared layer of the memory. It is no tenant: it has no records, and no token leads to it. */
export const STOCKROOM = "stockroom";
/** The company's id in both databases: D1 (sign-in) and Postgres (records). */
export const orgIdOf = (company: Company) => "org_" + company.replaceAll("-", "_");
