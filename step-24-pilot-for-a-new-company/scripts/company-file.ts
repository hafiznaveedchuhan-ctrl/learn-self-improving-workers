// Finds the file of one company. Only scripts that an operator runs use it: a Worker has no such file.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isCompanyName, parseCompanyFile, type CompanyFile } from "../shared/src/company-file.ts";

export function readCompanyFile(company: string | undefined): CompanyFile {
  // The name goes into a path, so it is checked first.
  if (!company || !isCompanyName(company)) throw new Error("Name one company, such as multan-wholesale.");
  const path = join(import.meta.dirname, "../onboarding", `${company}.json`);
  if (!existsSync(path)) throw new Error(`There is no onboarding/${company}.json. Write that file first: a company is added by data alone.`);
  return parseCompanyFile(readFileSync(path, "utf8"), company);
}
