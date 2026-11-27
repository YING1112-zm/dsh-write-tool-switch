/**
 * The write-mode preference.
 *
 * The mode is remembered across DSH restarts: the settings page writes it
 * through the Host storage service, and the row's `writeMode` configuration is
 * only the value used the first time (or when storage is unavailable).
 *
 * `native` is the default so a profile that has never seen the page starts on
 * the Host's own tools.
 */

/** The two modes, in the order the settings page shows them. */
export const MODES: readonly WriteMode[] = ['native', 'plugin']

/** Which pair of write tools is in effect. */
export type WriteMode = 'native' | 'plugin'

/** Whether `value` names a mode. */
export function isWriteMode(value: unknown): value is WriteMode {
  return value === 'native' || value === 'plugin'
}

/**
 * The mode the plugin starts in.
 * @param configured - the row's `writeMode` configuration value.
 */
export function startMode(configured: unknown): WriteMode {
  return configured === 'plugin' ? 'plugin' : 'native'
}

/**
 * Read the remembered mode, falling back to the configured one.
 *
 * @param remembered - what storage answered, if anything.
 * @param configured - the row's `writeMode` value.
 */
export function restoreMode(remembered: unknown, configured: unknown): WriteMode {
  return isWriteMode(remembered) ? remembered : startMode(configured)
}

/** A subscriber is told the mode now in force. */
export type ModeListener = (mode: WriteMode) => void

/** The live preference the host half and the settings page share. */
export interface ModeStore {
  get(): WriteMode
  set(next: string): boolean
  subscribe(listener: ModeListener): () => void
}

/**
 * A mutable preference with subscribers: the host half registers or unregisters
 * tools when it changes, the settings page reads it, and every change can be
 * persisted so the next start keeps it.
 *
 * @param initial - the preference in force when the plugin starts.
 * @param persist - called with each new mode; must never throw.
 */
export function createMode(initial: unknown, persist?: (mode: WriteMode) => void): ModeStore {
  let value = startMode(initial)
  const listeners = new Set<ModeListener>()
  return {
    get: () => value,
    /**
     * Switch modes and notify subscribers.
     * @returns whether the value changed.
     */
    set(next: string): boolean {
      if (!isWriteMode(next) || next === value) return false
      value = next
      try {
        persist?.(value)
      } catch {
        // Storage is an optimization; the in-memory switch still stands.
      }
      for (const listener of listeners) {
        try {
          listener(value)
        } catch {
          // A failing subscriber must not break the switch.
        }
      }
      return true
    },
    subscribe(listener: ModeListener): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
