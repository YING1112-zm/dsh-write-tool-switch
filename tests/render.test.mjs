// Render gate for the plugin's browser half.
//
// Loads client.js exactly the way the browser loader does (window.__ModuleLoader__),
// registers it into a slot service, renders the settings page with a
// React-stand-in and asserts what a user would see and be able to click:
// two write-tool options, one of them selected, a mode badge, and a click that
// reaches the plugin's own RPC channel.
//
// The page reaches the host half through `ctx.connection.rpc.call(CHANNEL, ...)`,
// so the stand-in connection records the calls and replays a host answer.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Default to the client beside this test, so the gate runs from any checkout.
// CLIENT_UNDER_TEST overrides the choice: `source` reads the checkout directly
// and any other value is a path, so an installed copy can be compared without
// hard-coding this machine.
const PKG = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = process.env.CLIENT_UNDER_TEST === 'source'
  ? join(PKG, 'client.js')
  : process.env.CLIENT_UNDER_TEST ?? join(PKG, 'client.js')
if (!existsSync(CLIENT)) {
  console.log(`client not found: ${CLIENT}`)
  process.exit(1)
}
const source = readFileSync(CLIENT, 'utf8')

// React stand-in: children are kept as the exact argument list, unwrapped, and
// lists are flattened by the renderer (as React does with keys). State lives in
// a per-render list so a re-render after an async answer sees the new value,
// which is what the real page depends on.
let hookCursor = 0
let hookState = []
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.length === 1 ? children[0] : children,
  }),
  useState(initial) {
    const index = hookCursor++
    if (hookState[index] === undefined) hookState[index] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      hookState[index] = typeof next === 'function' ? next(hookState[index]) : next
    }
    return [hookState[index], set]
  },
  useEffect(fn) {
    // Run the mount effect once, the way React does on first render, so the
    // page's initial fetch actually happens. Cleanup is dropped: the page
    // re-renders from the same state list.
    const index = effectCursor++
    if (effectRan.has(index)) return
    effectRan.add(index)
    const answer = fn()
    void answer
  },
  useCallback: (fn) => fn,
}
let effectCursor = 0
const effectRan = new Set()

const registrations = []
const rpcCalls = []
let storedMode = process.argv[2] === 'plugin' ? 'plugin' : 'native'
// 'no-connection' simulates a browser half whose Connection is not available.
const connectionAvailable = process.argv[2] !== 'no-connection'

const connection = {
  rpc: {
    async call(channel, method, payload) {
      rpcCalls.push({ channel, method, payload })
      if (method === 'getMode') return { ok: true, value: { mode: storedMode } }
      if (method === 'setMode') {
        storedMode = payload?.args?.mode ?? storedMode
        return { ok: true, value: { mode: storedMode, changed: true, accepted: true } }
      }
      return { ok: false, error: { code: 'dsh-write-tool-switch/unknown-method', message: `unknown ${method}` } }
    },
  },
}

const ctx = {
  slots: {
    inject: (_name, register) => register(),
    register: (options, component) => {
      registrations.push({ options, component })
      return () => {}
    },
  },
  // DSH refuses to read an undeclared service with exactly this error, so the
  // stand-in reproduces it: a page that forgets `inject` must fail here too.
  get(name) {
    if (!declared.has(name)) throw new Error(`cannot get property "${name}" without inject`)
    if (name === 'connection') return connectionAvailable ? connection : undefined
    return undefined
  },
}

const loaderCalls = []
let declared = new Set()

/**
 * The Host's primitives, stubbed to record what a row asks of them.
 *
 * `DiffBlock` throws when a required label is missing — that is the real
 * failure a partial label object caused — so the stub reproduces it.
 */
const diffBlockCalls = []
const REQUIRED_DIFF_LABELS = ['codeLabel', 'wrapLabel', 'unwrapLabel', 'copy', 'copied', 'collapseAria', 'expandAria', 'collapse', 'expand']
const primitivesStub = {
  DiffBlock: function DiffBlock(props) {
    const missing = REQUIRED_DIFF_LABELS.filter((key) => props?.labels?.[key] === undefined)
    if (missing.length > 0) throw new TypeError(`DiffBlock is missing labels: ${missing.join(', ')}`)
    diffBlockCalls.push(props)
    const rows = []
    for (const hunk of props.diffs ?? []) {
      for (const line of String(hunk?.oldText ?? '').split('\n')) rows.push(`-${line}`)
      for (const line of String(hunk?.newText ?? '').split('\n')) rows.push(`+${line}`)
    }
    return React.createElement('pre', { 'data-diff-block': true }, rows.join('\n'))
  },
  DisclosureRow: function DisclosureRow(props) {
    // React hands a component its children on `props.children`, exactly as this
    // stub receives them.
    const children = props.open === true ? props.children : null
    return React.createElement('div', { 'data-disclosure-row': true, 'data-expandable': String(props.expandable) }, [
      React.createElement('span', { key: 'chevron', 'data-chevron': true }),
      props.title,
      props.collapsedContent,
      children,
    ])
  },
}
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
globalThis.window = {
  __ModuleLoader__: {
    load: ({ id, factory }) => {
      loaderCalls.push(id)
      const plugin = factory((specifier) => {
        if (specifier === 'react') return React
        if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return primitivesStub
        throw new Error(`unexpected require(${specifier})`)
      })
      declared = new Set(plugin.inject ?? [])
      plugin.apply(ctx)
    },
  },
}

new Function(source)()

const failures = []
const expect = (condition, message) => {
  if (!condition) failures.push(message)
}

expect(loaderCalls.length === 1, 'client.js did not call window.__ModuleLoader__.load')
expect(declared.has('slots'), 'the plugin must declare the slots service')
expect(declared.has('connection'), 'the plugin must declare the connection service it calls through')
// One settings page plus one transcript row per plugin tool.
expect(registrations.length === 3, `expected 3 slot registrations, got ${registrations.length}`)
const section = registrations.find((entry) => entry?.options?.name === 'settings.section')
expect(section !== undefined, 'not registered into settings.section')
expect(section?.options?.id === 'write-tool-switch', 'section id is not write-tool-switch')
expect(section?.options?.label?.() === '写工具', 'nav label is not localized to Chinese')
const views = registrations.filter((entry) => entry?.options?.name === 'tool.call.toolview')
expect(views.length === 2, `expected 2 tool.call.toolview registrations, got ${views.length}`)
for (const tool of ['write_safe', 'edit_safe']) {
  expect(views.some((entry) => entry.options.key === tool), `${tool} has no transcript row`)
}

/** Flatten a children value the way React does (arrays and falsy values). */
function flatten(children) {
  if (children === null || children === undefined || children === false || children === true) return []
  if (Array.isArray(children)) return children.flatMap(flatten)
  return [children]
}

/** Render into text, recording every Option it meets. */
const buttons = []
function render(node, depth = 0) {
  if (depth > 20 || node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return flatten(node).map((child) => render(child, depth + 1)).join(' ')
  if (node.type?.name === 'Option') {
    buttons.push({ ...node.props })
    return render(node.type(node.props), depth + 1)
  }
  if (typeof node.type === 'function') {
    // React passes children through `props`, while this stand-in keeps them on
    // the element, so rejoin them before calling the component.
    return render(node.type({ ...node.props, children: node.children }), depth + 1)
  }
  return flatten(node.children).map((child) => render(child, depth + 1)).join(' ')
}

/** Render the page and wait for its first RPC answer to land. */
async function renderPage() {
  buttons.length = 0
  hookCursor = 0
  hookState = []
  effectCursor = 0
  effectRan.clear()
  const pageComponent = section.component
  const first = { text: render(pageComponent({ close: () => {} })) }
  // The page fetches the mode once on mount; let that promise settle, then
  // render again with the state the stand-in React now holds (hookState is
  // deliberately NOT reset, so the answer is still there).
  await new Promise((resolve) => setTimeout(resolve, 0))
  buttons.length = 0
  hookCursor = 0
  return { first: first.text, text: render(pageComponent({ close: () => {} })) }
}

const { first, text } = await renderPage()

expect(text.includes('写入文件时用哪一套工具'), 'the section title is not on screen')

if (!connectionAvailable) {
  expect(text.includes('由 DSH 内核提供，无法从界面切换'), 'a page without a Connection must say so')
  expect(buttons.length === 0, 'no option may be offered without a Connection')
  console.log(`start mode=no-connection | options=(none) | switched to=none`)
  console.log(`rendered: ${text.replaceAll(/\s+/g, ' ').trim().slice(0, 260)}`)
  if (failures.length > 0) {
    console.log('\nFAILED:')
    for (const failure of failures) console.log(` - ${failure}`)
    process.exit(1)
  }
  console.log('\nOK: the settings page explains that the tools cannot be switched')
  process.exit(0)
}

const getCall = rpcCalls.find((entry) => entry.method === 'getMode')
expect(getCall?.channel === '/dsh-write-tool-switch', `the page did not call the plugin channel (got ${getCall?.channel})`)
expect(first.includes('正在读取当前设置'), 'the page must not claim a mode before the host answers')
expect(buttons.length === 2, `expected two write-tool options, rendered ${buttons.length}`)
expect(buttons[0]?.id === 'native', 'first option is not the built-in mode')
expect(buttons[1]?.id === 'plugin', 'second option is not the plugin mode')
expect(text.includes('DSH 原生'), 'the built-in option is not on screen')
expect(text.includes('原地写'), 'the plugin option is not on screen')
expect(text.includes('当前生效'), 'the active marker is missing')
const selected = buttons.filter((button) => button.selected === true)
expect(selected.length === 1, `exactly one option must be selected, got ${selected.length}`)
expect(selected[0]?.id === storedMode, `the selected option (${selected[0]?.id}) does not match the mode (${storedMode})`)

const other = buttons.find((button) => button.selected !== true)
expect(typeof other?.onSelect === 'function', 'the inactive option has no click handler')
if (typeof other?.onSelect === 'function') {
  other.onSelect(other.id)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const setCall = rpcCalls.find((entry) => entry.method === 'setMode')
  expect(setCall?.payload?.args?.mode === other.id, `clicking ${other.id} did not send setMode`)
  expect(storedMode === other.id, 'the host did not switch the mode')
}

// Re-rendering after the switch must still offer both options.
const after = await renderPage()
expect(buttons.length === 2, `the page must keep both options after a switch, rendered ${buttons.length}`)
expect(after.text.includes('当前生效'), 'the active marker disappeared after a switch')

console.log(`start mode=${process.argv[2] === 'plugin' ? 'plugin' : 'native'} | options=${buttons.map((button) => `${button.id}${button.selected === true ? '*' : ''}`).join(',')} | switched to=${rpcCalls.filter((entry) => entry.method === 'setMode').map((entry) => entry.payload.args.mode).join(',') || 'none'}`)
console.log(`rendered: ${after.text.replaceAll(/\s+/g, ' ').trim().slice(0, 260)}`)

/**
 * A stand-in for the Host's `PartialArguments` lazy reader.
 *
 * The real one answers `text(key)` with the streaming prefix of a string field
 * and `undefined` for property access, so a row must call `text`, not index the
 * object. Modelling that here is what keeps the file-name timing honest.
 */
function lazyArgs(fields) {
  return {
    text: (key) => (typeof fields?.[key] === 'string' ? fields[key] : undefined),
    value: (key) => (fields?.[key] === undefined ? undefined : fields[key]),
    has: (key) => fields?.[key] !== undefined,
    keys: () => Object.keys(fields ?? {}),
  }
}

/** The transcript rows: a settled call shows the file name and the line counts
 * the Host keeps in `meta.diffs`; a running call shows the file name only. */
const writeView = views.find((entry) => entry.options.key === 'write_safe').component
const editView = views.find((entry) => entry.options.key === 'edit_safe').component

const settled = {
  phase: 'result',
  kind: 'tool-call',
  isError: false,
  call: { argsRaw: JSON.stringify({ file_path: 'D:\\proj\\src\\app.service.ts', content: 'x' }) },
  meta: { diffs: [{ path: 'D:\\proj\\src\\app.service.ts', oldText: 'a\nb\nc', newText: 'a\nB\nc' }] },
}
diffBlockCalls.length = 0
const settledText = render(writeView({ block: { ...settled, args: lazyArgs({ file_path: 'D:\\proj\\src\\app.service.ts' }) }, phase: 'result', t: (key) => key }))
expect(settledText.includes('app.service.ts'), `the row must name the file, got ${settledText}`)
expect(settledText.includes('+1') && settledText.includes('-1'), `the row must count the change, got ${settledText}`)
expect(diffBlockCalls.length === 0, 'a collapsed row must not render its diff yet')

// Expanding must reach the Host's DiffBlock with a complete label set. A
// partial one made DiffBlock throw while rendering, so clicking the row broke.
let expandedThrew = null
let expandedText = ''
try {
  expandedText = render(writeView({
    block: settled,
    phase: 'result',
    t: (key) => key,
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
  }))
} catch (error) {
  expandedThrew = error
}
expect(expandedThrew === null, `expanding the row threw: ${expandedThrew?.message ?? ''}`)
if (expandedThrew === null) {
  expect(diffBlockCalls.length === 1, `the expanded row must render one DiffBlock, got ${diffBlockCalls.length}`)
  expect(expandedText.includes('-a') && expandedText.includes('+B'), `the expanded row must show both sides of the diff, got ${expandedText}`)
}

// A started call resolves its arguments from `args`, not only from `argsRaw`,
// so the file name is present as soon as the call starts.
const running = { phase: 'start', name: 'edit_safe', args: lazyArgs({ file_path: 'D:\\proj\\src\\main.ts' }), argsRaw: '' }
const runningText = render(editView({ block: running, phase: 'start', t: (key) => key }))
expect(runningText.includes('main.ts'), `a running row must name the file, got ${runningText}`)
expect(!runningText.includes('data-chevron') || runningText.includes('data-expandable="false"'), 'a running row has nothing to expand yet')

// The case that showed an ellipsis in the transcript: arguments are still
// streaming, so only the lazy reader has a prefix and rgsRaw is empty.
// Only 	ext is exposed: the real reader's streaming prefix. Without it a row
// that indexes rgs instead of calling 	ext cannot find the file name.
const streaming = {
  phase: 'start', name: 'write_safe', argsRaw: '',
  args: { text: (key) => (key === 'file_path' ? 'D:/proj/src/education.service.ts' : undefined) },
}
const streamingText = render(writeView({ block: streaming, phase: 'start', t: (key) => key }))
expect(streamingText.includes('education.service.ts'), `a streaming call must already name the file, got ${streamingText}`)
expect(!streamingText.includes('…'), `a streaming call must not show a placeholder, got ${streamingText}`)

// With no arguments at all the built-in row renders nothing after the title.
const empty = { phase: 'preparing', name: 'write_safe' }
const emptyText = render(writeView({ block: empty, phase: 'preparing', t: (key) => key }))
expect(!emptyText.includes('…'), `a preparing call must render no placeholder, got ${emptyText}`)
expect(!emptyText.includes('.'), `a preparing call must render no file name, got ${emptyText}`)

// A settled call that recorded no hunks still opens: the built-in row expands
// whenever it has an input or an output, not only when it has a diff.
const noDiff = {
  phase: 'result',
  kind: 'tool-call',
  isError: false,
  call: { argsRaw: JSON.stringify({ file_path: 'D:\\proj\\src\\plain.ts', content: 'x' }) },
  content: [{ type: 'text', text: 'Wrote file successfully' }],
  meta: {},
}
let noDiffThrew = null
try {
  render(writeView({ block: noDiff, phase: 'result', t: (key) => key, useDisclosure: () => ({ expanded: true, toggle: () => {} }) }))
} catch (error) {
  noDiffThrew = error
}
expect(noDiffThrew === null, `a settled call without hunks must still open: ${noDiffThrew?.message ?? ''}`)



// Creating a file must show the built-in create card: the whole content as an
// addition. `diffCardModel` only recognises the wire names `write` and `edit`,
// so a plugin tool has to derive this from its own arguments.
const created = {
  phase: 'result',
  kind: 'tool-call',
  isError: false,
  call: { name: 'write_safe', args: lazyArgs({ file_path: 'D:\\proj\\src\\attempt.service.ts', content: 'const a = 1\nconst b = 2\n' }), argsRaw: JSON.stringify({ file_path: 'D:\\proj\\src\\attempt.service.ts', content: 'const a = 1\nconst b = 2\n' }) },
  content: [{ type: 'text', text: 'Created file successfully' }],
  meta: { diffs: [] },
}
diffBlockCalls.length = 0
let createdText = ''
let createdThrew = null
try {
  createdText = render(writeView({ block: created, phase: 'result', toolName: 'write_safe', t: (key) => key, useDisclosure: () => ({ expanded: true, toggle: () => {} }) }))
} catch (error) {
  createdThrew = error
}
expect(createdThrew === null, `a created file threw while expanding: ${createdThrew?.message ?? ''}`)
if (createdThrew === null) {
  expect(diffBlockCalls.length === 1, `a created file must expand to a DiffBlock, got ${diffBlockCalls.length}`)
  expect(diffBlockCalls[0]?.diffs?.[0]?.oldText === null, 'a create shows no old side')
  expect(String(diffBlockCalls[0]?.diffs?.[0]?.newText ?? '').includes('const a = 1'), 'a create shows the whole content')
}

// An overwrite that recorded no hunks still derives one from before/after.
const settledNoHunks = {
  phase: 'result',
  kind: 'tool-call',
  isError: false,
  before: 'one\ntwo\n',
  after: 'one\nTWO\n',
  call: { name: 'write_safe', args: lazyArgs({ file_path: 'D:\\proj\\src\\x.ts', content: 'one\nTWO\n' }), argsRaw: JSON.stringify({ file_path: 'D:\\proj\\src\\x.ts', content: 'one\nTWO\n' }) },
  content: [{ type: 'text', text: 'Wrote file successfully' }],
  meta: {},
}
diffBlockCalls.length = 0
render(writeView({ block: settledNoHunks, phase: 'result', toolName: 'write_safe', t: (key) => key, useDisclosure: () => ({ expanded: true, toggle: () => {} }) }))
expect(diffBlockCalls.length === 1, `an overwrite without recorded hunks must still diff, got ${diffBlockCalls.length}`)
if (diffBlockCalls.length === 1) {
  expect(diffBlockCalls[0].diffs[0].oldText === 'one\ntwo\n', 'the old side comes from before')
  expect(diffBlockCalls[0].diffs[0].newText === 'one\nTWO\n', 'the new side comes from after')
}

// A row must not throw on the shapes the Host may hand it.
for (const block of [undefined, null, {}, { argsRaw: 'not json' }, { kind: 'tool-call', call: {}, meta: {} }, { phase: 'preparing' }, { phase: 'start', argsRaw: '' }]) {
  for (const view of [writeView, editView]) {
    try {
      render(view({ block }))
    } catch (error) {
      failures.push(`a row threw on ${JSON.stringify(block)}: ${error?.message ?? error}`)
    }
  }
}

if (failures.length > 0) {
  console.log('\nFAILED:')
  for (const failure of failures) console.log(` - ${failure}`)
  process.exit(1)
}
console.log('\nOK: the settings page renders both options, marks the active one and switches over the plugin channel')
console.log(`rows: write_safe "${settledText.replaceAll(/\s+/g, ' ').trim()}" | edit_safe(running) "${runningText.replaceAll(/\s+/g, ' ').trim()}"`)
