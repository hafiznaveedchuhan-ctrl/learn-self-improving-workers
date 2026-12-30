/** Runs SQL as one company. A file of its own, so that code outside a Worker can use the type. */
export type Query = <T extends Record<string, unknown>>(
  sql: string,
  values?: unknown[],
) => Promise<T[]>;
