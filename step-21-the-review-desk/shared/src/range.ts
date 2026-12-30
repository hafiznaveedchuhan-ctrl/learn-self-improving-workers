// A share with its uncertainty. The evals and the review desk both report one, so both count in the same way.

export interface Rate {
  right: number;
  of: number;
}
export const value = ({ right, of }: Rate) => (of === 0 ? 0 : right / of);
/** The 95 percent range (Wilson). A small set gives a wide one, and the report must show it. */
export function range({ right, of }: Rate): [number, number] {
  if (of === 0) return [0, 1];
  const [p, z2] = [right / of, 1.96 ** 2];
  const middle = p + z2 / (2 * of);
  const spread = 1.96 * Math.sqrt((p * (1 - p)) / of + z2 / (4 * of * of));
  return [Math.max(0, (middle - spread) / (1 + z2 / of)), Math.min(1, (middle + spread) / (1 + z2 / of))];
}
