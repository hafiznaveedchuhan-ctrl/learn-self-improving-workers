// The names of the memory tools. No imports, so that every file can use them.
export const READ_MEMORY = "read_memory";
export const WRITE_SCRATCH = "write_scratch";
export const FLAG = "flag_gap";
/** There is no tool that writes published memory, and none that names a company or another run. */
export const MEMORY_TOOLS = [READ_MEMORY, WRITE_SCRATCH, FLAG] as const;
