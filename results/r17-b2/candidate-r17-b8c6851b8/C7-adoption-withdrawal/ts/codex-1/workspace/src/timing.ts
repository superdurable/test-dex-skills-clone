export const VISIT_LIMIT_MS = 21 * 24 * 60 * 60 * 1_000;

export function pollDelay(startedAt: Date): number {
  const age = Date.now() - startedAt.getTime();
  if (age < 60_000) return 1_000;
  if (age < 60 * 60_000) return 30_000;
  return 5 * 60_000;
}
