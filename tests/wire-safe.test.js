// Regression tests for the defects the 2.2.1 NestJS review reported.
//
//   A. an edit over a CRLF file produced text the Host refused as "not lossless
//      JSON", so a successful write was reported as a failed call
//   B. the changed line appeared twice, once as `+` and once as unchanged
//
// Both are checked at the tool boundary the Host sees, on CRLF input.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { makeEditTool } from '../lib/edit.js'
import { makeWriteTool } from '../lib/write.js'
import { createTools } from '../lib/tools.js'
import { createMode } from '../lib/mode.js'
import { normalizePath } from '../lib/paths.js'
import { makeUnsafe } from '../lib/keyedMutex.js'
import { sanitize } from '../lib/shared.js'

const CONFIG = { toolNames: { write: 'write_safe', edit: 'edit_safe' } }

async function scratch(name) {
  const root = join(tmpdir(), `nwc-wire-${name}-${process.pid}-${Math.random().toString(36).slice(2)}`)
  await mkdir(root, { recursive: true })
  return root
}

/** The tool call, wired to the real publisher. */
function harness(path) {
  const ctx = {
    fs: {
      processPath: () => path,
      resolve: async () => ({ targetKey: normalizePath(path), displayPath: path }),
      writeText: async () => ({}),
      editText: async () => ({}),
    },
    waterfall: async () => undefined,
    emit() {},
  }
  const tools = createTools({ config: { enabled: true, wantTouch: false }, mode: createMode('plugin'), log: { debug() {}, write() {} } })
  const locks = makeUnsafe()
  const deps = {
    publish: tools.publish,
    previous: tools.previous,
    confirm: tools.confirm,
    withPathLock: (absolute, job) => locks.withLock(absolute)(job),
    isBusy: tools.isBusy,
  }
  return {
    edit: makeEditTool({ ctx, config: CONFIG, tools: deps }),
    write: makeWriteTool({ ctx, config: CONFIG, tools: deps }),
  }
}

/**
 * The Host's boundary: the value must round-trip through JSON unchanged, and no
 * string in it may carry a control character other than tab or newline.
 */
function wireViolation(value) {
  const json = JSON.stringify(value)
  if (json === undefined) return 'not JSON'
  if (JSON.stringify(JSON.parse(json)) !== json) return 'not lossless'
  const walk = (node) => {
    if (typeof node === 'string') return /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(node) ? 'control character' : undefined
    if (node === null || typeof node !== 'object') return undefined
    if (!Array.isArray(node)) {
      const prototype = Object.getPrototypeOf(node)
      if (prototype !== Object.prototype && prototype !== null) return 'non-plain object'
    }
    for (const child of Object.values(node)) {
      const why = walk(child)
      if (why !== undefined) return why
    }
    return undefined
  }
  return walk(value) ?? walk(JSON.parse(json))
}

const CRLF = [
  "import { Injectable } from '@nestjs/common';",
  '',
  '@Injectable()',
  'export class FooService {',
  '  find(all: string[]) {',
  '    return all.slice(0, 5);',
  '  }',
  '}',
  '',
].join('\r\n')

test('a multi-line edit over a CRLF file returns a wire-safe value', async () => {
  const root = await scratch('multi')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, CRLF, 'utf8')
    const { edit } = harness(path)
    const value = await edit.execute({
      file_path: path,
      old_string: 'export class FooService {\r\n  find(all: string[]) {\r\n    return all.slice(0, 5);',
      new_string: 'export class FooService {\r\n  find(all: string[]) {\r\n    return all.slice(-5);',
    }, {})
    assert.equal(wireViolation(value), undefined, 'the value must cross the Host boundary')
    assert.equal(wireViolation(edit.output.render({}, value)), undefined, 'the rendered blocks must cross it too')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the rendered text of a CRLF edit carries no carriage return', async () => {
  const root = await scratch('render')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, CRLF, 'utf8')
    const { edit } = harness(path)
    const value = await edit.execute({
      file_path: path,
      old_string: 'export class FooService {\r\n  find(all: string[]) {',
      new_string: 'export class BarService {\r\n  find(all: string[]) {',
    }, {})
    const text = edit.output.render({}, value)[0].text
    assert.equal(text.includes('\r'), false, JSON.stringify(text))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a changed line appears once in the diff, not also as unchanged', async () => {
  const root = await scratch('once')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, CRLF, 'utf8')
    const { edit } = harness(path)
    const value = await edit.execute({
      file_path: path,
      old_string: '    return all.slice(0, 5);',
      new_string: '    return all.slice(0, Number(5));',
    }, {})
    const patch = value.files[0].patch
    const changed = patch.split('\n').filter((line) => /^[+-]/.test(line) && !/^(---|\+\+\+)/.test(line))
    assert.equal(changed.length, 2, `one removal and one addition, got ${JSON.stringify(changed)}`)
    assert.equal(patch.split('return all.slice(0, 5);').length - 1, 1, 'the old line once')
    assert.equal(patch.split('return all.slice(0, Number(5));').length - 1, 1, 'the new line once')
    assert.equal(wireViolation(value), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the diff counts match the lines it shows', async () => {
  const root = await scratch('counts')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, CRLF, 'utf8')
    const { edit } = harness(path)
    const value = await edit.execute({
      file_path: path,
      old_string: 'export class FooService {\r\n  find',
      new_string: 'export class FooService {\r\n  search',
    }, {})
    const patch = value.files[0].patch
    assert.equal(value.files[0].additions, patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).length)
    assert.equal(value.files[0].deletions, patch.split('\n').filter((line) => line.startsWith('-') && !line.startsWith('---')).length)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the result sentence is singular for one replacement and plural for more', async () => {
  const root = await scratch('wording')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    // A single occurrence: "(1 replacement)".
    await writeFile(path, 'const a = 1\nconst b = 2\n', 'utf8')
    const { edit } = harness(path)
    const once = await edit.execute({ file_path: path, old_string: 'const a = 1', new_string: 'const a = 9' }, {})
    assert.equal(edit.output.render({}, once)[0].text.split('\n')[0], `Edited ${path} (1 replacement)`)
    // Two occurrences with replace_all: "(2 replacements)".
    await writeFile(path, 'const a = 1\nconst a = 1\n', 'utf8')
    const twice = await edit.execute({ file_path: path, old_string: 'const a = 1', new_string: 'const a = 2', replace_all: true }, {})
    assert.equal(twice.replacements, 2)
    assert.ok(edit.output.render({}, twice)[0].text.includes('(2 replacements)'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('write_safe also returns a wire-safe value on a CRLF file', async () => {
  const root = await scratch('write')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const { write } = harness(path)
    const value = await write.execute({ file_path: path, content: CRLF }, {})
    assert.equal(wireViolation(value), undefined)
    assert.equal(wireViolation(write.output.render({}, value)), undefined)
    assert.equal(await readFile(path, 'utf8'), CRLF)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sanitize keeps tabs and newlines and drops the rest', () => {
  assert.equal(sanitize('a\r\nb'), 'a\nb')
  assert.equal(sanitize('a\rb'), 'a\nb')
  assert.equal(sanitize('a\tb\nc'), 'a\tb\nc')
  assert.equal(sanitize('a\u0000b\u0001c\u001fd'), 'abcd')
})
