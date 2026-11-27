// The line counts must not depend on which publication path ran.
//
// The Host's own atomic write reports no before/after, so a row that borrowed
// them from the publication outcome lost its counts whenever the in-place write
// fell back to it. Both paths must produce the same card.
import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { makeWriteTool } from '../lib/write.js'
import { makeEditTool } from '../lib/edit.js'
import { createTools } from '../lib/tools.js'
import { createMode } from '../lib/mode.js'
import { normalizePath } from '../lib/paths.js'
import { makeUnsafe } from '../lib/keyedMutex.js'

const CONFIG = { toolNames: { write: 'write_safe', edit: 'edit_safe' } }

async function scratch(name) {
  const root = join(tmpdir(), `nwc-counts-${name}-${process.pid}-${Math.random().toString(36).slice(2)}`)
  await mkdir(root, { recursive: true })
  return root
}

/**
 * A tool wired to the real publisher.
 *
 * @param path - the file under test.
 * @param failInPlace - when true the in-place publisher cannot open the file,
 *   which is how a real call reaches the Host's atomic fallback.
 */
function harness(path, atomicMode) {
  const content = { text: undefined }
  const ctx = {
    fs: {
      processPath: () => path,
      resolve: async () => ({ targetKey: normalizePath(path), displayPath: path }),
      // The Host's atomic write publishes for real, and its outcome carries a
      // `before` that is NOT the file's real prior text (the Host reports the
      // value it resolved for its own tool, which a plugin tool never sees).
      // Reading counts from this outcome is the defect.
      writeText: async (_target, text) => {
        const { writeFile } = await import('node:fs/promises')
        await writeFile(path, text, 'utf8')
        return { operation: 'update', before: '', after: text }
      },
      // The Host's edit publishes the whole rewritten text and reports no
      // before/after, the same shape as writeText.
      editText: async (_target, policy) => {
        const { writeFile } = await import('node:fs/promises')
        await writeFile(path, policy.newString, 'utf8')
        return { operation: 'update' }
      },
    },
    waterfall: async () => undefined,
    emit() {},
  }
  void content
  const tools = createTools({ config: { enabled: true, wantTouch: false }, mode: createMode(atomicMode ? 'native' : 'plugin'), log: { debug() {}, write() {} } })
  const locks = makeUnsafe()
  const deps = {
    publish: tools.publish,
    previous: tools.previous,
    confirm: tools.confirm,
    withPathLock: (absolute, job) => locks.withLock(absolute)(job),
    isBusy: tools.isBusy,
  }
  return { write: makeWriteTool({ ctx, config: CONFIG, tools: deps }), edit: makeEditTool({ ctx, config: CONFIG, tools: deps }) }
}

/** The counts a settled row would show. */
function countsOf(tool, value) {
  const meta = tool.output.presentationMeta({}, value)
  const hunks = meta.diffs ?? []
  if (hunks.length === 0) return null
  let additions = 0
  let deletions = 0
  for (const hunk of hunks) {
    const before = typeof hunk.oldText === 'string' ? hunk.oldText.split('\n') : []
    const after = typeof hunk.newText === 'string' ? hunk.newText.split('\n') : []
    const remaining = new Map()
    for (const line of before) remaining.set(line, (remaining.get(line) ?? 0) + 1)
    for (const line of after) {
      const count = remaining.get(line) ?? 0
      if (count > 0) remaining.set(line, count - 1)
      else additions += 1
    }
    for (const count of remaining.values()) deletions += count
  }
  return { additions, deletions }
}

test('an overwrite reports before and after on the in-place path', async () => {
  const root = await scratch('inplace')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'one\ntwo\nthree\n', 'utf8')
    const { write } = harness(path, false)
    const value = await write.execute({ file_path: path, content: 'one\nTWO\nthree\n' }, {})
    assert.equal(value.operation, 'update')
    assert.equal(value.before, 'one\ntwo\nthree\n')
    assert.equal(value.after, 'one\nTWO\nthree\n')
    assert.deepEqual(countsOf(write, value), { additions: 1, deletions: 1 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an overwrite reports before and after on the atomic fallback too', async () => {
  const root = await scratch('atomic')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'one\ntwo\nthree\n', 'utf8')
    // `native` mode publishes through the Host, whose writeText reports no
    // before/after; the row must still show its counts.
    const { write } = harness(path, true)
    const value = await write.execute({ file_path: path, content: 'one\nTWO\nthree\n' }, {})
    assert.equal(value.operation, 'update')
    assert.equal(value.before, 'one\ntwo\nthree\n', 'the tool must report what it read')
    assert.equal(value.after, 'one\nTWO\nthree\n')
    assert.deepEqual(countsOf(write, value), { additions: 1, deletions: 1 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('creating a file reports no diff, on either path', async () => {
  for (const nativeMode of [false, true]) {
    const root = await scratch(`create-${nativeMode}`)
    const path = normalizePath(join(root, 'new.ts'))
    try {
      const { write } = harness(path, nativeMode)
      const value = await write.execute({ file_path: path, content: 'const a = 1\n' }, {})
      assert.equal(value.operation, 'create')
      assert.equal(value.before, null)
      assert.deepEqual(countsOf(write, value), null, 'a create has nothing to diff against')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('an edit reports before and after on the atomic fallback', async () => {
  const root = await scratch('edit-atomic')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'const first = 1\nconst target = 2\n', 'utf8')
    const { edit } = harness(path, true)
    const value = await edit.execute({ file_path: path, old_string: 'const target = 2', new_string: 'const target = 42' }, {})
    assert.equal(value.before, 'const first = 1\nconst target = 2\n')
    assert.equal(value.after, 'const first = 1\nconst target = 42\n')
    assert.deepEqual(countsOf(edit, value), { additions: 1, deletions: 1 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
