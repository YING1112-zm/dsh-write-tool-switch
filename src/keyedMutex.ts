/**
 * Keyed mutex: one lock per key, in memory.
 *
 * A `users` count tracks holders *and* waiters, so an entry is never removed
 * while a waiter is about to reuse it.
 *
 *   same key      -> queue
 *   different key -> run independently
 */
export interface KeyedMutex<Key> {
  readonly size: number
  readonly withLock: (key: Key) => <T>(job: () => Promise<T>) => Promise<T>
}

/** A one-permit gate, standing in for `Semaphore.makeUnsafe(1)`. */
class Semaphore {
  private tail: Promise<void> = Promise.resolve()

  async withPermit<T>(job: () => Promise<T>): Promise<T> {
    const previous = this.tail
    let release: () => void = () => {}
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await job()
    } finally {
      release()
    }
  }
}

/** Creates an in-memory mutex with one lock per key. */
export const makeUnsafe = <Key>(): KeyedMutex<Key> => {
  const locks = new Map<Key, { readonly semaphore: Semaphore; users: number }>()

  const withLock =
    (key: Key) =>
    <T>(job: () => Promise<T>): Promise<T> => {
      const current = locks.get(key)
      const entry = current ?? { semaphore: new Semaphore(), users: 0 }
      if (!current) locks.set(key, entry)
      entry.users++
      return entry.semaphore.withPermit(job).finally(() => {
        entry.users--
        if (entry.users === 0) locks.delete(key)
      })
    }

  return {
    get size() {
      return locks.size
    },
    withLock,
  }
}
