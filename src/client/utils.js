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

export function calculateCurrentAcademicWeek(firstMondayStr) {
  if (!firstMondayStr || typeof firstMondayStr !== 'string') return 1
  const parts = firstMondayStr.split('-').map(Number)
  if (parts.length !== 3) return 1
  const firstMonday = new Date(parts[0], parts[1] - 1, parts[2])
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const diffDays = Math.floor((today.getTime() - firstMonday.getTime()) / (24 * 3600 * 1000))
  if (diffDays < 0) return 1
  return Math.min(25, Math.max(1, Math.floor(diffDays / 7) + 1))
}

export const COURSE_PALETTES = [
  { bg: 'rgba(59, 130, 246, 0.11)', border: 'rgba(59, 130, 246, 0.30)', accent: '#3b82f6' },
  { bg: 'rgba(16, 185, 129, 0.11)', border: 'rgba(16, 185, 129, 0.30)', accent: '#10b981' },
  { bg: 'rgba(139, 92, 246, 0.11)', border: 'rgba(139, 92, 246, 0.30)', accent: '#8b5cf6' },
  { bg: 'rgba(245, 158, 11, 0.11)', border: 'rgba(245, 158, 11, 0.30)', accent: '#f59e0b' },
  { bg: 'rgba(236, 72, 153, 0.11)', border: 'rgba(236, 72, 153, 0.30)', accent: '#ec4899' },
  { bg: 'rgba(14, 165, 233, 0.11)', border: 'rgba(14, 165, 233, 0.30)', accent: '#0ea5e9' },
  { bg: 'rgba(20, 184, 166, 0.11)', border: 'rgba(20, 184, 166, 0.30)', accent: '#14b8a6' },
  { bg: 'rgba(99, 102, 241, 0.11)', border: 'rgba(99, 102, 241, 0.30)', accent: '#6366f1' },
]

export function getCoursePalette(name) {
  let hash = 0
  for (let i = 0; i < (name || '').length; i++) {
    hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0
  }
  return COURSE_PALETTES[Math.abs(hash) % COURSE_PALETTES.length]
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
