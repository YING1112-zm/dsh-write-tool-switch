// One command that must pass before the plugin is packed:
//   1. the TypeScript sources compile (and refresh lib/),
//   2. every emitted module parses,
//   3. the unit tests pass,
//   4. the settings page renders both options and can switch the mode.
//
// `lib/` is build output: it is regenerated here so a stale build can never
// ship, and never edited by hand.
import { readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// This script's parent is the package root, so the script runs from any checkout.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const run = (label, args, env = {}) => {
  process.stdout.write(`\n== ${label} ==\n`)
  try {
    const output = execFileSync(process.execPath, args, {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    })
    if (output.trim() !== '') console.log(output.trim())
    return true
  } catch (error) {
    console.log((error.stdout ?? '').toString().trim())
    console.log((error.stderr ?? '').toString().trim())
    return false
  }
}

let ok = true

// 1. Compile. A type error stops the gate here.
ok = run('build src -> lib', ['scripts/build.mjs']) && ok
if (!ok) {
  console.log('\nVERIFY FAILED (build)')
  process.exit(1)
}

// 2. The emitted modules and the browser half all parse.
const emitted = readdirSync(`${ROOT}/lib`, { recursive: true })
  .map((entry) => String(entry).replaceAll('\\', '/'))
  .filter((name) => name.endsWith('.js'))
  .map((name) => `lib/${name}`)
for (const file of ['client.js', ...emitted]) {
  ok = run(`syntax ${file}`, ['--check', file]) && ok
}

// 3. Behaviour.
ok = run('unit tests', ['--test', 'tests/core.test.js', 'tests/publication.test.js', 'tests/store.test.js', 'tests/channel.test.js', 'tests/match.test.js', 'tests/bom-hint.test.js', 'tests/correctness.test.js', 'tests/stale-fence.test.js', 'tests/wire-safe.test.js', 'tests/presentation.test.js', 'tests/line-counts.test.js', 'tests/confirm-best-effort.test.js']) && ok

// 4. The settings page.
ok = run('render: start native', ['tests/render.test.mjs', 'native'], { CLIENT_UNDER_TEST: 'source' }) && ok
ok = run('render: start plugin', ['tests/render.test.mjs', 'plugin'], { CLIENT_UNDER_TEST: 'source' }) && ok
ok = run('render: no connection', ['tests/render.test.mjs', 'no-connection'], { CLIENT_UNDER_TEST: 'source' }) && ok

console.log(ok ? '\nVERIFY OK' : '\nVERIFY FAILED')
process.exit(ok ? 0 : 1)
