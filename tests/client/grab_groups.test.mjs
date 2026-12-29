import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const bundleDir = process.env.SCU_CLIENT_TEST_BUNDLE_DIR
const {
  GROUP_TONE_COUNT,
  getGroupToneIndex,
  summarizeGrabGroups,
  buildGroupSelectOptions,
} = await import(pathToFileURL(path.join(bundleDir, 'grabGroups.mjs')).href)

test('getGroupToneIndex maps positive group ids stably and rejects independent/invalid', () => {
  assert.equal(getGroupToneIndex(0), -1)
  assert.equal(getGroupToneIndex(-2), -1)
  assert.equal(getGroupToneIndex(null), -1)
  assert.equal(getGroupToneIndex(1), 0)
  assert.equal(getGroupToneIndex(GROUP_TONE_COUNT), GROUP_TONE_COUNT - 1)
  assert.equal(getGroupToneIndex(GROUP_TONE_COUNT + 1), 0)
})

test('summarizeGrabGroups computes group stats, completion state and smallest next id', () => {
  const empty = summarizeGrabGroups([])
  assert.deepEqual(empty.groupIds, [])
  assert.equal(empty.activeGroupCount, 0)
  assert.equal(empty.completedGroupCount, 0)
  assert.equal(empty.nextGroupId, 1)

  const tasks = [
    { kcId: 'a', groupId: 0, status: 'WAITING' },
    { kcId: 'b', groupId: 1, status: 'SUCCESS' },
    { kcId: 'c', groupId: 1, status: 'CANCELLED', groupCompleted: true },
    { kcId: 'd', groupId: 3, status: 'WAITING' },
    { kcId: 'e', groupId: 3, status: 'GRABBING' },
  ]
  const summary = summarizeGrabGroups(tasks)
  assert.deepEqual(summary.groupIds, [1, 3])
  assert.equal(summary.activeGroupCount, 2)
  assert.equal(summary.completedGroupCount, 1)
  assert.equal(summary.nextGroupId, 2) // 最小可用正整数

  assert.equal(summary.groupMap.get(1).isCompleted, true)
  assert.equal(summary.groupMap.get(1).total, 2)
  assert.equal(summary.groupMap.get(1).activeCount, 0)

  assert.equal(summary.groupMap.get(3).isCompleted, false)
  assert.equal(summary.groupMap.get(3).total, 2)
  assert.equal(summary.groupMap.get(3).activeCount, 2)
})

test('buildGroupSelectOptions disables other completed groups but keeps current group selectable', () => {
  const tasks = [
    { kcId: 'b', groupId: 1, status: 'SUCCESS' },
    { kcId: 'c', groupId: 1, status: 'CANCELLED', groupCompleted: true },
    { kcId: 'd', groupId: 2, status: 'WAITING' },
  ]
  const summary = summarizeGrabGroups(tasks)

  const optsForOther = buildGroupSelectOptions(tasks[2], summary)
  assert.equal(optsForOther[0].value, '0')
  assert.equal(optsForOther[0].disabled, false)
  assert.equal(optsForOther[1].value, '1')
  assert.equal(optsForOther[1].disabled, true)
  assert.match(optsForOther[1].label, /已结束/)
  assert.equal(optsForOther[2].value, '2')
  assert.equal(optsForOther[2].disabled, false)
  assert.equal(optsForOther[3].value, '__new__')
  assert.equal(optsForOther[3].label, '+ 新建组 (组 3)')

  const optsForMemberOfDoneGroup = buildGroupSelectOptions(tasks[1], summary)
  assert.equal(optsForMemberOfDoneGroup[1].value, '1')
  assert.equal(optsForMemberOfDoneGroup[1].disabled, false)
  assert.match(optsForMemberOfDoneGroup[1].label, /已完成/)
})
