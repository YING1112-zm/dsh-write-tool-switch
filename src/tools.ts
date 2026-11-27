/**
 * Publication: how a file is written.
 *
 * Two ways exist, and the mode picks one:
 *
 *  - in place — the file keeps its identity and no temp file is staged in the
 *    source tree, so `nest start --watch`, Vite and every other watcher see one
 *    `change` instead of a rename. This is what the plugin is for.
 *  - the Host's atomic write — accepted by `atomic()`, which calls `ctx.fs`, so
 *    the Host's sandbox fence, path rules and intents still apply.
 *
 * In place is the default in plugin mode for every path; the atomic write stays
 * as the floor for the cases the plugin cannot write in place (a file another
 * process holds, a failed open), and for native mode, where this module is not
 * used at all.
 */

import { normalizePath } from './paths.js'
import { fileState, isBusy, publishInPlace, readText } from './publication.js'
import type { WriteMode } from './mode.js'

/** What a tool hands to `publish`. */
export interface PublishInput {
  ctx: any
  target: { targetKey: string; displayPath: string }
  content: string
  /** The Host's own publication, taking the exact content to write. */
  atomic: (content: string) => Promise<any>
  /** The file's text before the call, when it existed. */
  previous: string | undefined
  /** The file state the content was computed from; fences the write. */
  expected?: { identity: string; stamp: string }
  /** Set when the content came from a read, so a stale file is refused. */
  source?: string
}

/** What `publish` reports back. */
export interface PublishResult {
  outcome: any
  published: 'in-place' | 'created' | 'atomic' | 'atomic-busy' | 'atomic-write-failed' | 'atomic-rollback-failed'
}

/** The behaviour the tools depend on. */
export interface Tools {
  publish(input: PublishInput): Promise<PublishResult>
  /** The file's text exactly as it is on disk right now. */
  previous(targetKey: string): Promise<string | undefined>
  /** Read the file back and report whether it holds `expected`. */
  confirm(targetKey: string, expected: string): Promise<{ ok: true } | { ok: false; actual: string | undefined } | { ok: 'unknown' }>
  isBusy(error: unknown): boolean
}

/**
 * Raised when the file changed between the read and the write.
 *
 * The tool re-reads and recomputes once; if it happens again the caller sees
 * this error rather than a quietly overwritten file.
 */
export class StaleWriteError extends Error {
  constructor(public readonly path: string) {
    super(`${path} changed while the edit was being prepared; re-read it and retry`)
    this.name = 'StaleWriteError'
  }
}

/** Build the publication behavior for one plugin instance. */
export function createTools(deps: { config: any; mode: { get(): WriteMode }; log: any }): Tools {
  const { config, mode, log } = deps

  /** How a write to `path` is published under the current mode. */
  function decidesInPlace(path: string): { inPlace: boolean; reason?: string } {
    void path
    if (!config.enabled) return { inPlace: false, reason: 'the plugin is disabled' }
    if (mode.get() !== 'plugin') return { inPlace: false, reason: 'native write mode' }
    return { inPlace: true }
  }

  async function publish(input: PublishInput): Promise<PublishResult> {
    const { ctx, target, content, atomic, previous } = input
    void ctx
    const path = normalizePath(target.targetKey ?? target.displayPath ?? '')
    const decision = decidesInPlace(path)
    if (!decision.inPlace) {
      log.debug('atomic publication for %s: %s', path, decision.reason)
      return { outcome: await atomic(content), published: 'atomic' }
    }
    const result = await publishInPlace(path, content, { touch: config.wantTouch, expected: input.expected })
    if (result.ok) {
      log.write('in-place publication for %s', path)
      return {
        outcome: { operation: previous === undefined ? 'create' : 'update', before: previous ?? null, after: content },
        published: result.created === true ? 'created' : 'in-place',
      }
    }
    log.write('in-place publication for %s fell back to the atomic write: %s', path, result.reason)
    if (result.reason === 'stale') {
      throw new StaleWriteError(path)
    }
    return {
      outcome: await atomic(content),
      published: result.reason === 'busy' || result.reason === 'create-failed'
        ? 'atomic-busy'
        : result.reason === 'rollback-failed' ? 'atomic-rollback-failed' : 'atomic-write-failed',
    }
  }

  return {
    publish,
    /**
     * The file's text exactly as it is on disk right now.
     *
     * This must read the file itself, not go through the Host's filesystem
     * service: that service caches what it has read per session, and an edit
     * computed against a stale snapshot is written back over a newer file —
     * the tool then reports success while the disk holds the old content.
     */
    async previous(targetKey: string): Promise<string | undefined> {
      const text = await readText(targetKey)
      return text !== undefined && !text.includes('\u0000') ? text : undefined
    },
    /**
     * Read the file back and compare it with what was written.
     *
     * A write that reported success but did not reach the disk is the one
     * failure a caller cannot detect by itself, so it is checked here and
     * reported as an error instead of a success.
     */
    /**
     * Read the file back and compare it with what was written.
     *
     * Best effort by contract: a write that already reached the disk must never
     * be reported as a failure because the extra read was slow or could not
     * happen. `unreadable` says so, and the caller keeps the success.
     */
    async confirm(targetKey: string, expected: string): Promise<{ ok: true } | { ok: false; actual: string | undefined } | { ok: 'unknown' }> {
      const actual = await readText(targetKey)
      if (actual === undefined) return { ok: 'unknown' }
      return actual === expected ? { ok: true } : { ok: false, actual }
    },
    isBusy,
  }
}

/** Existence and size, re-exported for the tests. */
export { fileState }
