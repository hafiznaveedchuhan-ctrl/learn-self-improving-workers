// Which files the desk takes. The portal asks before it stores one, and the agent host asks again before it opens one.

export const FILE_TYPES = ["application/pdf", "image/png", "image/jpeg"] as const;
export type FileType = (typeof FILE_TYPES)[number];
export const MOST_BYTES = 5_000_000;

const STARTS: [FileType, number[]][] = [
  ["application/pdf", [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["image/jpeg", [0xff, 0xd8, 0xff]],
];
/** What a file is by its first bytes. Its name and what the sender calls it prove nothing. */
export const typeOf = (bytes: Uint8Array): FileType | undefined => STARTS.find(([, start]) => start.every((b, i) => bytes[i] === b))?.[0];
