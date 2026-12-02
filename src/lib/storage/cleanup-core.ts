export const MIN_CLEANUP_GRACE_HOURS = 24;
export const MAX_CLEANUP_GRACE_HOURS = 30 * 24;

export type StoredObject = { key: string; size: number; lastModified: Date };

export function parseGraceHours(value: string | null): number | null {
  const text = value ?? String(MIN_CLEANUP_GRACE_HOURS);
  if (!/^\d{1,3}$/.test(text)) return null;
  const hours = Number(text);
  return hours >= MIN_CLEANUP_GRACE_HOURS && hours <= MAX_CLEANUP_GRACE_HOURS ? hours : null;
}

/** Return only unreferenced, old objects inside the application namespace. */
export function findCleanupCandidates(
  objects: readonly StoredObject[],
  referenced: ReadonlySet<string>,
  graceHours: number,
  now = Date.now(),
): StoredObject[] {
  if (graceHours < MIN_CLEANUP_GRACE_HOURS || graceHours > MAX_CLEANUP_GRACE_HOURS) {
    throw new RangeError("Unsafe cleanup grace period");
  }
  const cutoff = now - graceHours * 60 * 60 * 1000;
  return objects.filter((object) =>
    object.key.startsWith("uploads/") &&
    !object.key.includes("..") &&
    !referenced.has(object.key) &&
    object.lastModified.getTime() <= cutoff,
  );
}
