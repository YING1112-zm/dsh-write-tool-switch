// Unit tests: literal text matching for the edit tool.
//
// Every case here is one a real repo produced: CRLF files on Windows, a model
// that always writes LF, indentation the model re-indented, typographic
// punctuation pasted from prose, and a multi-line old_string that spans the
// whole DTO.
import assert from 'node:assert/strict'
import test from 'node:test'

import { applyEdit, editFailureMessage, missHint, lineEnding } from '../lib/match.js'

/** A file whose lines end the way Windows tooling writes them, final newline included. */
const crlf = (...lines) => lines.map((line) => `${line}\r\n`).join('')
const lf = (...lines) => `${lines.join('\n')}\n`

test('a multi-line old_string written with LF matches a CRLF file', () => {
  // The exact situation that blocked the ClassDto edit: the model sends LF, the
  // file is CRLF, and the hunk spans many lines.
  const source = crlf(
    'export class ClassDto {',
    '  @ApiProperty()',
    '  name: string',
    '',
    '  @ApiProperty()',
    '  projectId: string',
    '}',
  )
  const oldString = '  @ApiProperty()\n  name: string\n\n  @ApiProperty()\n  projectId: string'
  const newString = [
    '  @ApiProperty()',
    '  @IsNotEmpty({ message: CLASS_NAME_REQUIRED })',
    '  name: string',
    '',
    '  @ApiProperty()',
    '  @IsNotEmpty({ message: PROJECT_REQUIRED })',
    '  projectId: string',
  ].join('\n')
  const result = applyEdit(source, oldString, newString, false)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.replacements, 1)
  // The lines it did not touch keep their CRLF ending byte for byte.
  assert.ok(result.content.startsWith('export class ClassDto {\r\n'), 'the untouched first line keeps CRLF')
  assert.ok(result.content.endsWith('}\r\n'), 'the last line keeps its ending')
  // Inserted lines take the file's own ending, so the whole file stays CRLF.
  assert.ok(!/[^\r]\n/.test(result.content), 'no bare LF is introduced into a CRLF file')
  assert.ok(result.content.includes('CLASS_NAME_REQUIRED'), 'the new text landed')
})

test('an LF file stays an LF file after an edit', () => {
  const source = lf('const a = 1', 'const b = 2')
  const result = applyEdit(source, 'const b = 2', 'const b = 3', false)
  assert.equal(result.ok, true)
  assert.equal(result.content, lf('const a = 1', 'const b = 3'))
  assert.ok(!result.content.includes('\r'), 'no CRLF is introduced into an LF file')
})

test('a mixed-ending file keeps each untouched line\'s own ending', () => {
  const source = 'one\r\ntwo\nthree\r\nfour\n'
  const result = applyEdit(source, 'two\nthree\r\n', 'TWO\nTHREE\r\n', false)
  assert.equal(result.ok, true)
  assert.equal(result.content, 'one\r\nTWO\nTHREE\r\nfour\n', 'the replacement lines reuse the region endings')
})

test('trailing whitespace differences still match', () => {
  const source = crlf('  name: string   ', '  age: number\t')
  const result = applyEdit(source, '  name: string\n  age: number', '  name: string\n  age = 0', false)
  assert.equal(result.ok, true)
  assert.ok(result.content.includes('age = 0'), 'the replacement landed')
})

test('an old_string with different indentation still matches', () => {
  const source = crlf('    name: string', '    age: number')
  const result = applyEdit(source, '    name: string\n    age: number', '    name: string\n    age: string', false)
  assert.equal(result.ok, true)
})

test('leading indentation that differs only by width is not guessed', () => {
  // Codex stops at trailing whitespace; indentation that is actually different
  // is a real difference, so a miss must be reported rather than written.
  const source = crlf('    name: string', '    age: number')
  const result = applyEdit(source, 'name: string\nage: number', 'x', false)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-found')
})

test('typographic quotes and dashes fold to ASCII', () => {
  const source = lf('const label = "班级\u2014名称"', 'const note = \u2018draft\u2019')
  const result = applyEdit(source, `const label = "班级-名称"\nconst note = 'draft'`, 'const label = "班级-名称"\nconst note = "final"', false)
  assert.equal(result.ok, true)
})

test('line-ending-only edits apply to the exact bytes', () => {
  const source = 'a\r\nb\r\n'
  const result = applyEdit(source, 'a\r\nb', 'a\nb', false)
  assert.equal(result.ok, true)
  assert.equal(result.content, 'a\nb\r\n')
})

test('a repeated old_string is ambiguous unless replace_all is set', () => {
  const source = lf('x = 1', 'y = 2', 'x = 1')
  const once = applyEdit(source, 'x = 1', 'x = 9', false)
  assert.equal(once.ok, false)
  assert.equal(once.reason, 'ambiguous')
  assert.equal(once.occurrences, 2)

  const all = applyEdit(source, 'x = 1', 'x = 9', true)
  assert.equal(all.ok, true)
  assert.equal(all.replacements, 2)
  assert.equal(all.content, lf('x = 9', 'y = 2', 'x = 9'))
})

test('a miss reports the closest lines with their numbers', () => {
  const source = lf(
    'export class ClassDto {',
    '  @ApiProperty()',
    '  name: string',
    '',
    '  @ApiProperty()',
    '  projectId: string',
    '}',
  )
  const result = applyEdit(source, '  @ApiProperty()\n  className: string', '  name: string', false)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-found')
  const message = editFailureMessage('src/class.dto.ts', result)
  assert.ok(message.includes('Could not find oldString'), 'the failure names the problem')
  assert.ok(/^\s*\d+: /m.test(message), `the hint numbers the lines:\n${message}`)
})

test('a miss whose replacement is already present says so', () => {
  const source = lf('const label = "班级名称不能为空"', 'const other = 1')
  // The model already applied this edit earlier in the turn.
  const result = applyEdit(source, 'const label = "old"', 'const label = "班级名称不能为空"', false)
  assert.equal(result.ok, false)
  assert.ok(result.hint?.includes('already in the file'), result.hint)
})

test('an empty old_string is rejected with a usable message', () => {
  const result = applyEdit(lf('a'), '', 'b', false)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty')
  assert.ok(editFailureMessage('p', result).includes('Use write'))
})

test('the matcher never panics on a pattern longer than the file', () => {
  const result = applyEdit(lf('one'), 'a\nb\nc\nd', 'x', false)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-found')
})

test('helper behaviour', () => {
  assert.equal(lineEnding('a\r\nb\r\n'), '\r\n')
  assert.equal(lineEnding('a\nb\n'), '\n')
  assert.equal('a\r\nb'.replaceAll('\r\n', '\n'), 'a\nb')
  assert.equal(missHint('one\ntwo', '完全不相干的文字', 'x'), undefined, 'no honest guess yields no hint')
})
