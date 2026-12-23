// Weighted Fair Queuing (deficit round-robin across creators) so one spammer publishing
// 500 rules due at the same block cannot starve everyone else inside MAX_BATCH.
// Browser-safe (zero node:* imports).

export function selectFairBatch<T>(
  items: readonly T[],
  creatorOf: (item: T) => string,
  maxBatch: number,
  perCreatorCap?: number,
): T[] {
  if (maxBatch <= 0 || items.length === 0) return []
  const buckets = new Map<string, T[]>()
  for (const item of items) {
    const c = creatorOf(item).toLowerCase()
    const list = buckets.get(c)
    if (list) list.push(item)
    else buckets.set(c, [item])
  }

  const creators = [...buckets.keys()]
  const taken = new Map<string, number>()
  const out: T[] = []
  let round = 0

  while (out.length < maxBatch) {
    let progressed = false
    for (const c of creators) {
      if (out.length >= maxBatch) break
      const list = buckets.get(c)!
      if (round >= list.length) continue
      const count = taken.get(c) ?? 0
      if (perCreatorCap !== undefined && count >= perCreatorCap) continue
      out.push(list[round])
      taken.set(c, count + 1)
      progressed = true
    }
    if (!progressed) break
    round++
  }

  return out
}
