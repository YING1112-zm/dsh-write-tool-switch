// A write that reached the disk must not be reported as a failure because the
// read-back was slow or impossible. The 2.11.0 report saw the extra read push a
// call past the Host's 30s tool timeout while the file was already correct.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { makeWriteTool } from '../lib/write.js'
import { createTools } from '../lib/tools.js'
import { createMode } from '../lib/mode.js'
import { normalizePath } from '../lib/paths.js'
import { makeUnsafe } from '../lib/keyedMutex.js'

const CONFIG = { toolNames: { write: 'write_safe' } }

async function scratch(name) {
  const root = join(tmpdir(), `nwc-confirm-${name}-${process.pid}-${Math.random().toString(36).slice(2)}`)
  await mkdir(root, { recursive: true })
  return root
}

function harness(path, confirmImpl) {
  const ctx = {
    fs: {
      processPath: () => path,
      resolve: async () => ({ targetKey: normalizePath(path), displayPath: path }),
      writeText: async (_t, text) => {
        const { writeFile: w } = await import('node:fs/promises')
        await w(path, text, 'utf8')
        return { operation: 'update' }
      },
      editText: async () => ({ operation: 'update' }),
    },
    waterfall: async () => undefined,
    emit() {},
  }
  const tools = createTools({ config: { enabled: true, wantTouch: false }, mode: createMode('plugin'), log: { debug() {}, write() {} } })
  const locks = makeUnsafe()
  const deps = {
    publish: tools.publish,
    previous: tools.previous,
    confirm: confirmImpl,
    withPathLock: (absolute, job) => locks.withLock(absolute)(job),
    isBusy: tools.isBusy,
  }
  return makeWriteTool({ ctx, config: CONFIG, tools: deps })
}

test('an unreadable read-back keeps the write a success', async () => {
  const root = await scratch('unknown')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'old\n', 'utf8')
    const tool = harness(path, async () => ({ ok: 'unknown' }))
    const value = await tool.execute({ file_path: path, content: 'new\n' }, {})
    assert.equal(value.operation, 'update')
    assert.equal(await readFile(path, 'utf8'), 'new\n', 'the write really landed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a read-back that disagrees still fails loudly', async () => {
  const root = await scratch('mismatch')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'old\n', 'utf8')
    const tool = harness(path, async () => ({ ok: false, actual: 'something else' }))
    await assert.rejects(
      () => tool.execute({ file_path: path, content: 'new\n' }, {}),
      /does not hold the requested content/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a real read-back that matches succeeds', async () => {
  const root = await scratch('match')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'old\n', 'utf8')
    const tool = harness(path, async (targetKey, expected) => {
      const actual = await readFile(targetKey, 'utf8')
      return actual === expected ? { ok: true } : { ok: false, actual }
    })
    const value = await tool.execute({ file_path: path, content: 'new\n' }, {})
    assert.equal(value.after, 'new\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})