/**
 * 选课组别（多选一抢课）纯前端辅助逻辑
 * 零 React / DOM 依赖，供 CourseGrabView.jsx 与 tests/client/grab_groups.test.mjs 共用。
 */

export const GROUP_TONE_COUNT = 6

/**
 * 将正整数选课组编号映射为稳定的色板索引 (0 ~ GROUP_TONE_COUNT - 1)；独立任务返回 -1
 */
export function getGroupToneIndex(groupId) {
  const gid = Number(groupId || 0)
  if (!Number.isInteger(gid) || gid <= 0) return -1
  return (gid - 1) % GROUP_TONE_COUNT
}

/**
 * 计算队列中各选课组的成员统计、完成状态与最小可用正整数新组号
 */
export function summarizeGrabGroups(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const groupMap = new Map()

  for (const task of list) {
    const gid = Number(task?.groupId || 0)
    if (!Number.isInteger(gid) || gid <= 0) continue

    let info = groupMap.get(gid)
    if (!info) {
      info = {
        groupId: gid,
        total: 0,
        activeCount: 0,
        successTask: null,
        isCompleted: false,
        toneIndex: getGroupToneIndex(gid),
      }
      groupMap.set(gid, info)
    }

    info.total += 1
    const status = String(task?.status || '').toUpperCase()
    if (status === 'WAITING' || status === 'GRABBING') {
      info.activeCount += 1
    }
    if (status === 'SUCCESS' && !info.successTask) {
      info.successTask = task
      info.isCompleted = true
    }
  }

  const groupIds = Array.from(groupMap.keys()).sort((a, b) => a - b)
  let completedGroupCount = 0
  for (const gid of groupIds) {
    if (groupMap.get(gid)?.isCompleted) completedGroupCount += 1
  }

  const usedSet = new Set(groupIds)
  let nextGroupId = 1
  while (usedSet.has(nextGroupId)) {
    nextGroupId += 1
  }

  return {
    groupIds,
    groupMap,
    activeGroupCount: groupIds.length,
    completedGroupCount,
    nextGroupId,
  }
}

/**
 * 构建行内选课组胶囊下拉框选项
 */
export function buildGroupSelectOptions(task, summary) {
  const currentGid = Number(task?.groupId || 0)
  const groupIds = summary?.groupIds || []
  const groupMap = summary?.groupMap instanceof Map ? summary.groupMap : new Map()
  const nextGroupId = summary?.nextGroupId || 1

  const options = [{ value: '0', label: '独立抢课', disabled: false }]

  for (const gid of groupIds) {
    const info = groupMap.get(gid)
    if (!info) continue
    const isOtherCompleted = info.isCompleted && currentGid !== gid
    const suffix = info.isCompleted ? (isOtherCompleted ? ' · 已结束' : ' · 已完成') : ''
    options.push({
      value: String(gid),
      label: `组 ${gid} (${info.total}门${suffix})`,
      disabled: isOtherCompleted,
    })
  }

  options.push({
    value: '__new__',
    label: `+ 新建组 (组 ${nextGroupId})`,
    disabled: false,
  })

  return options
}
