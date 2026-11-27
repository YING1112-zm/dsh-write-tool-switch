// Unit tests: BOM handling on write, and the hint the edit tool returns.
//
// BOM behaviour comes from the plugin's Bom module and its
// `writeTextPreservingBom`, so these tests exercise exactly that rule:
// a model never sends a mark, a file that has one keeps it, and the result
// never carries two.
import assert from 'node:assert/strict'
import test from 'node:test'

import { Bom } from '../lib/bom.js'
import { applyEdit, editFailureMessage, missHint } from '../lib/match.js'

test('a file that had a BOM keeps it when the model writes without one', () => {
  // writeTextPreservingBom: bom = fileHadOne || contentHasOne
  const previous = '\uFEFFexport const a = 1\n'
  const next = Bom.split('export const a = 2\n')
  const bom = Bom.split(previous).bom || next.bom
  assert.equal(Bom.join(next.text, bom), '\uFEFFexport const a = 2\n')
})

test('a file without a BOM does not gain one', () => {
  const next = Bom.split('export const a = 2\n')
  const bom = Bom.split('export const a = 1\n').bom || next.bom
  assert.equal(Bom.join(next.text, bom), 'export const a = 2\n')
})

test('a BOM the model did send is not doubled', () => {
  const next = Bom.split('\uFEFFb\n')
  assert.equal(Bom.join(next.text, Bom.split('\uFEFFa\n').bom || next.bom), '\uFEFFb\n')
})

test('a new file keeps exactly the mark the model asked for', () => {
  const next = Bom.split('\uFEFFnew\n')
  assert.equal(Bom.join(next.text, next.bom), '\uFEFFnew\n')
  const plain = Bom.split('new\n')
  assert.equal(Bom.join(plain.text, plain.bom), 'new\n')
})

test('split reports and strips exactly one leading run', () => {
  assert.deepEqual(Bom.split('\uFEFF\uFEFFx'), { bom: true, text: 'x' })
  assert.deepEqual(Bom.split('y'), { bom: false, text: 'y' })
})

test('raw bytes are recognised as carrying a BOM', () => {
  assert.equal(Bom.has(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])), true)
  assert.equal(Bom.has(new Uint8Array([0x41, 0x42])), false)
})

test('a near miss inside one line gets a numbered hint', () => {
  // This is the case that used to return no hint at all.
  const view = 'line one\nline two\nline three\n'
  const result = applyEdit(view, 'line twoX', 'z', false)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-found')
  assert.ok(result.hint !== undefined, 'a near miss must produce a hint')
  assert.ok(result.hint.includes('2: line two'), `the hint should show line 2:\n${result.hint}`)
})

test('a hint never invents a match for unrelated text', () => {
  const view = 'const a = 1\nconst b = 2\n'
  const hint = missHint(view, '完全不相干的内容', 'x')
  assert.equal(hint, undefined, 'no honest candidate means no hint')
})

test('the failure message carries the hint', () => {
  const result = applyEdit('line one\nline two\n', 'line twoX', 'z', false)
  const message = editFailureMessage('src/a.ts', result)
  assert.ok(message.includes('Could not find oldString in src/a.ts'))
  assert.ok(message.includes('closest lines'), message)
})
