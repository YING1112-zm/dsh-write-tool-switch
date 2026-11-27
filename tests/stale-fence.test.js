// The staleness fence: a write whose content was computed from one version of a
// file must not land on top of a newer one.
import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { fileState, publishInPlace, writeInPlace } from '../lib/publication.js'
import { normalizePath } from '../lib/paths.js'

async function scratch(name) {
  const root = join(tmpdir(), `nwc-fence-${name}-${process.pid}-${Math.random().toString(36).slice(2)}`)
  await mkdir(root, { recursive: true })
  return root
}

test('a write fenced on a stale state is refused, not applied', async () => {
  const root = await scratch('refuse')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'version one\n', 'utf8')
    const expected = await fileState(path)
    // Someone else rewrites the file after the state was taken.
    await writeFile(path, 'version two from someone else\n', 'utf8')
    const result = await writeInPlace(path, 'version three\n', expected)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'stale')
    assert.equal(await readFile(path, 'utf8'), 'version two from someone else\n', 'the newer content survives')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unchanged file accepts the fenced write', async () => {
  const root = await scratch('accept')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'version one\n', 'utf8')
    const expected = await fileState(path)
    const result = await writeInPlace(path, 'version two\n', expected)
    assert.equal(result.ok, true)
    assert.equal(await readFile(path, 'utf8'), 'version two\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('publishInPlace reports stale instead of overwriting', async () => {
  const root = await scratch('publish')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'one\n', 'utf8')
    const expected = await fileState(path)
    await appendFile(path, 'two\n', 'utf8')
    const result = await publishInPlace(path, 'three\n', { expected })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'stale')
    assert.equal(await readFile(path, 'utf8'), 'one\ntwo\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unfenced write still works, for a file replaced wholesale', async () => {
  const root = await scratch('unfenced')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'old\n', 'utf8')
    const result = await publishInPlace(path, 'new\n')
    assert.equal(result.ok, true)
    assert.equal(await readFile(path, 'utf8'), 'new\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a fence survives a read-only check and keeps the identity', async () => {
  const root = await scratch('identity')
  const path = normalizePath(join(root, 'a.ts'))
  try {
    await writeFile(path, 'before\n', 'utf8')
    const before = await stat(path)
    const expected = await fileState(path)
    await writeInPlace(path, 'after\n', expected)
    const after = await stat(path)
    assert.equal(after.ino, before.ino, 'the file kept its identity')
    assert.equal(await readFile(path, 'utf8'), 'after\n')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
