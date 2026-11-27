/**
 * The write and edit tools, on the Host's filesystem seam.
 *
 *  - ``edit`` takes ``path`` / ``oldString`` / ``newString`` / ``replaceAll``; it rejects
 *    identical strings and an empty search, refuses more than one match unless
 *    ``replaceAll`` is set, keeps the file's line endings, and on a miss answers
 *    with the closest lines numbered.
 *  - ``write`` takes ``path`` / ``content``, creates missing parents, and keeps an
 *    existing BOM.
 *
 * The only adaptation is the publication step: the Host's ``ctx.fs`` methods are
 * still called (sandbox fence, path rules, intents, observations), and inside
 * the plugin's own mode the file is published in place so watchers survive.
 */


import type { Target } from './fileMutation.js'

/** The tool names this plugin registers; the row's `config.tools` may override them. */
export const TOOL_NAMES = { write: 'write_safe', edit: 'edit_safe' } as const

/**
 * Plain text result for the model.
 *
 * The text crosses the Host's lossless-JSON boundary, which rejects values that
 * do not survive serialisation. Line endings are normalised and any surviving
 * control character other than a tab or newline is dropped, so a string built
 * from a CRLF file can never turn a successful call into "invalid output".
 */
export function textResult(text: string): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: sanitize(text) }]
}

/** Strip carriage returns and control characters that cannot cross the wire. */
export function sanitize(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
}

/**
 * The diff hunk the Host renders beside a call, in the shape its own `write`
 * and `edit` tools use (`@deepseek-ai/dsh-tool-fs`'s `computeHunkDiffs`).
 *
 * `presentationMeta` is what puts the "写入 +N -M" card in the transcript. A
 * tool that only returns `path` there shows up as a bare tool call, which is why
 * plugin mode looked unfinished next to the built-in tools.
 */
export function hunkDiffs(path: string, before: string, after: string): Array<{ path: string; oldText: string | null; newText: string }> {
  const beforeLines = before.split('\n')
  const afterLines = after.split('\n')
  const prefix = (() => {
    let count = 0
    while (count < beforeLines.length && count < afterLines.length && beforeLines[count] === afterLines[count]) count++
    return count
  })()
  const suffix = (() => {
    let count = 0
    while (
      count < beforeLines.length - prefix
      && count < afterLines.length - prefix
      && beforeLines[beforeLines.length - 1 - count] === afterLines[afterLines.length - 1 - count]
    ) count++
    return count
  })()
  const context = 3
  const from = Math.max(0, prefix - context)
  const oldLines = beforeLines.slice(from, Math.min(beforeLines.length, beforeLines.length - suffix + context))
  const newLines = afterLines.slice(from, Math.min(afterLines.length, afterLines.length - suffix + context))
  return [{
    path,
    oldText: oldLines.length > 0 ? oldLines.map((line) => line.replace(/\r$/, '')).join('\n') : null,
    newText: newLines.map((line) => line.replace(/\r$/, '')).join('\n'),
  }]
}

/** A one-line note about how the file was published. */
export function publicationNote(published: string | undefined): string | undefined {
  switch (published) {
    case 'in-place':
      return 'the file kept its identity and no temporary file was created'
    case 'created':
      return 'the file was created'
    case 'atomic':
      return undefined
    case 'atomic-busy':
      return 'the file was held by another process, so it was replaced atomically'
    case 'atomic-write-failed':
    case 'atomic-rollback-failed':
      return 'the in-place write failed, so it was replaced atomically'
    default:
      return undefined
  }
}

/** Everything a tool needs from the plugin instance. */
export interface ToolDeps {
  /** Publishes content: in place in plugin mode, the Host's atomic write otherwise. */
  publish(input: {
    ctx: unknown
    target: unknown
    content: string
    atomic: (content: string) => Promise<unknown>
    previous: string | undefined
    /** The file state the content was computed from; fences the write. */
    expected?: { identity: string; stamp: string }
    /** Set when the content came from a read, so a stale file is refused. */
    source?: string
  }): Promise<{ outcome: any; published: string }>
  /** File text before the call, or `undefined` when absent or binary. */
  previous(targetKey: string): Promise<string | undefined>
  /** Read the file back and report whether it holds `expected`. */
  confirm(targetKey: string, expected: string): Promise<{ ok: true } | { ok: false; actual: string | undefined } | { ok: 'unknown' }>
  /** Runs one read/match/write transaction holding that path's lock. */
  withPathLock<T>(absolute: string, job: () => Promise<T>): Promise<T>
  /** Rejections for a file another process holds. */
  isBusy(error: unknown): boolean
}

/** The tool descriptions the model reads. */
export const EDIT_DESCRIPTION = [
  'Edit the contents of a file by finding and replacing exact text.',
  "Write line breaks as \\n; the file's existing CRLF or LF line endings are matched and preserved.",
  'To change line endings themselves, make oldString and newString differ only in \\r; that edit applies to the exact bytes.',
  'If there is no exact match, the edit retries while ignoring typographic quote, dash, and space variants, then trailing whitespace on each line.',
  'By default, oldString must identify a UNIQUE location. Multiple matches FAIL unless replaceAll is true.',
  'Add more surrounding context to disambiguate, or set replaceAll to true to replace every occurrence.',
].join(' ')

export const WRITE_DESCRIPTION = [
  'Writes a file to the local filesystem, overwriting if one exists.',
  'Missing parent directories are created automatically.',
  'Use this tool to create new files or overwrite existing files. For partial changes, use the edit tool instead.',
].join('\n\n')
