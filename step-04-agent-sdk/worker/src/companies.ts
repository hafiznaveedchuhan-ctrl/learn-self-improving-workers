// The company is chosen on the command line, never by the model.
export const COMPANIES = { "karachi-foods": "Karachi Foods", "lahore-traders": "Lahore Traders" } as const;
export type Company = keyof typeof COMPANIES;

export function parseCompany(value: string | undefined): Company {
  if (value !== undefined && Object.hasOwn(COMPANIES, value)) return value as Company;
  throw new Error(`Name one company: --company ${Object.keys(COMPANIES).join(" or --company ")}`);
}
