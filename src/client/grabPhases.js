/**
 * 选课阶段（组别）官方名称、顺序与免关键词浏览能力规范化工具
 * 零 React / DOM 依赖，供 CourseGrabView.jsx 与 tests/client/grab_phases.test.mjs 共用。
 */

export const AUTO_LOAD_PHASE_STORAGE_KEY = 'scu_grab_auto_load_on_phase_switch'

/**
 * 与川大 URP 教务系统标签页及后台接口严格一一对应的四个官方组别：
 * - plan   -> 方案选课 (planCourse / rwfalist / dealType=2)
 * - depart -> 系任选课 (departCourse / rwXirxkZlList / dealType=4)
 * - school -> 校任选课 (schoolCourse / rwXarxkZlList / dealType=3)
 * - free   -> 自由选课 (freeCourse / rwRxkZlList / dealType=5)
 */
export const OFFICIAL_GRAB_PHASES = Object.freeze([
  Object.freeze({ id: 'plan', name: '方案选课', allowEmptySearch: true }),
  Object.freeze({ id: 'depart', name: '系任选课', allowEmptySearch: true }),
  Object.freeze({ id: 'school', name: '校任选课', allowEmptySearch: true }),
  Object.freeze({ id: 'free', name: '自由选课', allowEmptySearch: false }),
])

const OFFICIAL_PHASE_MAP = new Map(OFFICIAL_GRAB_PHASES.map((p) => [p.id, p]))

/**
 * 规范化后端返回的选课阶段列表。
 * 即使旧后端进程尚未重启仍返回旧名称/旧顺序，也会强制统一为官方名称、官方顺序与正确的 allowEmptySearch 标志。
 */
export function normalizeGrabPhases(rawPhases) {
  const input = Array.isArray(rawPhases) ? rawPhases : []
  const byId = new Map()
  const extras = []

  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.id || '').trim()
    if (!id) continue
    if (OFFICIAL_PHASE_MAP.has(id)) {
      if (!byId.has(id)) byId.set(id, item)
    } else {
      extras.push({
        ...item,
        id,
        name: String(item.name || item.label || id),
        allowEmptySearch: Boolean(item.allowEmptySearch),
      })
    }
  }

  const normalizedOfficial = OFFICIAL_GRAB_PHASES.map((official) => {
    const raw = byId.get(official.id)
    return {
      ...(raw || {}),
      id: official.id,
      name: official.name,
      allowEmptySearch: official.allowEmptySearch,
    }
  })

  return [...normalizedOfficial, ...extras]
}

export function getGrabPhaseMeta(phases, phaseId) {
  const targetId = String(phaseId || '').trim()
  const list = Array.isArray(phases) ? phases : []
  return list.find((p) => p?.id === targetId) || OFFICIAL_PHASE_MAP.get(targetId) || OFFICIAL_PHASE_MAP.get('free')
}

export function canPhaseBrowseAll(phases, phaseId) {
  return Boolean(getGrabPhaseMeta(phases, phaseId)?.allowEmptySearch)
}

function resolveStorage(storage) {
  if (storage !== undefined) return storage
  try {
    return typeof globalThis !== 'undefined' && globalThis.localStorage ? globalThis.localStorage : null
  } catch {
    return null
  }
}

export function readAutoLoadPhasePref(storage) {
  const store = resolveStorage(storage)
  if (!store || typeof store.getItem !== 'function') return true
  try {
    const raw = store.getItem(AUTO_LOAD_PHASE_STORAGE_KEY)
    if (raw === null || raw === undefined || raw === '') return true
    return raw !== '0' && raw !== 'false'
  } catch {
    return true
  }
}

export function writeAutoLoadPhasePref(enabled, storage) {
  const store = resolveStorage(storage)
  if (!store || typeof store.setItem !== 'function') return
  try {
    store.setItem(AUTO_LOAD_PHASE_STORAGE_KEY, enabled ? '1' : '0')
  } catch {}
}
