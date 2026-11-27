// Package the plugin without spawning npm: build the npm-style tarball
// (package/...) directly, then verify it by extracting and loading it.
import { gzipSync } from 'node:zlib'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// This script's parent is the package root, so the script runs from any checkout.
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..')
// Release output: DSH_PACK_OUT overrides it, the default is D:/dsh-plugins/dist.
const OUT = process.env.DSH_PACK_OUT ?? 'D:/dsh-plugins/dist'
const WORK = join(OUT, '_verify')

// A package that fails verification is never packed.
try {
  const verified = execFileSync(process.execPath, ['scripts/verify.mjs'], { cwd: SRC, encoding: 'utf8' })
  console.log(verified.trim().split('\n').slice(-1)[0])
} catch (error) {
  console.log((error.stdout ?? '').toString().trim())
  console.log('refusing to pack: verification failed')
  process.exit(1)
}

const manifest = JSON.parse(readFileSync(join(SRC, 'package.json'), 'utf8'))
const VERSION = manifest.version

/** Every file the package ships, as `{ name, data, mode }`. */
function collect() {
  const entries = []
  const add = (absolute) => {
    const name = `package/${relative(SRC, absolute).replaceAll(sep, '/')}`
    entries.push({ name, data: readFileSync(absolute), mode: 0o644 })
  }
  add(join(SRC, 'package.json'))
  for (const file of ['client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'README.zh.md']) add(join(SRC, file))
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = join(directory, name)
      if (statSync(absolute).isDirectory()) walk(absolute)
      else add(absolute)
    }
  }
  walk(join(SRC, 'lib'))
  walk(join(SRC, 'locale'))
  walk(join(SRC, 'docs'))
  return entries
}

/** A ustar header for one entry. */
function header(entry) {
  const buffer = Buffer.alloc(512)
  const write = (text, offset, length) => buffer.write(text, offset, length, 'utf8')
  const setSize = (size, offset) => {
    const octal = size.toString(8).padStart(11, '0')
    write(octal, offset - 1, 12)
  }
  write(entry.name, 0, 100)
  write(entry.mode.toString(8).padStart(7, '0'), 100, 8)
  write('0000000', 108, 8)
  write('0000000', 116, 8)
  setSize(entry.data.length, 124)
  write('00000000000 ', 136, 12)
  buffer.fill(0x20, 148, 156)
  write('0', 156, 1)
  write('ustar', 257, 5)
  write('00', 263, 2)
  write('root', 265, 4)
  write('root', 297, 4)
  let checksum = 0
  for (const byte of buffer) checksum += byte
  write(checksum.toString(8).padStart(6, '0'), 148, 6)
  buffer.write(' ', 154, 1, 'utf8')
  return buffer
}

function pad(data) {
  const remainder = data.length % 512
  return remainder === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - remainder)])
}

const entries = collect()
const chunks = []
for (const entry of entries) {
  chunks.push(header(entry), pad(entry.data))
}
chunks.push(Buffer.alloc(1024))
const tarball = gzipSync(Buffer.concat(chunks), { level: 9 })

mkdirSync(OUT, { recursive: true })
for (const name of readdirSync(OUT)) if (name.endsWith('.tgz')) rmSync(join(OUT, name), { force: true })
const target = join(OUT, `dsh-write-tool-switch-${VERSION}.tgz`)
writeFileSync(target, tarball)
console.log(`packed ${entries.length} files -> ${target} (${tarball.length} bytes)`)

rmSync(WORK, { recursive: true, force: true })
mkdirSync(WORK, { recursive: true })
// Verify: extract and load both halves. The system tar is used because it
// ships with Windows 10+ and every mainstream Linux; DSH_TAR_PATH overrides
// it on a machine where it does not. No shell is involved, and both
// arguments are this script's own paths.
try {
  execFileSync(process.env.DSH_TAR_PATH ?? 'tar', ['-xzf', target, '-C', WORK])
} catch (error) {
  console.log('the tarball could not be extracted for its self-check:', error?.message ?? error)
  console.log('packed, but unverified. Set DSH_TAR_PATH to a tar executable and rerun.')
  process.exit(1)
}
const extracted = JSON.parse(readFileSync(join(WORK, 'package/package.json'), 'utf8'))
console.log('manifest:', extracted.name, extracted.version, '| bundle:', JSON.stringify(extracted.dsh.bundle))
const entry = await import(`file:///${join(WORK, 'package/lib/index.js').replaceAll('\\', '/')}`)
console.log('host half:', Object.keys(entry).join(', '))
const client = readFileSync(join(WORK, 'package/client.js'), 'utf8')
console.log('client half registers a settings section:', client.includes("'settings.section'"))
rmSync(WORK, { recursive: true, force: true })
