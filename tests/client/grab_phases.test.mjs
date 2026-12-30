import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const bundleDir = process.env.SCU_CLIENT_TEST_BUNDLE_DIR
const {
  AUTO_LOAD_PHASE_STORAGE_KEY,
  OFFICIAL_GRAB_PHASES,
  normalizeGrabPhases,
  canPhaseBrowseAll,
  readAutoLoadPhasePref,
  writeAutoLoadPhasePref,
} = await import(pathToFileURL(path.join(bundleDir, 'grabPhases.mjs')).href)

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(k, String(v)) },
  }
}

test('normalizeGrabPhases forces official names, order and allowEmptySearch even for legacy backend payload', () => {
  const legacyPayload = [
    { id: 'free', name: '自由选课(补退选)', dealType: '5', allowEmptySearch: true },
    { id: 'plan', name: '培养方案选课', dealType: '2' },
    { id: 'depart', name: '院系课程', dealType: '4' },
    { id: 'school', name: '校级公选课', dealType: '3' },
    { id: 'minor', name: '辅修选课', allowEmptySearch: true },
  ]

  const result = normalizeGrabPhases(legacyPayload)
  assert.deepEqual(
    result.map((p) => ({ id: p.id, name: p.name, allowEmptySearch: p.allowEmptySearch })),
    [
      { id: 'plan', name: '方案选课', allowEmptySearch: true },
      { id: 'depart', name: '系任选课', allowEmptySearch: true },
      { id: 'school', name: '校任选课', allowEmptySearch: true },
      { id: 'free', name: '自由选课', allowEmptySearch: false },
      { id: 'minor', name: '辅修选课', allowEmptySearch: true },
    ],
  )
  assert.equal(result[0].dealType, '2')
  assert.equal(result[3].dealType, '5')
})

test('normalizeGrabPhases falls back to official defaults on empty/invalid input', () => {
  assert.deepEqual(
    normalizeGrabPhases(null).map((p) => p.name),
    OFFICIAL_GRAB_PHASES.map((p) => p.name),
  )
})

test('canPhaseBrowseAll enables empty search for plan/depart/school and disables it for free', () => {
  const phases = normalizeGrabPhases([])
  assert.equal(canPhaseBrowseAll(phases, 'plan'), true)
  assert.equal(canPhaseBrowseAll(phases, 'depart'), true)
  assert.equal(canPhaseBrowseAll(phases, 'school'), true)
  assert.equal(canPhaseBrowseAll(phases, 'free'), false)
})

test('readAutoLoadPhasePref and writeAutoLoadPhasePref default to true and persist safely', () => {
  const mem = createMemoryStorage()
  assert.equal(readAutoLoadPhasePref(mem), true)

  writeAutoLoadPhasePref(false, mem)
  assert.equal(mem.getItem(AUTO_LOAD_PHASE_STORAGE_KEY), '0')
  assert.equal(readAutoLoadPhasePref(mem), false)

  writeAutoLoadPhasePref(true, mem)
  assert.equal(mem.getItem(AUTO_LOAD_PHASE_STORAGE_KEY), '1')
  assert.equal(readAutoLoadPhasePref(mem), true)

  const brokenStorage = {
    getItem() { throw new Error('denied') },
    setItem() { throw new Error('quota exceeded') },
  }
  assert.equal(readAutoLoadPhasePref(brokenStorage), true)
  assert.doesNotThrow(() => writeAutoLoadPhasePref(false, brokenStorage))
})
