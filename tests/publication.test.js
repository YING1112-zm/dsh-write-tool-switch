// Unit tests for the in-place publisher: identity, no temp file, no stale tail,
// creation, and the busy path. Real file system, no Host needed.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { fileState, publishInPlace, writeInPlace } from '../lib/publication.js'

async function withDir(fn) {
  const directory = await mkdtemp(join(tmpdir(), 'nestwc-'))
  const path = join(directory, 'app.service.ts')
  try {
    return await fn(directory, path)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('keeps the file identity and writes exactly the new content', async () => {
  await withDir(async (_directory, path) => {
    await writeFile(path, 'export const value = 0\n', 'utf8')
    const before = await fileState(path)
    const next = 'export const value = 1\n'
    const result = await writeInPlace(path, next)
    assert.equal(result.ok, true)
    assert.equal((await fileState(path)).identity, before.identity, 'the inode did not change')
    assert.equal(await readFile(path, 'utf8'), next)
  })
})

test('never leaves the previous content behind when the new one is shorter', async () => {
  await withDir(async (_directory, path) => {
    await writeFile(path, 'export const longName = 1234567890\n', 'utf8')
    const result = await writeInPlace(path, 'x\n')
    assert.equal(result.ok, true)
    assert.equal(await readFile(path, 'utf8'), 'x\n', 'no stale bytes after the new content')
  })
})

test('reports a missing file instead of creating one', async () => {
  await withDir(async (_directory, path) => {
    const result = await writeInPlace(path, 'content\n')
    assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: false, reason: 'missing' })
  })
})

test('publishInPlace creates a missing file without any temp file next to it', async () => {
  await withDir(async (directory, path) => {
    const nested = join(directory, 'api', 'created.ts')
    const result = await publishInPlace(nested, 'export const created = true\n')
    assert.equal(result.ok, true)
    assert.equal(result.created, true)
    assert.equal(await readFile(nested, 'utf8'), 'export const created = true\n')
    assert.deepEqual(await readdir(join(directory, 'api')), ['created.ts'], 'no temp directory or file')
  })
})

test('publishInPlace keeps the identity of an existing file', async () => {
  await withDir(async (_directory, path) => {
    await writeFile(path, 'old\n', 'utf8')
    const before = await stat(path, { bigint: true })
    const result = await publishInPlace(path, 'new\n')
    const after = await stat(path, { bigint: true })
    assert.equal(result.ok, true)
    assert.equal(result.created, false)
    assert.equal(after.ino, before.ino)
    assert.equal(await readFile(path, 'utf8'), 'new\n')
  })
})

test('a file held against writing never ends up empty', async () => {
  await withDir(async (_directory, path) => {
    await writeFile(path, 'held\n', 'utf8')
    const holder = await open(path, 'r')
    try {
      const result = await writeInPlace(path, 'other\n')
      if (!result.ok) assert.ok(['busy', 'open-failed'].includes(result.reason), result.reason)
    } finally {
      await holder.close()
    }
    assert.ok((await stat(path)).size > 0, 'the file still holds content')
  })
})

void mkdir
