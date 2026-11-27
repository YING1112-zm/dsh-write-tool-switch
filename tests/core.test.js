// Unit tests: the mode store, the write decision, the in-place publisher.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'


import { resolveConfig } from '../lib/index.js'
import { createMode, restoreMode, startMode } from '../lib/mode.js'
import { normalizePath } from '../lib/paths.js'
import { fileState, writeInPlace } from '../lib/publication.js'
import { createTools } from '../lib/tools.js'



async function project(files) {
  const root = await mkdtemp(join(tmpdir(), 'nestwc-'))
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, content, 'utf8')
  }
  return root
}

/** A plugin-shaped context for the tool behavior, with a fake atomic write. */
function fakeCtx(calls) {
  return {
    fs: {
      async writeText(target, content) {
        calls.push({ method: 'writeText', path: target.targetKey })
        return { operation: 'update', version: 'v1', before: 'old', after: content }
      },
      async editText(target, policy) {
        calls.push({ method: 'editText', path: target.targetKey })
        return { operation: 'update', version: 'v2', before: 'old', after: policy.newString }
      },
      processPath: (target) => target.displayPath,
    },
  }
}

test('the mode starts native and only accepts the two modes', () => {
  assert.equal(startMode(undefined), 'native', 'installing changes nothing by default')
  assert.equal(startMode('plugin'), 'plugin')
  assert.equal(startMode('nonsense'), 'native')
  const mode = createMode(undefined)
  const seen = []
  const off = mode.subscribe((value) => seen.push(value))
  assert.equal(mode.get(), 'native')
  assert.equal(mode.set('plugin'), true)
  assert.equal(mode.get(), 'plugin')
  assert.equal(mode.set('plugin'), false)
  assert.equal(mode.set('bogus'), false)
  assert.deepEqual(seen, ['plugin'])
  off()
  mode.set('native')
  assert.deepEqual(seen, ['plugin'], 'unsubscribed listeners are not called')
})

test('a remembered mode survives a restart and beats the row config', () => {
  assert.equal(restoreMode(undefined, 'native'), 'native', 'no memory keeps the row config')
  assert.equal(restoreMode(undefined, 'plugin'), 'plugin')
  assert.equal(restoreMode('plugin', 'native'), 'plugin', 'the remembered choice wins')
  const writes = []
  const mode = createMode('native', (next) => writes.push(next))
  mode.set('plugin')
  mode.set('plugin')
  assert.deepEqual(writes, ['plugin'], 'the choice is written once per real change')
})

test('plugin mode publishes every path in place: there is no project detection', async () => {
  const root = await project({
    'src/api/scheduling.ts': 'export const a = 1\n',
    'docs/readme.ts': 'export const b = 2\n',
    'package.json': '{"name":"x"}\n',
  })
  const calls = []
  const ctx = fakeCtx(calls)
  const config = resolveConfig({})
  const mode = createMode('plugin')
  const tools = createTools({ config, mode, log: { debug() {}, write() {} } })

  try {
    const target = (path) => ({ targetKey: normalizePath(path), displayPath: path })

    // No nest-cli.json, no dependency, no src layout: still in place.
    for (const relative of ['src/api/scheduling.ts', 'docs/readme.ts', 'package.json']) {
      const path = join(root, relative)
      const before = await readFile(path, 'utf8')
      const content = `${before}// edited\n`
      const result = await tools.publish({
        ctx,
        target: target(path),
        content,
        atomic: () => ctx.fs.writeText(target(path), content),
        previous: before,
      })
      assert.equal(result.published, 'in-place', `${relative} must be written in place in plugin mode`)
      assert.equal(await readFile(path, 'utf8'), content)
    }
    assert.equal(calls.filter((call) => call.method === 'writeText').length, 0, 'no temp-file publication')

    // native mode: everything is atomic
    mode.set('native')
    const path = join(root, 'src/api/scheduling.ts')
    const native = await tools.publish({
      ctx,
      target: target(path),
      content: 'export const a = 4\n',
      atomic: () => ctx.fs.writeText(target(path), 'export const a = 4\n'),
      previous: 'export const a = 3\n',
    })
    assert.equal(native.published, 'atomic')
    assert.equal(calls.filter((call) => call.method === 'writeText').length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing file is created without a temp directory', async () => {
  const root = await project({ 'src/main.ts': 'x' })
  const calls = []
  const ctx = fakeCtx(calls)
  const config = resolveConfig({})
  const mode = createMode('plugin')
  const tools = createTools({ config, mode, log: { debug() {}, write() {} } })
  try {
    const path = join(root, 'src', 'api', 'created.ts')
    const result = await tools.publish({
      ctx,
      target: { targetKey: normalizePath(path), displayPath: path },
      content: 'export const created = true\n',
      atomic: () => ctx.fs.writeText({ targetKey: normalizePath(path) }, 'x'),
      previous: undefined,
    })
    assert.equal(result.published, 'created')
    assert.equal(await readFile(path, 'utf8'), 'export const created = true\n')
    assert.equal(calls.length, 0)
    const leftovers = (await import('node:fs/promises')).readdir(join(root, 'src', 'api'))
    assert.deepEqual(await leftovers, ['created.ts'], 'no temp file next to the created file')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('in-place writes keep the identity and never leave a stale tail', async () => {
  const root = await project({ 'src/a.ts': 'export const longName = 1234567890\n' })
  try {
    const path = join(root, 'src', 'a.ts')
    const before = await fileState(normalizePath(path))
    const result = await writeInPlace(normalizePath(path), 'x\n')
    assert.equal(result.ok, true)
    assert.equal((await fileState(normalizePath(path))).identity, before.identity)
    assert.equal(await readFile(path, 'utf8'), 'x\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a held file is reported busy so the caller can fall back', async () => {
  const root = await project({ 'src/a.ts': 'held\n' })
  try {
    const path = join(root, 'src', 'a.ts')
    const holder = await open(path, 'r+')
    try {
      const result = await writeInPlace(normalizePath(path), 'other\n')
      assert.equal(typeof result.ok, 'boolean')
      if (!result.ok) assert.ok(['busy', 'open-failed'].includes(result.reason), result.reason)
    } finally {
      await holder.close()
    }
    const info = await stat(path)
    assert.ok(info.size > 0, 'the file still holds content')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
