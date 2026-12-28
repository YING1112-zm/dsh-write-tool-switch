// Unit tests: the plugin's own RPC channel (`lib/channel.js`).
//
// The channel is what the settings page talks to. These tests drive a real HTTP
// server through the handler the plugin registers, so the envelope, the path
// routing, the body guard and the method dispatch are all exercised the way the
// browser exercises them.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import { RPC_CHANNEL, dispatch, mountChannel } from '../lib/channel.js'

const silent = { debug() {}, write() {} }

/** Start an HTTP server on a free port and return `{ url, close }`. */
async function serve(handlers, options = {}) {
  const plugin = {
    inject(_names, run) {
      run({
        effect: (factory) => factory(),
        connection: options.connection ?? { requestRejection: () => undefined },
        webServer: {
          register({ path, handler }) {
            routes.push({ path, handler })
            return () => {}
          },
        },
      })
    },
  }
  const routes = []
  const mounted = mountChannel(plugin, handlers, silent)
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    const route = routes.find((entry) => path.startsWith(entry.path))
    if (route === undefined) {
      res.writeHead(404)
      res.end()
      return
    }
    void route.handler(req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}${RPC_CHANNEL}`,
    routes,
    mounted,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/** POST one client-request envelope. */
async function post(url, method, payload, extra = {}) {
  const response = await fetch(`${url}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method, payload }),
    ...extra,
  })
  return { status: response.status, body: await response.text() }
}

test('the channel answers getMode with the current mode', async () => {
  const server = await serve({ getMode: () => ({ mode: 'plugin' }), setMode: () => ({ mode: 'native' }) })
  try {
    const { status, body } = await post(server.url, 'getMode', { args: {} })
    assert.equal(status, 200)
    const envelope = JSON.parse(body)
    assert.equal(envelope.type, 'server-response')
    assert.equal(envelope.rpcId, 'rpc-1', 'the answer echoes the request id')
    assert.equal(envelope.result.ok, true)
    assert.equal(envelope.result.value.mode, 'plugin')
  } finally {
    await server.close()
  }
})

test('setMode forwards the requested mode and returns the settled answer', async () => {
  const seen = []
  const state = { mode: 'plugin' }
  const server = await serve({
    getMode: () => ({ mode: state.mode }),
    setMode: (next) => {
      seen.push(next)
      state.mode = next
      return { mode: state.mode, changed: true, accepted: true }
    },
  })
  try {
    const { body } = await post(server.url, 'setMode', { args: { mode: 'native' } })
    const envelope = JSON.parse(body)
    assert.deepEqual(seen, ['native'])
    assert.equal(envelope.result.value.mode, 'native')
    assert.equal(envelope.result.value.changed, true)
  } finally {
    await server.close()
  }
})

test('the mounted path is the plugin\'s own and is registered as a prefix route', async () => {
  const server = await serve({ getMode: () => ({ mode: 'native' }) })
  try {
    assert.equal(server.routes.length, 1)
    assert.equal(server.routes[0].path, RPC_CHANNEL)
    assert.notEqual(RPC_CHANNEL, '/api', 'the shared /api channel is never touched')
  } finally {
    await server.close()
  }
})

test('an unknown method answers with an error envelope, not a crash', async () => {
  const server = await serve({ getMode: () => ({ mode: 'native' }) })
  try {
    const { status, body } = await post(server.url, 'nope', { args: {} })
    assert.equal(status, 200)
    const envelope = JSON.parse(body)
    assert.equal(envelope.result.ok, false)
    assert.equal(envelope.result.error.code, 'dsh-write-tool-switch/unknown-method')
  } finally {
    await server.close()
  }
})

test('a request from another origin is refused before any method runs', async () => {
  let ran = false
  const server = await serve(
    { getMode: () => { ran = true; return { mode: 'native' } } },
    { connection: { requestRejection: () => 403 } },
  )
  try {
    const { status } = await post(server.url, 'getMode', { args: {} })
    assert.equal(status, 403)
    assert.equal(ran, false, 'a refused request must not reach the handler')
  } finally {
    await server.close()
  }
})

test('a malformed envelope and a method mismatch are rejected', async () => {
  const server = await serve({ getMode: () => ({ mode: 'native' }) })
  try {
    const bad = await fetch(`${server.url}/getMode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    })
    assert.equal(JSON.parse(await bad.text()).result.error.code, 'dsh-write-tool-switch/bad-request')

    const mismatch = await fetch(`${server.url}/getMode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r', method: 'setMode', payload: {} }),
    })
    assert.equal(JSON.parse(await mismatch.text()).result.error.code, 'dsh-write-tool-switch/bad-request')
  } finally {
    await server.close()
  }
})

test('a handler that throws answers with an error envelope', async () => {
  const server = await serve({
    getMode: () => {
      throw new Error('boom')
    },
  })
  try {
    const { body } = await post(server.url, 'getMode', { args: {} })
    const envelope = JSON.parse(body)
    assert.equal(envelope.result.ok, false)
    assert.equal(envelope.result.error.message, 'boom')
  } finally {
    await server.close()
  }
})

test('dispatch routes the three method names', () => {
  const handlers = {
    getMode: () => ({ mode: 'plugin' }),
    setMode: (next) => ({ mode: next }),
  }
  assert.deepEqual(dispatch(handlers, 'getMode', {}), { mode: 'plugin' })
  assert.deepEqual(dispatch(handlers, 'describe', {}), { mode: 'plugin' })
  assert.deepEqual(dispatch(handlers, 'setMode', { mode: 'native' }), { mode: 'native' })
  assert.equal(dispatch(handlers, 'other', {}), undefined)
})

test('unmounting disposes the registered route', async () => {
  let disposed = false
  const plugin = {
    inject(_names, run) {
      run({
        effect: (factory) => {
          factory()
          return () => {
            disposed = true
          }
        },
        connection: { requestRejection: () => undefined },
        webServer: { register: () => () => {} },
      })
    },
  }
  const unmount = mountChannel(plugin, { getMode: () => ({ mode: 'native' }) }, silent)
  unmount()
  assert.equal(disposed, true)
})

test('authenticated RPC owns the route and wraps plugin results on modern Hosts', async () => {
  let call, disposed = false, mode = 'native'
  const connection = { rpc: {
    handle(path, handler) {
      assert.equal(path, RPC_CHANNEL)
      call = handler
      return () => { disposed = true }
    },
  } }
  const unmount = mountChannel({ inject: (_, run) => run({ connection }) }, {
    getMode: () => ({ mode }),
    setMode(next) {
      if (!next) throw new Error('missing mode')
      mode = next
      return { mode }
    },
  }, silent)
  assert.deepEqual(await call('getMode', null), { ok: true, value: { mode: 'native' } })
  for (const next of ['plugin', 'native']) {
    const expected = { ok: true, value: { mode: next } }
    assert.deepEqual(await call('setMode', { args: { mode: next } }), expected)
    assert.deepEqual(await call('describe', {}), expected)
  }
  assert.equal((await call('setMode', {})).error.message, 'missing mode')
  assert.equal((await call('other', {})).ok, false)
  unmount()
  assert.equal(disposed, true)
})

test('no unguarded route when both authentication APIs are absent', () => {
  let attempted = false
  mountChannel({ inject: (_, run) => run({
    connection: {},
    effect() { attempted = true },
  }) }, {}, silent)
  assert.equal(attempted, false)
})
