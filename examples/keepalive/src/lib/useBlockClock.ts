'use client'

import { useEffect, useState } from 'react'
import type { BlockClock } from 'arkiv-triggers'
import { BLOCK_SECONDS, readTriggers } from './arkiv'

/**
 * The current block. Synced from the chain, then +1 every 2 s locally; re-synced every 30 s.
 * `failed` is true while the chain cannot be reached, so the UI can say so instead of showing a stale number.
 */
export function useBlockClock() {
  const [clock, setClock] = useState<BlockClock>()
  const [ticks, setTicks] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    const sync = () =>
      readTriggers()
        .clock()
        .then(
          (c) => {
            if (!alive) return
            setClock(c)
            setTicks(0)
            setFailed(false)
          },
          () => alive && setFailed(true),
        )
    void sync()
    const tick = setInterval(() => setTicks((n) => n + 1), BLOCK_SECONDS * 1000)
    const resync = setInterval(() => void sync(), 30_000)
    return () => {
      alive = false
      clearInterval(tick)
      clearInterval(resync)
    }
  }, [])

  return {
    clock,
    block: clock ? clock.block + BigInt(ticks) : undefined,
    blockSeconds: clock?.blockSeconds ?? BLOCK_SECONDS,
    failed,
  }
}

export type BlockView = ReturnType<typeof useBlockClock>
