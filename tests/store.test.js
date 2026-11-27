// Unit tests: the remembered write mode over the Host storage domain.
//
// The store talks to `ctx.storageDomain.open(spec)` and the returned handle's
// `table().get()/put()`, exactly as `@deepseek-ai/dsh-storage-domain` exposes
// them; this file drives a stand-in facility with the same shape.
import assert from 'node:assert/strict'
import test from 'node:test'

import { MODE_DOMAIN, openModeStore } from '../lib/store.js'

const silent = { debug() {} }

/** A facility stand-in: one table, synchronous reads, async durable writes. */
function fakeFacility() {
  const records = new Map()
  const calls = { opened: [], puts: [], closed: 0, tables: [] }
  const facility = {
    async open(spec) {
      calls.opened.push(spec)
      // Validate the stored records the way the real facility does at open.
      for (const record of records.values()) spec.tables.settings.valueSchema.parse(record)
      return {
        table(name) {
          calls.tables.push(name)
          return {
            get: (key) => records.get(key),
            put: async (key, value) => {
              calls.puts.push({ key, value })
              records.set(key, value)
            },
          }
        },
        close: async () => {
          calls.closed += 1
        },
      }
    },
  }
  return { facility, records, calls }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the mode store opens the plugin domain and remembers the choice', async () => {
  const { facility, records, calls } = fakeFacility()
  const store = openModeStore({ get: (key) => (key === 'storageDomain' ? facility : undefined) }, silent)
  await tick()
  assert.equal(store.available, true, 'the domain is open once the facility answered')
  assert.equal(store.read(), undefined, 'nothing is remembered yet')
  assert.equal(calls.opened.length, 1)
  assert.equal(calls.opened[0].name, MODE_DOMAIN)
  assert.equal(calls.opened[0].tables.settings !== undefined, true, 'the spec declares the settings table')

  store.write('plugin')
  await tick()
  assert.deepEqual(records.get('writeMode'), { mode: 'plugin' })
  assert.equal(store.read(), 'plugin')
  assert.deepEqual(calls.puts, [{ key: 'writeMode', value: { mode: 'plugin' } }])
})

test('a remembered mode is read back by a fresh store', async () => {
  const { facility, records } = fakeFacility()
  records.set('writeMode', { mode: 'plugin' })
  const store = openModeStore({ get: () => facility }, silent)
  await tick()
  assert.equal(store.read(), 'plugin')
})

test('a corrupt or unknown record is ignored instead of breaking the plugin', async () => {
  const facility = { async open() { throw new Error('invalid-record') } }
  const store = openModeStore({ get: () => facility }, silent)
  await tick()
  assert.equal(store.available, false)
  assert.equal(store.read(), undefined)
  assert.doesNotThrow(() => store.write('plugin'))
  assert.doesNotThrow(() => store.close())
})

test('a Host without storage keeps the plugin working', () => {
  const store = openModeStore({ get: () => undefined }, silent)
  assert.equal(store.available, false)
  assert.equal(store.read(), undefined)
  assert.doesNotThrow(() => store.write('native'))
  assert.doesNotThrow(() => store.close())
})

test('the hub domain form is used when the facility is reached through storage', async () => {
  const { facility, records } = fakeFacility()
  const storage = { get domain() { return facility } }
  const store = openModeStore({ get: (key) => (key === 'storage' ? storage : undefined) }, silent)
  await tick()
  assert.equal(store.available, true)
  store.write('native')
  await tick()
  assert.deepEqual(records.get('writeMode'), { mode: 'native' })
})

test('closing the store releases the domain handle', async () => {
  const { facility, calls } = fakeFacility()
  const store = openModeStore({ get: () => facility }, silent)
  await tick()
  store.close()
  await tick()
  assert.equal(calls.closed, 1)
  assert.equal(store.available, false)
})
