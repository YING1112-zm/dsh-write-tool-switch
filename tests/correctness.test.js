// Regression tests for the two defects the live NestJS run found:
//
//   P0  a write reported success while the disk held the old content
//   P3  the result did not show what was matched
//
// Both are tested against the real publisher and the real tool bodies, with the
// Host stubbed only at the seam the tools call.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createTools } from '../lib/tools.js'
import { makeEditTool } from '../lib/edit.js'
import { makeWriteTool } from '../lib/write.js'
import { createMode } from '../lib/mode.js'
import { normalizePath } from '../lib/paths.js'
import { makeUnsafe } from '../lib/keyedMutex.js'

/** A temp directory, removed by the caller. */
async function scratch(name) {
  const root = join(tmpdir(), `nwc-${name}-${process.pid}-${Math.random().toString(36).slice(2)}`)
  await mkdir(root, { recursive: true })
  return root
}

/** The Host context the tools see, with only the seams they use. */
function host(path) {
  return {
    emitted: [],
    fs: {
      processPath: () => path,
      resolve: async () => ({ targetKey: normalizePath(path), displayPath: path }),
      writeText: async () => ({}),
      editText: async () => ({}),
    },
    waterfall: async () => undefined,
    emit(...args) {
      this.emitted.push(args)
    },
  }
}

/** The tool dependencies, wired to the real publisher. */
function deps(path) {
  const config = { enabled: true, wantTouch: false }
  const mode = createMode('plugin')
  const tools = createTools({ config, mode, log: { debug() {}, write() {} } })
  const locks = makeUnsafe()
  return {
    publish: tools.publish,
    previous: tools.previous,
    confirm: tools.confirm,
    withPathLock: (absolute, job) => locks.withLock(absolute)(job),
    isBusy: tools.isBusy,
  }
}

const CONFIG = { toolNames: { write: 'write_safe', edit: 'edit_safe' } }

test('write_safe reports the bytes and lines it wrote', async () => {
  const root = await scratch('write-size')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const ctx = host(path)
    const tool = makeWriteTool({ ctx, config: CONFIG, tools: deps(path) })
    const value = await tool.execute({ file_path: path, content: 'const a = 1\nconst b = 2\n' }, {})
    assert.equal(value.operation, 'create')
    assert.equal(value.bytes, 24)
    assert.equal(value.lines, 3, 'two newlines means three lines')
    const text = tool.output.render({ file_path: path, content: '' }, value)[0].text
    assert.ok(text.includes('24 bytes, 3 lines'), text)
    assert.equal(await readFile(path, 'utf8'), 'const a = 1\nconst b = 2\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('write_safe fails loudly when the file does not hold the new content afterwards', async () => {
  const root = await scratch('write-lie')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const ctx = host(path)
    const tools = deps(path)
    // A publisher that claims success but writes nothing — the shape of the
    // defect the live run hit.
    const lying = { ...tools, publish: async () => ({ outcome: {}, published: 'in-place' }) }
    const tool = makeWriteTool({ ctx, config: CONFIG, tools: lying })
    await writeFile(path, 'old content\n', 'utf8')
    await assert.rejects(
      () => tool.execute({ file_path: path, content: 'new content\n' }, {}),
      /does not hold the requested content/,
    )
    assert.equal(await readFile(path, 'utf8'), 'old content\n', 'the old file is untouched')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('edit_safe shows what changed, as a diff', async () => {
  const root = await scratch('edit-excerpt')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const source = [
      '// the token lives here',
      'const first = 1',
      'const second = 2',
      'const ADMIN = Symbol(1)',
      'const third = 3',
      'const fourth = 4',
      '',
    ].join('\n')
    await writeFile(path, source, 'utf8')
    const ctx = host(path)
    const tool = makeEditTool({ ctx, config: CONFIG, tools: deps(path) })
    const value = await tool.execute({ file_path: path, old_string: 'const ADMIN = Symbol(1)', new_string: 'const ADMIN = Symbol.for(1)' }, {})
    assert.equal(value.replacements, 1)
    const patch = value.files[0].patch
    assert.ok(patch.includes('-const ADMIN = Symbol(1)'), patch)
    assert.ok(patch.includes('+const ADMIN = Symbol.for(1)'), patch)
    assert.ok(patch.includes(' const first = 1'), 'context above is shown')
    assert.ok(patch.includes(' const fourth = 4'), 'context below is shown')
    const text = tool.output.render({ file_path: path, old_string: '', new_string: '', replace_all: false }, value)[0].text
    assert.equal(text.split('\n')[0], `Edited ${path} (1 replacement)`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an edit matched inside a comment is visible in the result', async () => {
  const root = await scratch('edit-comment')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, '// TODO: rename\nconst a = 1\n', 'utf8')
    const ctx = host(path)
    const tool = makeEditTool({ ctx, config: CONFIG, tools: deps(path) })
    const value = await tool.execute({ file_path: path, old_string: 'TODO', new_string: 'DONE' }, {})
    const patch = value.files[0].patch
    assert.ok(patch.includes('-// TODO: rename'), `the old comment is shown:\n${patch}`)
    assert.ok(patch.includes('+// DONE: rename'), `the new comment is shown:\n${patch}`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('edit_safe fails loudly when the file does not hold the result afterwards', async () => {
  const root = await scratch('edit-lie')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'const a = 1\n', 'utf8')
    const ctx = host(path)
    const tools = deps(path)
    const lying = { ...tools, publish: async () => ({ outcome: {}, published: 'in-place' }) }
    const tool = makeEditTool({ ctx, config: CONFIG, tools: lying })
    await assert.rejects(
      () => tool.execute({ file_path: path, old_string: 'const a = 1', new_string: 'const a = 2' }, {}),
      /does not hold the result afterwards/,
    )
    assert.equal(await readFile(path, 'utf8'), 'const a = 1\n', 'the old file is untouched')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a stale in-memory snapshot cannot overwrite newer disk content', async () => {
  const root = await scratch('stale')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    const ctx = host(path)
    const tools = deps(path)
    // The tools must read the disk, not a snapshot handed to them earlier.
    await writeFile(path, 'first version\n', 'utf8')
    const tool = makeWriteTool({ ctx, config: CONFIG, tools })
    await writeFile(path, 'second version from another process\n', 'utf8')
    const value = await tool.execute({ file_path: path, content: 'third version\n' }, {})
    assert.equal(value.operation, 'update', 'the file already existed on disk')
    assert.equal(await readFile(path, 'utf8'), 'third version\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
