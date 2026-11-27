/**
 * File mutation: the read / prepare / write transaction for one file.
 *
 * Every transaction is serialised by resolved path, so two concurrent edits
 * to one file cannot interleave their read and write.
 *
 * The write goes through the Host's `ctx.fs` seam, so the Host's sandbox
 * fence, path rules, intents and observation events still apply.
 */


import { Bom } from './bom.js'
import { makeUnsafe, type KeyedMutex } from './keyedMutex.js'

/** A resolved target: the key the Host addresses it by, and the path a human reads. */
export interface Target {
  readonly targetKey: string
  readonly absolute: string
  readonly resource: string
  readonly displayPath?: string
}

/** What this module needs from the Host filesystem seam. */
export interface FilesSeam {
  readonly processPath: (target: unknown) => string
}

/** Reads the file's current text, or `undefined` when it does not exist. */
export type ReadText = (target: Target) => Promise<string | undefined>

/** Writes complete text through the Host seam. */
export type WriteText = (target: Target, content: string) => Promise<unknown>

/** What a plain write reports. */
export interface WriteResult {
  readonly operation: 'write'
  readonly target: string
  readonly resource: string
  readonly existed: boolean
}

/** What a text write reports, including the BOM decision. */
export interface TextWriteResult extends WriteResult {
  readonly bom: boolean
  /** The exact text that reached the file, BOM included or excluded as written. */
  readonly text: string
  readonly outcome: unknown
}

/** The mutation service the tools use. */
export interface FileMutation {
  readonly withLock: (targets: readonly string[]) => <T>(job: () => Promise<T>) => Promise<T>
  readonly write: (target: Target, content: string | Uint8Array) => Promise<WriteResult>
  /** Write text while retaining an existing UTF-8 BOM and emitting at most one BOM. */
  readonly writeTextPreservingBom: (target: Target, content: string) => Promise<TextWriteResult>
}

/**
 * Build the mutation service.
 *
 * The lock table is created once per service, so callers must build this
 * service once and reuse it: a per-call service would serialise nothing, and
 * two concurrent writes to one file could interleave `truncate` and
 * `writeFile` — which is how one call's text ended up in another call's file.
 *
 * @param deps - the reads and writes, bound to one plugin instance.
 */
export function makeFileMutation(deps: { read: ReadText; write: WriteText; files: FilesSeam }): FileMutation {
  const locks: KeyedMutex<string> = makeUnsafe<string>()

  const withTargetLock =
    (target: Target) =>
    <T>(job: () => Promise<T>): Promise<T> =>
      locks.withLock(target.absolute)(job)

  const writeResult = (target: Target, existed: boolean): WriteResult => ({
    operation: 'write',
    target: target.absolute,
    resource: target.resource,
    existed,
  })

  const write = async (target: Target, content: string | Uint8Array): Promise<WriteResult> => {
    return withTargetLock(target)(async () => {
      const current = await deps.read(target)
      const existed = current !== undefined
      const text = typeof content === 'string' ? content : new TextDecoder('utf-8', { ignoreBOM: true }).decode(content)
      await deps.write(target, text)
      return writeResult(target, existed)
    })
  }

  return {
    // Dedupe and sort the targets before acquiring, so two
    // multi-target transactions cannot deadlock on each other.
    withLock: (targets) => <T>(job: () => Promise<T>): Promise<T> =>
      [...new Set(targets)].sort().reduceRight<() => Promise<T>>(
        (result, target) => () => locks.withLock(target)(result),
        job,
      )(),
    write,
    writeTextPreservingBom: (target: Target, content: string) =>
      withTargetLock(target)(async () => {
        const next = Bom.split(content)
        const current = await deps.read(target)
        // The BOM survives if the file already had one or the content supplies one, where
        // `current` is the file's first three bytes; a text read carries the
        // same information, so the rule is unchanged.
        const bom = (current !== undefined && Bom.split(current).bom) || next.bom
        const text = Bom.join(next.text, bom)
        const outcome = await deps.write(target, text)
        return { ...writeResult(target, current !== undefined), bom, text, outcome }
      }),
  }
}
