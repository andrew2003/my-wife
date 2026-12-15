/**
 * Pure: the part of an excess taken from next week's limit, `percent` of it rounded half up to a
 * whole VND (spec 12 section 3). Integer arithmetic only.
 */
export function deductionOf(excessVnd: number, percent: number): number {
  return Math.floor((excessVnd * percent + 50) / 100);
}
