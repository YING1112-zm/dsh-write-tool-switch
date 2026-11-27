// The transcript card: the Host renders a tool call from
// `output.presentationMeta(...)`, and a tool that returns only `path` there
// shows up as a bare call line. Plugin mode must show the same
// "写入 +N -M" / "编辑 +N -M" card the built-in write and edit do.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { makeEditTool } from '../lib/edit.js'
import { makeWriteTool } from '../lib/write.js'
import { createTools } from '../lib/tools.js'
import { createMode } from '../lib/mode.js'
import { normalizePath } from '../lib/paths.js'
import { makeUnsafe } from '../lib/keyedMutex.js'
import { hunkDiffs } from '../lib/shared.js'

const CONFIG = { toolNames: { write: 'write_safe', edit: 'edit_safe' } }

async function scratch(name) {
  const root = join(tmpdir(), `nwc-card-${name}-${process.pid}-${Math.random().toString(36).slice(2)}`)
  await mkdir(root, { recursive: true })
  return root
}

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

/** The Host refuses a value that does not round-trip or that carries control characters. */
function wireViolation(value) {
  const json = JSON.stringify(value)
  if (json === undefined) return 'not JSON'
  if (JSON.stringify(JSON.parse(json)) !== json) return 'not lossless'
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(json) ? 'control character' : undefined
}

test('write_safe creating a file shows no diff, like the built-in', async () => {
  const root = await scratch('create')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const { write } = harness(path)
    const value = await write.execute({ file_path: path, content: 'const a = 1\n' }, {})
    const meta = write.output.presentationMeta({}, value)
    assert.equal(meta.operation, 'create')
    assert.equal(meta.path, path)
    assert.deepEqual(meta.diffs, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('write_safe overwriting a file shows a diff card', async () => {
  const root = await scratch('update')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const { write } = harness(path)
    await write.execute({ file_path: path, content: 'const a = 1\nconst b = 2\n' }, {})
    const value = await write.execute({ file_path: path, content: 'const a = 9\nconst b = 2\n' }, {})
    const meta = write.output.presentationMeta({}, value)
    assert.equal(meta.operation, 'update')
    assert.equal(meta.diffs.length, 1)
    assert.equal(meta.diffs[0].path, path)
    assert.ok(meta.diffs[0].oldText.includes('const a = 1'), meta.diffs[0].oldText)
    assert.ok(meta.diffs[0].newText.includes('const a = 9'), meta.diffs[0].newText)
    assert.equal(wireViolation(meta), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('edit_safe shows a diff card with both sides', async () => {
  const root = await scratch('edit')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'const first = 1\nconst target = 2\nconst third = 3\n', 'utf8')
    const { edit } = harness(path)
    const value = await edit.execute({ file_path: path, old_string: 'const target = 2', new_string: 'const target = 42' }, {})
    const meta = edit.output.presentationMeta({}, value)
    assert.equal(meta.path, path)
    assert.equal(meta.diffs.length, 1)
    assert.ok(meta.diffs[0].oldText.includes('const target = 2'))
    assert.ok(meta.diffs[0].newText.includes('const target = 42'))
    assert.ok(meta.diffs[0].oldText.includes('const first = 1'), 'context is included')
    assert.equal(wireViolation(meta), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the card diff carries no carriage return for a CRLF file', async () => {
  const root = await scratch('crlf')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'const a = 1\r\nconst b = 2\r\n', 'utf8')
    const { edit } = harness(path)
    const value = await edit.execute({ file_path: path, old_string: 'const a = 1', new_string: 'const a = 9' }, {})
    const meta = edit.output.presentationMeta({}, value)
    assert.equal(JSON.stringify(meta).includes('\\r'), false, JSON.stringify(meta))
    assert.equal(wireViolation(meta), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('presentCall uses a card kind the Host knows', async () => {
  const root = await scratch('call')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const { write, edit } = harness(path)
    const writeCall = write.presentCall({ file_path: path, content: 'x' })
    const editCall = edit.presentCall({ file_path: path, old_string: 'a', new_string: 'b' })
    // The Host's card kinds are `generic`, `search`, `workflow`, ... — `diff` is
    // not one of them, so a diff is declared in presentationMeta instead.
    assert.equal(writeCall.card, 'generic')
    assert.equal(editCall.card, 'generic')
    assert.ok(writeCall.title.includes('Write'))
    assert.ok(editCall.title.includes('Edit'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('hunkDiffs bounds the changed region to one hunk with context', () => {
  const before = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'].join('\n')
  const after = ['one', 'two', 'three', 'four', 'FIVE', 'six', 'seven', 'eight'].join('\n')
  const [hunk] = hunkDiffs('a.ts', before, after)
  assert.equal(hunk.oldText.includes('FIVE'), false)
  assert.equal(hunk.newText.includes('FIVE'), true)
  assert.ok(hunk.oldText.includes('three'), 'three lines of context above')
  assert.ok(hunk.oldText.includes('seven'), 'three lines of context below')
  assert.equal(hunk.oldText.includes('one'), false, 'lines outside the window are dropped')
})
