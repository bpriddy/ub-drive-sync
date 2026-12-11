/**
 * distill-batches.ts — the distill step's batches (#133). Config-free so it
 * can be tested without the environment.
 */

/** Observations per distill call, by count and by serialized size. */
export const DISTILL_BATCH_MAX_OBS = 200;
export const DISTILL_BATCH_MAX_CHARS = 120_000;

export function distillBatches<T>(items: ReadonlyArray<T>): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let chars = 0;
  for (const item of items) {
    const size = JSON.stringify(item).length;
    if (
      cur.length > 0 &&
      (cur.length >= DISTILL_BATCH_MAX_OBS || chars + size > DISTILL_BATCH_MAX_CHARS)
    ) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(item);
    chars += size;
  }
  // No observations still makes one call, as before.
  if (cur.length > 0 || out.length === 0) out.push(cur);
  return out;
}
