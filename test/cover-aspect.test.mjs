import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertSharedCovers } from '../dist/index.js'
import { createPlan } from '../dist/engine.js'
import { input } from '../examples/local.mjs'

function pair(left, right) {
  const data = input()
  const [a, b] = data.targets
  b.cover = structuredClone(a.cover)
  for (const [item, pixelAspect] of [[a, left], [b, right]]) {
    Object.assign(item.cover.report.streamInventory[0], { pixelAspect, displayWidth: null, displayHeight: null })
  }
  return data
}

test('T02 T04 same cover cannot assert conflicting pixel ratios with unknown display axes', () => {
  for (const [a, b] of [['2:1', '3:1'], ['3:1', '2:1'], ['4294967295:4294967294', '4294967294:4294967293']]) {
    const data = pair(a, b)
    for (const t of data.targets) assert.equal(createPlan({ ...data, targets: [t] }).state, 'READY')
    assert.throws(() => assertSharedCovers(data.targets.map(t => t.cover)), /CONFLICTING_COVER/)
    assert.throws(() => createPlan(data), /CONFLICTING_COVER/)
  }
})

test('T02 T04 equivalent cover ratios and missing measurements do not invent a conflict', () => {
  for (const [a, b] of [['2:1', '4:2'], [null, '3:1'], ['2147483647:2147483646', '4294967294:4294967292']]) {
    const data = pair(a, b)
    assert.doesNotThrow(() => assertSharedCovers(data.targets.map(t => t.cover)))
    assert.equal(createPlan(data).state, 'READY')
  }
})

test('T04 unknown aspect between incompatible measurements cannot split a group', () => {
  const data = pair('2:1', '3:1')
  const middle = pair(null, null).targets[0].cover
  const [a, b] = data.targets.map(t => t.cover)
  assert.throws(() => assertSharedCovers([a, middle, b]), /CONFLICTING_COVER/)
})
