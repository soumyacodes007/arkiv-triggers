// Size- and TTL-bounded LRU caches (browser-safe, zero node:* imports).
// Replaces unbounded Map/Set structures in the worker and SDK watch().

export type BoundedCacheOptions = {
  maxSize: number
  ttlMs?: number
  now?: () => number
}

type Entry<V> = { value: V; expiresAt?: number }

export class BoundedCache<K, V> {
  readonly #map = new Map<K, Entry<V>>()
  readonly #maxSize: number
  readonly #ttlMs?: number
  readonly #now: () => number

  constructor(opts: BoundedCacheOptions) {
    if (!Number.isInteger(opts.maxSize) || opts.maxSize <= 0) {
      throw new RangeError("BoundedCache maxSize must be a positive integer")
    }
    this.#maxSize = opts.maxSize
    this.#ttlMs = opts.ttlMs
    this.#now = opts.now ?? Date.now
  }

  get size(): number {
    return this.#map.size
  }

  #expired(entry: Entry<V>, now: number): boolean {
    return entry.expiresAt !== undefined && now >= entry.expiresAt
  }

  get(key: K): V | undefined {
    const entry = this.#map.get(key)
    if (!entry) return undefined
    if (this.#expired(entry, this.#now())) {
      this.#map.delete(key)
      return undefined
    }
    // Refresh LRU order.
    this.#map.delete(key)
    this.#map.set(key, entry)
    return entry.value
  }

  has(key: K): boolean {
    const entry = this.#map.get(key)
    if (!entry) return false
    if (this.#expired(entry, this.#now())) {
      this.#map.delete(key)
      return false
    }
    return true
  }

  set(key: K, value: V, ttlMs = this.#ttlMs): this {
    const now = this.#now()
    const expiresAt = ttlMs !== undefined ? now + ttlMs : undefined
    if (this.#map.has(key)) this.#map.delete(key)
    this.#map.set(key, { value, expiresAt })
    while (this.#map.size > this.#maxSize) {
      const oldest = this.#map.keys().next()
      if (oldest.done) break
      this.#map.delete(oldest.value)
    }
    return this
  }

  delete(key: K): boolean {
    return this.#map.delete(key)
  }

  clear(): void {
    this.#map.clear()
  }

  /** Drops expired entries; returns the number removed. */
  sweep(): number {
    const now = this.#now()
    let removed = 0
    for (const [k, entry] of this.#map) {
      if (this.#expired(entry, now)) {
        this.#map.delete(k)
        removed++
      }
    }
    return removed
  }

  *entries(): IterableIterator<[K, V]> {
    const now = this.#now()
    for (const [k, entry] of this.#map) {
      if (this.#expired(entry, now)) {
        this.#map.delete(k)
        continue
      }
      yield [k, entry.value]
    }
  }

  keys(): IterableIterator<K> {
    const self = this
    return (function* () {
      for (const [k] of self.entries()) yield k
    })()
  }

  values(): IterableIterator<V> {
    const self = this
    return (function* () {
      for (const [, v] of self.entries()) yield v
    })()
  }
}

export class BoundedSet<K> {
  readonly #cache: BoundedCache<K, true>

  constructor(opts: BoundedCacheOptions) {
    this.#cache = new BoundedCache<K, true>(opts)
  }

  get size(): number {
    return this.#cache.size
  }

  has(key: K): boolean {
    return this.#cache.has(key)
  }

  add(key: K, ttlMs?: number): this {
    this.#cache.set(key, true, ttlMs)
    return this
  }

  delete(key: K): boolean {
    return this.#cache.delete(key)
  }

  clear(): void {
    this.#cache.clear()
  }

  sweep(): number {
    return this.#cache.sweep()
  }

  values(): IterableIterator<K> {
    return this.#cache.keys()
  }
}
