export function getCourseUniqueKey(c) {
  if (!c) return 'unknown'
  if (c.id) return String(c.id)
  const num = c.courseNumber || ''
  const seq = c.unitNumber || ''
  if (num && seq) return `${num}_${seq}`
  return c.name || 'unnamed'
}

export function parseWeekDescription(desc) {
  if (!desc || typeof desc !== 'string') return Array.from({ length: 16 }, (_, i) => i + 1)
  const weeks = new Set()
  const str = desc.trim()
  let found = false
  for (const m of str.matchAll(/(\d+)\s*[-~至到]\s*(\d+)/g)) {
    found = true
    const start = parseInt(m[1], 10)
    const end = parseInt(m[2], 10)
    for (let i = Math.min(start, end); i <= Math.max(start, end) && i <= 30; i++) {
      if (str.includes('单周') && i % 2 === 0) continue
      if (str.includes('双周') && i % 2 !== 0) continue
      weeks.add(i)
    }
  }
  if (!found) {
    for (const m of str.matchAll(/\b(\d+)\b/g)) {
      const w = parseInt(m[1], 10)
      if (w >= 1 && w <= 30) {
        weeks.add(w)
      }
    }
  }
  return weeks.size > 0 ? Array.from(weeks).sort((a, b) => a - b) : Array.from({ length: 16 }, (_, i) => i + 1)
}

export function safeFixed(val, digits = 2, fallback = '--') {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback
  const num = Number(val)
  if (!Number.isFinite(num)) return fallback
  return num.toFixed(digits)
}

export function safeArray(val) {
  return Array.isArray(val) ? val : []
}

export function calculateCurrentAcademicWeek(firstMondayStr) {
  if (!firstMondayStr || typeof firstMondayStr !== 'string') return 1
  const parts = firstMondayStr.split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return 1
  const [y, m, d] = parts
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return 1
  const firstMonday = new Date(y, m - 1, d)
  if (Number.isNaN(firstMonday.getTime())) return 1
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const diffDays = Math.floor((today.getTime() - firstMonday.getTime()) / (24 * 3600 * 1000))
  if (diffDays < 0) return 1
  return Math.min(25, Math.max(1, Math.floor(diffDays / 7) + 1))
}

/**
 * 按本地时区格式化日期为 YYYY-MM-DD（避免 toISOString 的 UTC 偏移问题）
 */
export function formatLocalDate(date = new Date(), offsetDays = 0) {
  let base
  if (date instanceof Date) {
    base = new Date(date.getTime())
  } else if (date != null) {
    base = new Date(date)
  } else {
    base = new Date()
  }
  if (Number.isNaN(base.getTime())) {
    base = new Date()
  }
  const offset = Number(offsetDays) || 0
  if (offset !== 0) {
    base.setDate(base.getDate() + offset)
  }
  const y = base.getFullYear()
  const m = String(base.getMonth() + 1).padStart(2, '0')
  const d = String(base.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * 四川大学官方标准 4.0 绩点换算（支持百分制数值与常见等级制字符串）
 * 90+=4.0, 85+=3.7, 82+=3.3, 78+=3.0, 75+=2.7, 72+=2.3, 68+=2.0, 64+=1.5, 60+=1.0, <60=0.0
 */
const LETTER_GPA_MAP = {
  'A+': 4.0,
  A: 4.0,
  'A-': 3.7,
  'B+': 3.3,
  B: 3.0,
  'B-': 2.7,
  'C+': 2.3,
  C: 2.0,
  'C-': 1.7,
  'D+': 1.3,
  D: 1.0,
  F: 0.0,
  优秀: 4.0,
  良好: 3.3,
  中等: 2.3,
  及格: 1.0,
  通过: 1.0,
  合格: 1.0,
  不及格: 0.0,
  不通过: 0.0,
  不合格: 0.0,
}

export function scoreToScuGpa(score) {
  if (score == null || score === '') return 0.0
  if (typeof score === 'string') {
    const trimmed = score.trim()
    const upper = trimmed.toUpperCase()
    if (Object.prototype.hasOwnProperty.call(LETTER_GPA_MAP, upper)) {
      return LETTER_GPA_MAP[upper]
    }
    if (Object.prototype.hasOwnProperty.call(LETTER_GPA_MAP, trimmed)) {
      return LETTER_GPA_MAP[trimmed]
    }
  }
  const num = Number(score)
  if (!Number.isFinite(num)) return 0.0
  if (num >= 90) return 4.0
  if (num >= 85) return 3.7
  if (num >= 82) return 3.3
  if (num >= 78) return 3.0
  if (num >= 75) return 2.7
  if (num >= 72) return 2.3
  if (num >= 68) return 2.0
  if (num >= 64) return 1.5
  if (num >= 60) return 1.0
  return 0.0
}

/**
 * 12 种低饱和度、高通透感、浅/深双主题皆克制耐看的 DSH 课表色板
 */
export const COURSE_PALETTES = [
  { bg: 'rgba(79, 125, 243, 0.11)', border: 'rgba(79, 125, 243, 0.28)', accent: '#4f7df3' }, // 雾霭蓝
  { bg: 'rgba(31, 157, 122, 0.11)', border: 'rgba(31, 157, 122, 0.28)', accent: '#1f9d7a' }, // 青玉绿
  { bg: 'rgba(124, 106, 230, 0.11)', border: 'rgba(124, 106, 230, 0.28)', accent: '#7c6ae6' }, // 柔紫罗兰
  { bg: 'rgba(217, 138, 43, 0.12)', border: 'rgba(217, 138, 43, 0.30)', accent: '#d98a2b' }, // 琥珀暖金
  { bg: 'rgba(212, 98, 140, 0.11)', border: 'rgba(212, 98, 140, 0.28)', accent: '#d4628c' }, // 玫瑰柔粉
  { bg: 'rgba(44, 142, 201, 0.11)', border: 'rgba(44, 142, 201, 0.28)', accent: '#2c8ec9' }, // 晴空青
  { bg: 'rgba(35, 155, 149, 0.11)', border: 'rgba(35, 155, 149, 0.28)', accent: '#239b95' }, // 孔雀青
  { bg: 'rgba(99, 112, 220, 0.11)', border: 'rgba(99, 112, 220, 0.28)', accent: '#6370dc' }, // 柔和靛蓝
  { bg: 'rgba(220, 111, 87, 0.11)', border: 'rgba(220, 111, 87, 0.28)', accent: '#dc6f57' }, // 柔和珊瑚
  { bg: 'rgba(98, 153, 76, 0.12)', border: 'rgba(98, 153, 76, 0.28)', accent: '#62994c' }, // 苔藓绿
  { bg: 'rgba(167, 103, 204, 0.11)', border: 'rgba(167, 103, 204, 0.28)', accent: '#a767cc' }, // 丁香紫
  { bg: 'rgba(100, 125, 150, 0.12)', border: 'rgba(100, 125, 150, 0.30)', accent: '#647d96' }, // 石板蓝灰
]

/**
 * 基于 FNV-1a 哈希稳定映射课程色板，空名称按 fallbackIdx 兜底
 */
export function getCoursePalette(name, fallbackIdx = 0) {
  const key = typeof name === 'string' ? name.trim() : ''
  if (!key) {
    const idx = Math.abs(Math.trunc(Number(fallbackIdx) || 0)) % COURSE_PALETTES.length
    return COURSE_PALETTES[idx]
  }
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return COURSE_PALETTES[(hash >>> 0) % COURSE_PALETTES.length]
}

export const TIMETABLE_WANGJIANG_HUAXI = [
  { session: 1, start: '08:00', end: '08:45', period: '上午' },
  { session: 2, start: '08:55', end: '09:40', period: '上午' },
  { session: 3, start: '10:00', end: '10:45', period: '上午' },
  { session: 4, start: '10:55', end: '11:40', period: '上午' },
  { session: 5, start: '14:00', end: '14:45', period: '下午' },
  { session: 6, start: '14:55', end: '15:40', period: '下午' },
  { session: 7, start: '15:50', end: '16:35', period: '下午' },
  { session: 8, start: '16:55', end: '17:40', period: '下午' },
  { session: 9, start: '17:50', end: '18:35', period: '下午' },
  { session: 10, start: '19:30', end: '20:15', period: '晚上' },
  { session: 11, start: '20:25', end: '21:10', period: '晚上' },
  { session: 12, start: '21:20', end: '22:05', period: '晚上' },
]

export const TIMETABLE_JIANGAN = [
  { session: 1, start: '08:15', end: '09:00', period: '上午' },
  { session: 2, start: '09:10', end: '09:55', period: '上午' },
  { session: 3, start: '10:15', end: '11:00', period: '上午' },
  { session: 4, start: '11:10', end: '11:55', period: '上午' },
  { session: 5, start: '13:50', end: '14:35', period: '下午' },
  { session: 6, start: '14:45', end: '15:30', period: '下午' },
  { session: 7, start: '15:40', end: '16:25', period: '下午' },
  { session: 8, start: '16:45', end: '17:30', period: '下午' },
  { session: 9, start: '17:40', end: '18:25', period: '下午' },
  { session: 10, start: '19:20', end: '20:05', period: '晚上' },
  { session: 11, start: '20:15', end: '21:00', period: '晚上' },
  { session: 12, start: '21:10', end: '21:55', period: '晚上' },
]

export function getOfficialScuTimetable(campus) {
  if (
    campus === '01' ||
    campus === '02' ||
    campus === '望江' ||
    campus === '华西' ||
    (typeof campus === 'string' && (campus.includes('望江') || campus.includes('华西')))
  ) {
    return TIMETABLE_WANGJIANG_HUAXI
  }
  return TIMETABLE_JIANGAN
}

export const DAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']
