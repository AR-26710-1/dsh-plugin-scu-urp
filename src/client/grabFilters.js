/**
 * 选课课程属性（必修/选修/任选等）与课程类别（kclbmc/kclbdm）筛选纯逻辑
 * 零 React / DOM 依赖，供 CourseGrabView.jsx 与 tests/client/grab_filters.test.mjs 共用。
 */

export const UNLABELED_FILTER_VALUE = '__UNLABELED__'
export const UNLABELED_FILTER_LABEL = '未标注'
export const PROPERTY_SORT_ORDER = Object.freeze(['必修', '选修', '任选'])

const PROPERTY_CODE_MAP = Object.freeze({
  '001': '必修',
  '002': '选修',
  '003': '任选',
})

const PROPERTY_RAW_KEYS = Object.freeze([
  'kcsxmc',
  'KCSXMC',
  'coursePropertiesName',
  'COURSEPROPERTIESNAME',
  'kcsx',
  'KCSX',
  'kcxzmc',
  'KCXZMC',
  'xksxmc',
  'XKSXMC',
  'kcsxm',
  'KCSXM',
  'property',
])

const IGNORED_PROPERTY_VALUES = new Set(['-', '--', '无', 'null', 'none', 'n/a'])

/**
 * 提取课程类别名称（兼容旧后端仅返回 raw 字段的情况）
 */
export function resolveCourseCategory(course) {
  if (!course || typeof course !== 'object') return ''
  const direct = String(course.courseCategory || '').trim()
  if (direct) return direct
  const raw = course.raw
  if (!raw || typeof raw !== 'object') return ''
  return String(raw.kclbmc || raw.KCLBMC || raw.kclbm || raw.KCLBM || '').trim()
}

/**
 * 忠实提取课程属性并做智能弱推断（与后端 course_grabber.resolve_course_property 保持严格一致）：
 * 1. 优先读取课程对象的 courseProperty 字段
 * 2. 否则读取 raw 中的原始属性字段（兼容 001/002/003 代码映射）
 * 3. 缺失时按课程类别关键词（必修 / 任选·公选 / 选修·限选）弱推断
 * 4. 仍缺失且属于 depart / school 阶段时弱推断为「任选」
 * 5. 其余返回空字符串（筛选时归入「未标注」，卡片上不渲染「未标注」徽章）
 */
export function resolveCourseProperty(course, phase = '') {
  if (!course || typeof course !== 'object') return ''
  const direct = String(course.courseProperty || '').trim()
  if (direct && !IGNORED_PROPERTY_VALUES.has(direct.toLowerCase())) {
    return PROPERTY_CODE_MAP[direct] || direct
  }

  const raw = course.raw
  if (raw && typeof raw === 'object') {
    for (const key of PROPERTY_RAW_KEYS) {
      const val = raw[key]
      if (val === null || val === undefined) continue
      const s = String(val).trim()
      if (!s || IGNORED_PROPERTY_VALUES.has(s.toLowerCase())) continue
      return PROPERTY_CODE_MAP[s] || s
    }
  }

  const cat = resolveCourseCategory(course)
  if (cat) {
    if (cat.includes('必修')) return '必修'
    if (cat.includes('任选') || cat.includes('公选')) return '任选'
    if (cat.includes('选修') || cat.includes('限选')) return '选修'
  }

  const ph = String(phase || '').trim().toLowerCase()
  if (ph === 'depart' || ph === 'school') {
    return '任选'
  }
  return ''
}

/**
 * 课程属性徽章配色类（避免与「余量/已选」绿色和「时间冲突」红色混淆）
 */
export function getCoursePropertyBadgeClass(property) {
  const prop = String(property || '').trim()
  if (!prop) return ''
  if (prop.includes('必修')) return 'scu-badge--blue'
  if (prop.includes('任选') || prop.includes('公选')) return 'scu-badge--teal'
  if (prop.includes('选修') || prop.includes('限选')) return 'scu-badge--amber'
  return ''
}

/**
 * 汇总当前检索结果的课程属性与课程类别选项及对应计数。
 */
export function summarizeCourseFilterOptions(courses, phase = '') {
  const list = Array.isArray(courses) ? courses : []
  const propCounts = new Map()
  const catCounts = new Map()

  for (const c of list) {
    const prop = resolveCourseProperty(c, phase) || UNLABELED_FILTER_VALUE
    propCounts.set(prop, (propCounts.get(prop) || 0) + 1)

    const cat = resolveCourseCategory(c) || UNLABELED_FILTER_VALUE
    catCounts.set(cat, (catCounts.get(cat) || 0) + 1)
  }

  const propRank = (val) => {
    if (val === UNLABELED_FILTER_VALUE) return 999
    const idx = PROPERTY_SORT_ORDER.indexOf(val)
    return idx >= 0 ? idx : 100
  }

  const propertyOptions = [...propCounts.entries()]
    .sort(([va, ca], [vb, cb]) => {
      const ra = propRank(va)
      const rb = propRank(vb)
      if (ra !== rb) return ra - rb
      if (cb !== ca) return cb - ca
      return String(va).localeCompare(String(vb), 'zh-CN')
    })
    .map(([value, count]) => ({
      value,
      label: value === UNLABELED_FILTER_VALUE ? UNLABELED_FILTER_LABEL : value,
      count,
    }))

  const categoryOptions = [...catCounts.entries()]
    .sort(([va, ca], [vb, cb]) => {
      const ua = va === UNLABELED_FILTER_VALUE ? 1 : 0
      const ub = vb === UNLABELED_FILTER_VALUE ? 1 : 0
      if (ua !== ub) return ua - ub
      if (cb !== ca) return cb - ca
      return String(va).localeCompare(String(vb), 'zh-CN')
    })
    .map(([value, count]) => ({
      value,
      label: value === UNLABELED_FILTER_VALUE ? UNLABELED_FILTER_LABEL : value,
      count,
    }))

  return { propertyOptions, categoryOptions }
}

/**
 * 本地联合筛选：
 * - properties: 多选数组（OR），为空数组表示不限
 * - category: 单选字符串，为空字符串表示不限
 * - 两个维度之间为 AND 关系
 */
export function filterSearchCourses(
  courses,
  { properties = [], category = '', phase = '' } = {}
) {
  const list = Array.isArray(courses) ? courses : []
  const propSet = new Set(
    Array.isArray(properties) ? properties.map((v) => String(v || '').trim()).filter(Boolean) : []
  )
  const targetCat = String(category || '').trim()

  if (propSet.size === 0 && !targetCat) {
    return list
  }

  return list.filter((c) => {
    if (propSet.size > 0) {
      const propKey = resolveCourseProperty(c, phase) || UNLABELED_FILTER_VALUE
      if (!propSet.has(propKey)) return false
    }
    if (targetCat) {
      const catKey = resolveCourseCategory(c) || UNLABELED_FILTER_VALUE
      if (catKey !== targetCat) return false
    }
    return true
  })
}

/**
 * 切换课程属性多选胶囊选中态；传入空字符串（全部）时清空已选。
 */
export function togglePropertyFilterSelection(currentList, value) {
  const target = String(value || '').trim()
  if (!target) return []
  const list = Array.isArray(currentList) ? currentList.filter(Boolean) : []
  if (list.includes(target)) {
    return list.filter((item) => item !== target)
  }
  return [...list, target]
}

/**
 * 规范化后端 /api/grab/categories 返回的课程类别选项列表（过滤无效项并按 code 去重保序）。
 */
export function normalizeServerCategories(rawCategories) {
  if (!Array.isArray(rawCategories)) return []
  const seen = new Set()
  const out = []
  for (const item of rawCategories) {
    if (!item || typeof item !== 'object') continue
    const code = String(item.code ?? item.value ?? '').trim()
    const name = String(item.name ?? item.label ?? '').trim()
    if (!code || !name || seen.has(code)) continue
    seen.add(code)
    out.push({ code, name })
  }
  return out
}
