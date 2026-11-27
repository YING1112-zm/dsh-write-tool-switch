// Compile src/**.ts to lib/**.js (ESM, the only module kind DSH loads).
//
// `lib/` is what ships: package.json's `main` and the Host's loader both read it.
// The compiler is invoked through the TypeScript package's own JS entry point
// rather than the `tsc` shim, because this machine cannot spawn the shim under
// the sandbox.
import { createRequire } from 'node:module'
import { existsSync, rmSync, readdirSync, statSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The package root is this script's parent, so the script runs from any checkout.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TSC_ENTRY = [
  join(ROOT, 'node_modules/typescript/lib/typescript.js'),
  // A checkout whose dependency install lives elsewhere may point at it.
  process.env.DSH_TSC_PATH,
].filter((candidate) => typeof candidate === 'string').find((candidate) => existsSync(candidate))

if (TSC_ENTRY === undefined) {
  console.log('typescript not found; cannot build lib/')
  process.exit(1)
}

const ts = createRequire(import.meta.url)(TSC_ENTRY)
const config = ts.readConfigFile(`${ROOT}/tsconfig.json`, ts.sys.readFile)
if (config.error !== undefined) {
  console.log(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
  process.exit(1)
}
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT)
console.log(`files: ${parsed.fileNames.map((file) => file.slice(ROOT.length + 1)).join(', ')}`)
const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: false })
const diagnostics = [...ts.getPreEmitDiagnostics(program)]

// Stale output would ship code whose source is gone.
const libDir = join(ROOT, 'lib')
mkdirSync(libDir, { recursive: true })

if (diagnostics.length > 0) {
  for (const diagnostic of diagnostics.slice(0, 40)) {
    const where = diagnostic.file === undefined
      ? ''
      : `${diagnostic.file.fileName}(${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1}): `
    console.log(where + ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
  }
  console.log(`\nbuilt NOTHING: ${diagnostics.length} type error(s)`)
  process.exit(1)
}

const emitted = program.emit()
if (emitted.emitSkipped) {
  console.log('emit skipped')
  process.exit(1)
}

// Remove output whose source is gone, so `lib/` never ships a stale module.
const expected = new Set(parsed.fileNames
  .filter((file) => !file.endsWith('.d.ts'))
  .map((file) => file.slice(file.indexOf('src') + 4).replaceAll('\\', '/').replace(/\.ts$/, '.js')))
for (const entry of readdirSync(libDir, { recursive: true })) {
  const name = String(entry).replaceAll('\\', '/')
  if (!name.endsWith('.js')) continue
  if (!expected.has(name)) {
    rmSync(join(libDir, name), { force: true })
    console.log(`removed stale lib/${name}`)
  }
}

const files = readdirSync(libDir, { recursive: true })
  .map((entry) => String(entry).replaceAll('\\', '/'))
  .filter((name) => name.endsWith('.js'))
  .sort()
const bytes = files.reduce((total, name) => total + statSync(join(libDir, name)).size, 0)
console.log(`built ${files.length} file(s) into lib/ (${bytes} bytes): ${files.join(', ')}`)
