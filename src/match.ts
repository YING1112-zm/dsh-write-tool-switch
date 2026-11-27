/**
 * Text matching for the edit tool.
 *
 * Every rule below exists because a real file broke a simpler one:
 *
 *  - The model writes ``\n``. A Windows repo stores ``\r\n``. Matching the raw
 *    source therefore fails on every multi-line hunk; matching an LF *view* and
 *    mapping offsets back fixes it without touching the file's endings.
 *  - Unchanged lines must keep their exact bytes, including in a file whose
 *    endings are inconsistent, so each replacement reuses the endings of the
 *    region it replaces.
 *  - Prose-derived punctuation (curly quotes, en dashes, non-breaking spaces)
 *    must still match plain ASCII.
 *  - When nothing matches, the model needs the nearby lines to fix its own
 *    ``old_string`` instead of re-reading the whole file.
 */


const CRLF = '\r\n'

/** Fold typographic characters to ASCII. */
export function normalizeForMatch(value: string): string {
  return value
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
}

/** Every non-overlapping occurrence of `search` in `content`. */
function findOccurrences(content: string, search: string): Match[] {
  const result: Match[] = []
  let offset = content.indexOf(search)
  while (offset !== -1) {
    result.push({ start: offset, end: offset + search.length })
    offset = content.indexOf(search, offset + search.length)
  }
  return result
}

/** The dominant line ending in `text`, or `fallback` when there is none. */
export function lineEnding(text: string, fallback: string): string {
  const crlfCount = text.split(CRLF).length - 1
  const lfCount = text.split('\n').length - 1 - crlfCount
  if (crlfCount === lfCount) return fallback
  return crlfCount > lfCount ? CRLF : '\n'
}

/**
 * Join the replacement's lines with endings taken from the matched region: a
 * line that keeps a region line reuses that line's ending, so unchanged context
 * inside a match keeps its bytes even in a mixed-ending file.
 */
function withRegionEndings(region: string, replacement: string, fallback: string): string {
  const before = region.split(/\r?\n/)
  const endings = [...region.matchAll(/\r?\n/g)].map((match) => match[0])
  const after = replacement.split('\n')
  const key = (line: string): string => normalizeForMatch(line.trimEnd())
  const source = alignLines(before.map(key), after.map(key))
  return after
    .map((line, index) => (index === after.length - 1 ? line : line + (endings[source[index] ?? -1] ?? fallback)))
    .join('')
}

/**
 * For each line of `after`, the index of the `before` line it keeps (longest
 * common subsequence) or, between kept lines, the line it takes the place of.
 */
function alignLines(before: string[], after: string[]): (number | undefined)[] {
  const width = after.length + 1
  const table = new Uint32Array((before.length + 1) * width)
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      table[i * width + j] =
        before[i] === after[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0)
    }
  }
  const result: (number | undefined)[] = []
  const gap = { before: [] as number[], after: [] as number[] }
  const flush = (): void => {
    gap.after.forEach((j, k) => (result[j] = gap.before[k]))
    gap.before = []
    gap.after = []
  }
  let i = 0
  let j = 0
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      flush()
      result[j++] = i++
      continue
    }
    if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) gap.before.push(i++)
    else gap.after.push(j++)
  }
  while (i < before.length) gap.before.push(i++)
  while (j < after.length) gap.after.push(j++)
  flush()
  return result
}

/** Line-wise match that ignores trailing whitespace: the loosest tier. */
function findLineOccurrences(content: string, search: string): Match[] {
  const trailingNewline = search.endsWith('\n')
  const expected = search.split('\n')
  if (trailingNewline) expected.pop()
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/g)]
    .filter((match) => match[0] !== '')
    .map((match) => {
      const start = match.index ?? 0
      const newline = match[0].endsWith('\n')
      const text = newline ? match[0].slice(0, -1) : match[0]
      return {
        start,
        end: start + match[0].length,
        text,
        contentEnd: start + text.length - (text.endsWith('\r') ? 1 : 0),
        newline,
      }
    })
  const candidates = lines.flatMap((line, index) => {
    const actual = lines.slice(index, index + expected.length)
    if (actual.length !== expected.length) return []
    const same = actual.every(
      (item, lineIndex) => normalizeForMatch(item.text.trimEnd()) === normalizeForMatch((expected[lineIndex] ?? '').trimEnd()),
    )
    if (!same) return []
    const last = actual[actual.length - 1]
    if (last === undefined) return []
    if (trailingNewline && !last.newline) return []
    return [{ start: line.start, end: trailingNewline ? last.end : last.contentEnd }]
  })
  return candidates.reduce<Match[]>((result, candidate) => {
    if (result.some((match) => match.end > candidate.start && match.start < candidate.end)) return result
    result.push(candidate)
    return result
  }, [])
}

/** Number of sorted positions strictly before `offset`. */
function countBefore(positions: number[], offset: number): number {
  let low = 0
  let high = positions.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((positions[middle] ?? 0) < offset) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Match against the LF view the model was shown, then map offsets back to the
 * source, so CRLF and mixed endings neither block a match nor leak into
 * untouched regions.
 */
function matchView(source: string, oldString: string, newString: string): {
  matches: Match[]
  replace: (match: Match) => string
} {
  const view = source.replaceAll(CRLF, '\n')
  const removed = [...source.matchAll(/\r\n/g)].map((match, index) => (match.index ?? 0) - index)
  const fileEnding = lineEnding(source, '\n')
  const search = oldString.replaceAll(CRLF, '\n')
  const replacement = newString.replaceAll(CRLF, '\n')
  const exact = findOccurrences(view, search)
  const unicode = exact.length > 0 ? [] : findOccurrences(normalizeForMatch(view), normalizeForMatch(search))
  const trailing = exact.length > 0 || unicode.length > 0 ? [] : findLineOccurrences(view, search)
  return {
    matches: (exact.length > 0 ? exact : unicode.length > 0 ? unicode : trailing).map((match) => ({
      start: match.start + countBefore(removed, match.start),
      end: match.end + countBefore(removed, match.end),
    })),
    replace: (match: Match): string => {
      const region = source.slice(match.start, match.end)
      return withRegionEndings(region, replacement, lineEnding(region, fileEnding))
    },
  }
}

const HINT_LINES = 12
const HINT_LINE_LENGTH = 200

/**
 * A short hint for an `oldString` miss so the next attempt can succeed without
 * re-reading the file: `new_string` is already there (the edit already applied),
 * or the lines closest to `oldString`, numbered like `read` output.
 */
export function missHint(source: string, oldString: string, newString: string): string | undefined {
  const view = source.replaceAll(CRLF, '\n')
  const replacement = newString.replaceAll(CRLF, '\n')
  if (replacement.trim().length >= 20 && normalizeForMatch(view).includes(normalizeForMatch(replacement))) {
    return 'newString is already in the file, so this edit may already be applied.'
  }
  const key = (line: string): string => normalizeForMatch(line).replace(/\s+/g, ' ').trim()
  const distinct = (line: string): boolean => /[\p{L}\p{N}]/u.test(line)
  const lines = view.split('\n')
  const search = oldString.replaceAll(CRLF, '\n').split('\n')
  const positions = new Map<string, number[]>()
  lines.forEach((line, index) => {
    const value = key(line)
    if (!distinct(value)) return
    const found = positions.get(value)
    if (found) found.push(index)
    else positions.set(value, [index])
  })
  const votes = new Map<number, number>()
  const wanted = search.filter((line, offset) => {
    const value = key(line)
    if (!distinct(value)) return false
    for (const index of positions.get(value) ?? []) votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1)
    return true
  }).length
  const best = [...votes].reduce<[number, number]>((winner, vote) => (vote[1] > winner[1] ? vote : winner), [0, 0])
  const [start, count] = best
  if (count === 0) return similarLineHint(lines, search)
  if (count * 2 < wanted) return undefined
  const matched = search.flatMap((line, offset) => {
    const value = key(line)
    const index = start + offset
    return value !== '' && index >= 0 && index < lines.length && key(lines[index] ?? '') === value ? [index] : []
  })
  const from = matched[0]
  const lastMatched = matched[matched.length - 1]
  if (from === undefined || lastMatched === undefined) return undefined
  const to = Math.min(lastMatched + 1, from + HINT_LINES)
  return [
    'The closest lines in the file:',
    ...lines
      .slice(from, to)
      .map((line, index) => `${from + index + 1}: ${line.length > HINT_LINE_LENGTH ? `${line.slice(0, HINT_LINE_LENGTH)}…` : line}`),
  ].join('\n')
}

/** Levenshtein distance, capped: only used to rank hint candidates. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 40) return Number.POSITIVE_INFINITY
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0] ?? 0
    previous[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j] ?? 0
      previous[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
      diagonal = above
    }
  }
  return previous[b.length] ?? Number.POSITIVE_INFINITY
}

/**
 * The hint for a near miss inside one line (a typo in `oldString`), which
 * carries no verbatim line for the vote above to count.
 */
function similarLineHint(lines: string[], search: string[]): string | undefined {
  const key = (line: string): string => normalizeForMatch(line).replace(/\s+/g, ' ').trim()
  const probe = search.map(key).find((line) => /[\p{L}\p{N}]/u.test(line))
  if (probe === undefined) return undefined
  const best = lines.reduce<{ index: number; distance: number }>((winner, line, index) => {
    const candidate = key(line)
    if (!/[\p{L}\p{N}]/u.test(candidate)) return winner
    const distance = editDistance(probe, candidate)
    return distance < winner.distance ? { index, distance } : winner
  }, { index: -1, distance: Number.POSITIVE_INFINITY })
  if (best.index < 0 || best.distance > Math.max(4, Math.ceil(probe.length / 3))) return undefined
  const from = Math.max(0, best.index - 1)
  const to = Math.min(lines.length, best.index + 2)
  return [
    'The closest lines in the file:',
    ...lines
      .slice(from, to)
      .map((line, index) => `${from + index + 1}: ${line.length > HINT_LINE_LENGTH ? `${line.slice(0, HINT_LINE_LENGTH)}…` : line}`),
  ].join('\n')
}

/**
 * Find `oldString` in `source` and return the rewritten content.
 *
 * @param source - the file's current text, exactly as on disk.
 * @param oldString - text to find; CRLF inside it is normalised away.
 * @param newString - replacement text.
 * @param replaceAll - replace every occurrence instead of requiring exactly one.
 */
export function applyEdit(source: string, oldString: string, newString: string, replaceAll: boolean): EditResult {
  if (oldString.length === 0) return { ok: false, reason: 'empty' }

  // Strings that differ only in `\r` ask to change the line endings themselves,
  // so they apply to the exact bytes.
  const endingsOnly = oldString.replaceAll('\r', '') === newString.replaceAll('\r', '')
  const { matches, replace } = endingsOnly
    ? { matches: findOccurrences(source, oldString), replace: (): string => newString }
    : matchView(source, oldString, newString)

  const replacements = matches.length
  if (replacements === 0) return { ok: false, reason: 'not-found', hint: missHint(source, oldString, newString) }
  if (replacements > 1 && !replaceAll) return { ok: false, reason: 'ambiguous', occurrences: replacements }

  const used = replaceAll ? matches : matches.slice(0, 1)
  const content = used
    .toReversed()
    .reduce((text, match) => `${text.slice(0, match.start)}${replace(match)}${text.slice(match.end)}`, source)
  if (content === source) return { ok: false, reason: 'unchanged' }
  return { ok: true, content, replacements }
}

/** The message a failed edit returns to the model. */
export function editFailureMessage(path: string, result: EditFailure): string {
  if (result.reason === 'empty') return 'oldString must not be empty. Use write to create or overwrite a file.'
  if (result.reason === 'ambiguous') {
    return `Found ${result.occurrences} matches for oldString in ${path}, but expected exactly one. Add more surrounding context to make oldString unique, or set replaceAll to true to replace every occurrence.`
  }
  if (result.reason === 'unchanged') {
    return `No changes to apply: the edit leaves ${path} unchanged. Line endings follow the file; to change them, write \\r explicitly in oldString or newString.`
  }
  const base = `Could not find oldString in ${path}. It must match exactly, including whitespace and indentation.`
  return result.hint === undefined ? base : `${base}\n\n${result.hint}`
}

/** One matched span, as byte offsets into the source string. */
export interface Match {
  readonly start: number
  readonly end: number
}

/** The outcome of one edit attempt. */
export type EditResult = EditSuccess | EditFailure

/** The edit found its text and produced the file's new content. */
export interface EditSuccess {
  readonly ok: true
  readonly content: string
  readonly replacements: number
}

/** The edit refused, naming what was wrong. */
export interface EditFailure {
  readonly ok: false
  readonly reason: 'empty' | 'not-found' | 'ambiguous' | 'unchanged'
  readonly occurrences?: number
  readonly hint?: string
}
