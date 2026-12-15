import React, { useState, useMemo } from 'react'
import { DAY_NAMES, getCoursePalette, parseWeekDescription } from '../utils.js'
import {
  RefreshIcon,
  GridIcon,
  ListIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  InfoIcon,
  XIcon,
  CalendarIcon,
} from '../icons.jsx'

const DAY_CHAR_TO_NUM = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
}

const SESSION_BANDS = [
  [1, 4],
  [5, 9],
  [10, 12],
]

function sessionToGrabGridRow(session) {
  const s = Math.max(1, Math.min(12, Number(session) || 1))
  if (s <= 4) return s + 1
  if (s <= 9) return s + 2
  return s + 3
}

/**
 * 将跨午休/晚间分隔带的节次区间切分为自然段 (1-4 / 5-9 / 10-12)
 */
function splitSessionSegments(startSession, continuingSessions) {
  const s = Math.max(1, Math.min(12, Number(startSession) || 1))
  const e = Math.max(s, Math.min(12, s + Math.max(1, Number(continuingSessions) || 1) - 1))
  const segs = []
  for (const [bStart, bEnd] of SESSION_BANDS) {
    const lo = Math.max(s, bStart)
    const hi = Math.min(e, bEnd)
    if (lo <= hi) {
      segs.push({ start: lo, end: hi, span: hi - lo + 1 })
    }
  }
  return segs
}

/**
 * 统一规范化校区名称 (01->望江, 02->华西, 03->江安，去掉冗余'校区'后缀)
 */
export function normalizeCampusName(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s === '01') return '望江'
  if (s === '02') return '华西'
  if (s === '03') return '江安'
  if (s.endsWith('校区') && s.length > 2) return s.slice(0, -2).trim()
  return s
}

/**
 * 格式化教学楼与教室名称；compact=true 时适合窄周历格子，一眼分辨一教B / 综合楼B
 */
export function formatBuildingRoom(building, classroom, compact = false) {
  let b = String(building || '').trim()
  const r = String(classroom || '').trim()
  if (compact && b) {
    b = b
      .replace(/综合楼([A-Za-z0-9]*)座?/g, '综$1')
      .replace(/第?一教学楼([A-Za-z0-9]*)座?/g, '一教$1')
      .replace(/一教([A-Za-z0-9]*)座?/g, '一教$1')
      .replace(/第?二教学楼([A-Za-z0-9]*)座?/g, '二教$1')
      .replace(/二教([A-Za-z0-9]*)座?/g, '二教$1')
      .replace(/基础教学楼([A-Za-z0-9]*)座?/g, '基教$1')
      .replace(/基教楼?([A-Za-z0-9]*)座?/g, '基教$1')
      .replace(/文科楼([A-Za-z0-9]*)座?/g, '文科$1')
      .replace(/座$/, '')
  }
  if (b && r) {
    if (r.includes(b)) return r
    const rawB = String(building || '').trim()
    if (compact && rawB && r.includes(rawB)) return r.replace(rawB, b)
    return `${b} ${r}`
  }
  return b || r
}

/**
 * 提取课程所属校区（去重拼接，如 '江安' 或 '江安/望江'）
 */
export function getCourseCampus(course) {
  if (!course || typeof course !== 'object') return ''
  const set = []
  const pushCampus = (val) => {
    if (!val) return
    String(val)
      .split(/[/,，;；]+/)
      .map((x) => normalizeCampusName(x))
      .filter(Boolean)
      .forEach((norm) => {
        if (!set.includes(norm)) set.push(norm)
      })
  }
  pushCampus(course.campus)
  if (!set.length && Array.isArray(course.schedules)) {
    course.schedules.forEach((s) => pushCampus(s?.campus))
  }
  if (!set.length && course.raw && typeof course.raw === 'object') {
    pushCampus(
      course.raw.xqm ||
        course.raw.XQM ||
        course.raw.kkxqm ||
        course.raw.KKXQM ||
        course.raw.campusName ||
        course.raw.xq ||
        course.raw.XQ ||
        course.raw.kkxqh
    )
  }
  return set.join('/')
}

/**
 * 提取课程完整地点展示（校区 · 教学楼 教室，避免仅显示教室号导致混淆）
 */
export function getCourseFullLocation(course) {
  if (!course || typeof course !== 'object') return ''
  const scheds = Array.isArray(course.schedules) ? course.schedules : []
  const locs = []
  for (const s of scheds) {
    if (!s || typeof s !== 'object') continue
    const sc = normalizeCampusName(s.campus || course.campus)
    const br = formatBuildingRoom(s.building, s.classroom, false)
    const full = sc && br ? (br.startsWith(sc) ? br : `${sc} · ${br}`) : sc || br
    if (full && !locs.includes(full)) locs.push(full)
  }
  if (locs.length > 0) return locs.join(' / ')

  if (course.location) return String(course.location).trim()
  const cCampus = getCourseCampus(course)
  const rawBuilding = String(course.raw?.jxlm || course.raw?.JXLM || course.raw?.teachingBuildingName || '').trim()
  const rawRoom = String(course.classroom || course.raw?.jasm || course.raw?.JASM || '').trim()
  const br = formatBuildingRoom(rawBuilding, rawRoom, false)
  if (cCampus && br) return br.startsWith(cCampus) ? br : `${cCampus} · ${br}`
  return cCampus || br
}

/**
 * 统计已选课表中的主校区（用于识别跨校区选课风险）
 */
export function detectPrimaryCampus(selectedCourses = []) {
  const counts = new Map()
  for (const c of selectedCourses || []) {
    const campus = getCourseCampus(c)
    if (!campus) continue
    for (const part of campus.split('/')) {
      const clean = normalizeCampusName(part)
      if (!clean) continue
      counts.set(clean, (counts.get(clean) || 0) + 1)
    }
  }
  let best = ''
  let bestCount = 0
  for (const [name, cnt] of counts.entries()) {
    if (cnt > bestCount) {
      best = name
      bestCount = cnt
    }
  }
  return best
}

export function isCourseCrossCampus(courseCampus, primaryCampus) {
  if (!courseCampus || !primaryCampus) return false
  const parts = String(courseCampus)
    .split('/')
    .map((p) => normalizeCampusName(p))
    .filter(Boolean)
  if (!parts.length) return false
  return !parts.includes(normalizeCampusName(primaryCampus))
}

export function getCampusBadgeMeta(courseCampus, primaryCampus = '') {
  const norm = String(courseCampus || '').trim()
  if (!norm) return null
  const cross = isCourseCrossCampus(norm, primaryCampus)
  if (cross) {
    return {
      label: `跨校区 · ${norm}`,
      badgeClass: 'scu-badge--red',
      isCrossCampus: true,
    }
  }
  if (norm.includes('望江')) return { label: `${norm}校区`, badgeClass: 'scu-badge--amber', isCrossCampus: false }
  if (norm.includes('江安')) return { label: `${norm}校区`, badgeClass: 'scu-badge--blue', isCrossCampus: false }
  if (norm.includes('华西')) return { label: `${norm}校区`, badgeClass: 'scu-badge--green', isCrossCampus: false }
  return { label: norm, badgeClass: '', isCrossCampus: false }
}

function normalizeScheduleItem(s) {
  if (!s || typeof s !== 'object') return null
  const day = Number(s.day)
  const startSession = Number(s.startSession)
  const continuingSessions = Math.max(1, Number(s.continuingSessions) || 1)
  if (!Number.isFinite(day) || day < 1 || day > 7) return null
  if (!Number.isFinite(startSession) || startSession < 1 || startSession > 12) return null
  const weeks = Array.isArray(s.weeks)
    ? s.weeks.map((w) => Number(w)).filter((w) => Number.isFinite(w) && w >= 1 && w <= 30)
    : s.weekDescription
      ? parseWeekDescription(s.weekDescription)
      : []
  return {
    day,
    startSession,
    continuingSessions: Math.min(13 - startSession, continuingSessions),
    weeks,
    weekDescription: String(s.weekDescription || '').trim(),
    campus: normalizeCampusName(s.campus || ''),
    building: String(s.building || '').trim(),
    classroom: String(s.classroom || '').trim(),
  }
}

/**
 * 从课程对象中提取标准排课数组；优先使用后端返回的 schedules，否则从 schedule 文本兜底解析
 */
export function extractCourseSchedules(course) {
  if (!course || typeof course !== 'object') return []
  if (Array.isArray(course.schedules) && course.schedules.length > 0) {
    const normalized = course.schedules.map(normalizeScheduleItem).filter(Boolean)
    if (normalized.length > 0) return normalized
  }

  const text = String(course.schedule || course.scheduleText || '').trim()
  if (!text) return []

  const results = []
  const parts = text.split(/[;；\n]+/).map((p) => p.trim()).filter(Boolean)
  for (const part of parts) {
    const dayM = part.match(/(?:周|星期)([一二三四五六日天1-7])/)
    const secM = part.match(/第?(\d+)(?:[-~至到](\d+))?节/)
    if (!dayM || !secM) continue
    const day = DAY_CHAR_TO_NUM[dayM[1]] || 0
    const startSession = parseInt(secM[1], 10)
    const endSession = secM[2] ? parseInt(secM[2], 10) : startSession
    if (day >= 1 && day <= 7 && startSession >= 1 && startSession <= 12) {
      const wMatch = part.match(/\d+(?:[-~至到]\d+)?周(?:\([单双]\))?/)
      const weekDescription = wMatch ? wMatch[0] : ''
      const weeks = weekDescription ? parseWeekDescription(weekDescription) : []
      results.push({
        day,
        startSession,
        continuingSessions: Math.max(1, Math.min(13 - startSession, endSession - startSession + 1)),
        weeks,
        weekDescription,
        campus: String(course.campus || '').trim(),
        building: '',
        classroom: String(course.classroom || '').trim(),
      })
    }
  }
  return results
}

/**
 * 判断两组周次列表是否存在交集；任一方为空时保守视为可能重叠
 */
export function weeksOverlap(weeksA, weeksB) {
  const hasA = Array.isArray(weeksA) && weeksA.length > 0
  const hasB = Array.isArray(weeksB) && weeksB.length > 0
  if (!hasA || !hasB) return true
  const setB = new Set(weeksB)
  return weeksA.some((w) => setB.has(w))
}

function getCourseIdentityKey(course) {
  if (!course) return ''
  const cId = String(course.courseId || course.courseNumber || '').trim()
  const seq = String(course.seqNo || course.unitNumber || '').trim()
  if (cId && seq) return `${cId}_${seq}`
  return String(course.kcId || course.displayId || course.name || '').trim()
}

function isSameCourseIdentity(a, b) {
  if (!a || !b) return false
  const aCid = String(a.courseId || a.courseNumber || '').trim()
  const aSeq = String(a.seqNo || a.unitNumber || '').trim()
  const bCid = String(b.courseId || b.courseNumber || '').trim()
  const bSeq = String(b.seqNo || b.unitNumber || '').trim()
  if (aCid && aSeq && bCid && bSeq) {
    return aCid === bCid && aSeq === bSeq
  }
  const aKc = String(a.kcId || '').trim()
  const bKc = String(b.kcId || '').trim()
  return Boolean(aKc && bKc && aKc === bKc)
}

function scheduleMatchesWeek(sched, activeWeek) {
  if (activeWeek === 'ALL' || !activeWeek) return true
  const wNum = Number(activeWeek)
  if (!Number.isFinite(wNum)) return true
  if (!Array.isArray(sched.weeks) || sched.weeks.length === 0) return true
  return sched.weeks.includes(wNum)
}

/**
 * 分析候选课程与已选课程集合在指定周次视图下的时间冲突情况
 */
export function analyzeCourseConflict(candidateCourse, selectedCourses = [], activeWeek = 'ALL') {
  const empty = {
    isAlreadySelected: false,
    hasConflict: false,
    conflicts: [],
    conflictingCourseKeys: new Set(),
    hasSameSlotDiffWeek: [],
    candidateSchedules: [],
  }
  if (!candidateCourse) return empty

  const isAlreadySelected = (selectedCourses || []).some((sc) => isSameCourseIdentity(candidateCourse, sc))
  const candSchedules = extractCourseSchedules(candidateCourse).filter((s) => scheduleMatchesWeek(s, activeWeek))
  if (!candSchedules.length) {
    return { ...empty, isAlreadySelected, candidateSchedules: [] }
  }

  const conflicts = []
  const conflictingCourseKeys = new Set()
  const hasSameSlotDiffWeek = []

  for (const candSched of candSchedules) {
    const cStart = candSched.startSession
    const cEnd = cStart + candSched.continuingSessions - 1

    for (const existing of selectedCourses || []) {
      if (isSameCourseIdentity(candidateCourse, existing)) continue
      const existScheds = extractCourseSchedules(existing).filter((s) => scheduleMatchesWeek(s, activeWeek))
      for (const existSched of existScheds) {
        if (existSched.day !== candSched.day) continue
        const eStart = existSched.startSession
        const eEnd = eStart + existSched.continuingSessions - 1
        const overlapStart = Math.max(cStart, eStart)
        const overlapEnd = Math.min(cEnd, eEnd)
        if (overlapStart > overlapEnd) continue

        if (activeWeek !== 'ALL' || weeksOverlap(candSched.weeks, existSched.weeks)) {
          let overlapWeeks = []
          if (activeWeek !== 'ALL') {
            overlapWeeks = [Number(activeWeek)]
          } else if (candSched.weeks.length && existSched.weeks.length) {
            const setE = new Set(existSched.weeks)
            overlapWeeks = candSched.weeks.filter((w) => setE.has(w))
          }
          conflicts.push({
            day: candSched.day,
            overlapStart,
            overlapEnd,
            existingCourse: existing,
            existingSchedule: existSched,
            candidateSchedule: candSched,
            overlapWeeks,
          })
          conflictingCourseKeys.add(getCourseIdentityKey(existing))
        } else {
          hasSameSlotDiffWeek.push({
            day: candSched.day,
            overlapStart,
            overlapEnd,
            existingCourse: existing,
          })
        }
      }
    }
  }

  return {
    isAlreadySelected,
    hasConflict: conflicts.length > 0,
    conflicts,
    conflictingCourseKeys,
    hasSameSlotDiffWeek,
    candidateSchedules: candSchedules,
  }
}

/**
 * 为每天的已选课表块计算并排分栏布局
 */
function layoutGrabDayBlocks(dayBlocks) {
  if (!dayBlocks.length) return []
  const sorted = [...dayBlocks].sort((a, b) => a.start - b.start || b.span - a.span)
  const clusters = []
  let current = []
  let maxEnd = -1

  for (const entry of sorted) {
    if (!current.length || entry.start <= maxEnd) {
      current.push(entry)
      maxEnd = Math.max(maxEnd, entry.end)
    } else {
      clusters.push(current)
      current = [entry]
      maxEnd = entry.end
    }
  }
  if (current.length) clusters.push(current)

  const placed = []
  for (const cluster of clusters) {
    const colEnds = []
    const temp = []
    for (const entry of cluster) {
      let colIndex = colEnds.findIndex((end) => end < entry.start)
      if (colIndex === -1) {
        colIndex = colEnds.length
        colEnds.push(entry.end)
      } else {
        colEnds[colIndex] = entry.end
      }
      temp.push({ ...entry, colIndex })
    }
    const colCount = Math.max(1, colEnds.length)
    for (const item of temp) {
      placed.push({ ...item, colCount })
    }
  }
  return placed
}

function formatConflictSummary(conflicts) {
  if (!conflicts || !conflicts.length) return ''
  const seen = new Set()
  const parts = []
  for (const c of conflicts) {
    const dayName = DAY_NAMES[c.day] || `周${c.day}`
    const secLabel = c.overlapStart === c.overlapEnd ? `第${c.overlapStart}节` : `第${c.overlapStart}-${c.overlapEnd}节`
    const label = `《${c.existingCourse?.name || '已选课程'}》(${dayName} ${secLabel})`
    if (!seen.has(label)) {
      seen.add(label)
      parts.push(label)
    }
  }
  return parts.slice(0, 3).join('、') + (parts.length > 3 ? ` 等 ${parts.length} 处` : '')
}

export function GrabSchedulePreview({
  selectedData,
  loading = false,
  error = '',
  hoveredCourse = null,
  pinnedCourse = null,
  onClearPin,
  onRefresh,
  dataSource = 'auto',
  onChangeDataSource,
}) {
  const [viewMode, setViewMode] = useState('grid') // 'grid' | 'list'
  const [selectedWeek, setSelectedWeek] = useState('ALL')

  const selectedCourses = useMemo(
    () => (Array.isArray(selectedData?.courses) ? selectedData.courses : []),
    [selectedData]
  )

  const primaryCampus = useMemo(() => detectPrimaryCampus(selectedCourses), [selectedCourses])

  const activePreviewCourse = hoveredCourse || pinnedCourse || null
  const isPinnedActive = Boolean(!hoveredCourse && pinnedCourse)

  const conflictAnalysis = useMemo(
    () => analyzeCourseConflict(activePreviewCourse, selectedCourses, selectedWeek),
    [activePreviewCourse, selectedCourses, selectedWeek]
  )

  // 已选课程块按自然段切分与分栏布局
  const placedSelectedByDay = useMemo(() => {
    const byDay = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [] }
    selectedCourses.forEach((course, cIdx) => {
      const courseKey = getCourseIdentityKey(course)
      const scheds = extractCourseSchedules(course).filter((s) => scheduleMatchesWeek(s, selectedWeek))
      scheds.forEach((s, sIdx) => {
        const segs = splitSessionSegments(s.startSession, s.continuingSessions)
        segs.forEach((seg, segIdx) => {
          byDay[s.day]?.push({
            uid: `${courseKey || cIdx}_${s.day}_${seg.start}_${sIdx}_${segIdx}`,
            course,
            courseKey,
            schedule: s,
            start: seg.start,
            end: seg.end,
            span: seg.span,
          })
        })
      })
    })
    const laidOut = {}
    for (let d = 1; d <= 7; d++) {
      laidOut[d] = layoutGrabDayBlocks(byDay[d])
    }
    return laidOut
  }, [selectedCourses, selectedWeek])

  // 悬停预览叠加层：按天按冲突节点拆分为“正常预览段”和“冲突标红段”
  const previewOverlaySegments = useMemo(() => {
    if (!activePreviewCourse) return []
    const candScheds = conflictAnalysis.candidateSchedules || []
    if (!candScheds.length) return []

    // 收集冲突节次: Map<day, Set<session>>
    const conflictSessionsByDay = new Map()
    for (const c of conflictAnalysis.conflicts || []) {
      if (!conflictSessionsByDay.has(c.day)) {
        conflictSessionsByDay.set(c.day, new Set())
      }
      const set = conflictSessionsByDay.get(c.day)
      for (let sess = c.overlapStart; sess <= c.overlapEnd; sess++) {
        set.add(sess)
      }
    }

    const overlayBlocks = []
    candScheds.forEach((sched, sIdx) => {
      const conflictSet = conflictSessionsByDay.get(sched.day) || new Set()
      const bandSegs = splitSessionSegments(sched.startSession, sched.continuingSessions)
      bandSegs.forEach((band, bIdx) => {
        let runStart = band.start
        let runConflict = conflictSet.has(band.start)
        for (let sess = band.start + 1; sess <= band.end + 1; sess++) {
          const curConflict = sess <= band.end ? conflictSet.has(sess) : !runConflict
          if (sess > band.end || curConflict !== runConflict) {
            overlayBlocks.push({
              uid: `pv_${sched.day}_${runStart}_${sess - 1}_${sIdx}_${bIdx}`,
              day: sched.day,
              start: runStart,
              end: sess - 1,
              isConflict: runConflict,
              campus: sched.campus || getCourseCampus(activePreviewCourse),
              building: sched.building || '',
              classroom: sched.classroom || '',
            })
            runStart = sess
            runConflict = curConflict
          }
        }
      })
    })
    return overlayBlocks
  }, [activePreviewCourse, conflictAnalysis])

  const renderPreviewBanner = () => {
    if (!activePreviewCourse) {
      if (error) {
        return (
          <div className="scu-grab-preview-banner scu-grab-preview-banner--warn" title={error}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <AlertTriangleIcon size={14} style={{ flexShrink: 0 }} />
              <span className="scu-grab-preview-banner-text">{error}</span>
            </span>
          </div>
        )
      }
      const idleMsg = selectedData?.sourceLabel
        ? `悬停左侧课程即可预览占用与冲突 · ${selectedData.sourceLabel}`
        : '将鼠标放在左侧检索列表或抢课队列的课程上，即可实时预览占用时段与冲突标红'
      return (
        <div className="scu-grab-preview-banner" title={idleMsg}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <InfoIcon size={13} style={{ flexShrink: 0 }} />
            <span className="scu-grab-preview-banner-text">{idleMsg}</span>
          </span>
        </div>
      )
    }

    const pinClearBtn = isPinnedActive && onClearPin ? (
      <button
        type="button"
        className="scu-btn scu-btn--ghost scu-btn--sm"
        style={{ padding: '2px 6px', flexShrink: 0 }}
        onClick={onClearPin}
      >
        <XIcon size={11} /> 取消锁定
      </button>
    ) : null

    const previewLoc = getCourseFullLocation(activePreviewCourse)
    const previewCampus = getCourseCampus(activePreviewCourse)
    const crossCampus = isCourseCrossCampus(previewCampus, primaryCampus)
    const crossHint = crossCampus ? ` · ⚠ 跨校区（${previewCampus} ≠ 主校区${primaryCampus}）` : ''
    const locSuffix = previewLoc ? ` · ${previewLoc}` : ''

    if (conflictAnalysis.isAlreadySelected) {
      const fullTxt = `已在选课结果中：《${activePreviewCourse.name}》${activePreviewCourse.schedule ? ` · ${activePreviewCourse.schedule}` : ''}${locSuffix}`
      return (
        <div className="scu-grab-preview-banner scu-grab-preview-banner--selected" title={fullTxt}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <CheckCircleIcon size={14} style={{ flexShrink: 0 }} />
            <span className="scu-grab-preview-banner-text">
              已在选课结果中：<strong>《{activePreviewCourse.name}》</strong>
              {activePreviewCourse.schedule ? ` · ${activePreviewCourse.schedule}` : ''}
              {locSuffix}
            </span>
          </span>
          {pinClearBtn}
        </div>
      )
    }

    if (conflictAnalysis.hasConflict) {
      const summary = formatConflictSummary(conflictAnalysis.conflicts)
      const fullTxt = `时间冲突：《${activePreviewCourse.name}》 与已选 ${summary} 重叠${locSuffix}${crossHint}`
      return (
        <div className="scu-grab-preview-banner scu-grab-preview-banner--conflict" title={fullTxt}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <AlertTriangleIcon size={14} style={{ flexShrink: 0 }} />
            <span className="scu-grab-preview-banner-text">
              时间冲突：<strong>《{activePreviewCourse.name}》</strong> 与已选 {summary} 重叠{locSuffix}{crossHint}
            </span>
          </span>
          {pinClearBtn}
        </div>
      )
    }

    if (conflictAnalysis.hasSameSlotDiffWeek.length > 0) {
      const diffNames = Array.from(
        new Set(conflictAnalysis.hasSameSlotDiffWeek.map((x) => `《${x.existingCourse?.name || '已选课程'}》`))
      ).join('、')
      const fullTxt = `同节不同周：《${activePreviewCourse.name}》 与 ${diffNames} 周次不重叠${locSuffix}${crossHint}`
      return (
        <div className="scu-grab-preview-banner scu-grab-preview-banner--warn" title={fullTxt}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <InfoIcon size={14} style={{ flexShrink: 0 }} />
            <span className="scu-grab-preview-banner-text">
              同节不同周：<strong>《{activePreviewCourse.name}》</strong> 与 {diffNames} 周次不重叠{locSuffix}{crossHint}
            </span>
          </span>
          {pinClearBtn}
        </div>
      )
    }

    if (!conflictAnalysis.candidateSchedules.length) {
      const fullTxt = `《${activePreviewCourse.name}》 暂无固定周历排课时间${locSuffix}${crossHint}`
      return (
        <div className="scu-grab-preview-banner" title={fullTxt}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <CalendarIcon size={13} style={{ flexShrink: 0 }} />
            <span className="scu-grab-preview-banner-text">
              <strong>《{activePreviewCourse.name}》</strong> 暂无固定周历排课时间{locSuffix}{crossHint}
            </span>
          </span>
          {pinClearBtn}
        </div>
      )
    }

    const okSuffix = crossCampus ? crossHint : ' · 与当前课表无时间冲突'
    const fullTxt = `预览占用：《${activePreviewCourse.name}》${activePreviewCourse.schedule ? ` · ${activePreviewCourse.schedule}` : ''}${locSuffix}${okSuffix}`
    return (
      <div className={`scu-grab-preview-banner ${crossCampus ? 'scu-grab-preview-banner--warn' : 'scu-grab-preview-banner--ok'}`} title={fullTxt}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {crossCampus ? <AlertTriangleIcon size={14} style={{ flexShrink: 0 }} /> : <CheckCircleIcon size={14} style={{ flexShrink: 0 }} />}
          <span className="scu-grab-preview-banner-text">
            预览占用：<strong>《{activePreviewCourse.name}》</strong>
            {activePreviewCourse.schedule ? ` · ${activePreviewCourse.schedule}` : ''}
            {locSuffix}
            {okSuffix}
          </span>
        </span>
        {pinClearBtn}
      </div>
    )
  }

  const isSelectionSource = selectedData?.source === 'selection'
  const totalCredits = selectedData?.totalCredits ?? selectedCourses.reduce((s, c) => s + (Number(c.credit) || 0), 0).toFixed(1)

  return (
    <div className="scu-card scu-grab-panel scu-grab-schedule-card">
      {/* 顶栏（固定 46px 高） */}
      <div className="scu-grab-panel-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap' }}>
          <CalendarIcon size={14} style={{ color: 'var(--scu-accent)', flexShrink: 0 }} />
          <span className="scu-section-title" style={{ margin: 0, flexShrink: 0 }}>选课结果课表</span>
          <span className={`scu-badge ${isSelectionSource ? 'scu-badge--green' : 'scu-badge--blue'}`} style={{ flexShrink: 0 }}>
            {isSelectionSource ? '实时选课' : '学期课表'}
          </span>
          <span className="scu-badge scu-num" style={{ flexShrink: 0 }}>
            {selectedCourses.length} 门 · {totalCredits} 学分
          </span>
          {primaryCampus && (
            <span className="scu-badge scu-badge--blue" title="根据已选课程统计的主校区" style={{ flexShrink: 0 }}>
              主校区：{primaryCampus}
            </span>
          )}
        </div>

        <button
          type="button"
          className="scu-btn scu-btn--sm"
          style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
          onClick={onRefresh}
          disabled={loading}
          title="刷新当前选课结果"
        >
          <RefreshIcon size={12} className={loading ? 'scu-spin' : ''} /> 刷新
        </button>
      </div>

      {/* 工具副栏（固定 38px 高） */}
      <div className="scu-grab-panel-subbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {onChangeDataSource && (
            <select
              className="scu-select"
              style={{ width: 110, height: 26, padding: '2px 6px', fontSize: 11.5 }}
              value={dataSource}
              onChange={(e) => onChangeDataSource(e.target.value)}
              title="切换课表数据来源"
            >
              <option value="auto">智能优先实时</option>
              <option value="selection">仅实时选课</option>
              <option value="schedule">当前学期课表</option>
            </select>
          )}

          <select
            className="scu-select"
            style={{ width: 92, height: 26, padding: '2px 6px', fontSize: 11.5 }}
            value={selectedWeek}
            onChange={(e) => setSelectedWeek(e.target.value)}
            title="按教学周筛选课表及冲突比对"
          >
            <option value="ALL">全学期周</option>
            {Array.from({ length: 20 }, (_, i) => i + 1).map((w) => (
              <option key={w} value={String(w)}>第 {w} 周</option>
            ))}
          </select>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--scu-text-sub)', whiteSpace: 'nowrap' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, border: '1.5px dashed var(--scu-accent)', background: 'var(--scu-accent-soft)' }} />
              预览
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ width: 8, height: 8, borderRadius: 2, border: '1.5px solid var(--scu-red)', background: 'var(--scu-red-soft)' }} />
              冲突
            </span>
          </span>

          <div className="scu-seg" style={{ height: 26 }}>
            <button
              type="button"
              className={`scu-seg-btn ${viewMode === 'grid' ? 'is-active' : ''}`}
              style={{ padding: '2px 8px', fontSize: 11.5 }}
              onClick={() => setViewMode('grid')}
            >
              <GridIcon size={11} style={{ marginRight: 3 }} /> 周历
            </button>
            <button
              type="button"
              className={`scu-seg-btn ${viewMode === 'list' ? 'is-active' : ''}`}
              style={{ padding: '2px 8px', fontSize: 11.5 }}
              onClick={() => setViewMode('list')}
            >
              <ListIcon size={11} style={{ marginRight: 3 }} /> 清单
            </button>
          </div>
        </div>
      </div>

      {/* 内容区（严格填充剩余高度：10 + 44 + 10 + 520 + 10 = 594px） */}
      <div style={{ padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {renderPreviewBanner()}

        {viewMode === 'grid' ? (
          <div className="scu-grab-tt-wrap">
            <div className="scu-grab-tt-grid">
              {/* 表头 */}
              <div className="scu-grab-tt-head" style={{ gridColumn: 1, gridRow: 1 }}>节</div>
              {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                <div
                  key={`gh-${d}`}
                  className="scu-grab-tt-head"
                  style={{
                    gridColumn: d + 1,
                    gridRow: 1,
                    borderRight: d === 7 ? 'none' : undefined,
                  }}
                >
                  {DAY_NAMES[d]}
                </div>
              ))}

              {/* 1-12 节时间轴与底格 */}
              {Array.from({ length: 12 }, (_, idx) => idx + 1).map((sess) => {
                const row = sessionToGrabGridRow(sess)
                return (
                  <React.Fragment key={`gr-${sess}`}>
                    <div
                      className="scu-grab-tt-axis scu-num"
                      style={{
                        gridColumn: 1,
                        gridRow: row,
                        borderBottom: sess === 12 ? 'none' : undefined,
                      }}
                    >
                      {sess}
                    </div>
                    {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                      <div
                        key={`gc-${d}-${sess}`}
                        className="scu-grab-tt-cell"
                        style={{
                          gridColumn: d + 1,
                          gridRow: row,
                          borderRight: d === 7 ? 'none' : undefined,
                          borderBottom: sess === 12 ? 'none' : undefined,
                        }}
                      />
                    ))}
                  </React.Fragment>
                )
              })}

              {/* 午休与晚间分隔带 */}
              <div className="scu-grab-tt-break" style={{ gridColumn: '1 / -1', gridRow: 6 }}>
                午休
              </div>
              <div className="scu-grab-tt-break" style={{ gridColumn: '1 / -1', gridRow: 12 }}>
                晚间
              </div>

              {/* 已选课程块层 */}
              {[1, 2, 3, 4, 5, 6, 7].map((d) =>
                (placedSelectedByDay[d] || []).map((entry) => {
                  const { course, courseKey, schedule, start, end, colIndex, colCount } = entry
                  const pal = getCoursePalette(course.name)
                  const startRow = sessionToGrabGridRow(start)
                  const endRow = sessionToGrabGridRow(end) + 1
                  const isConflictCourse = conflictAnalysis.conflictingCourseKeys.has(courseKey)
                  const isTentative = course.status && course.status !== '001'
                  const gapPx = colCount > 1 ? 3 : 4
                  const width = colCount > 1 ? `calc(${100 / colCount}% - ${gapPx}px)` : 'calc(100% - 4px)'
                  const marginLeft = colCount > 1 ? `calc(${(colIndex * 100) / colCount}% + 1.5px)` : '2px'
                  const blockCampus = normalizeCampusName(schedule.campus || getCourseCampus(course))
                  const isCross = isCourseCrossCampus(blockCampus, primaryCampus)
                  const compactLoc = formatBuildingRoom(schedule.building, schedule.classroom, true)
                  const fullBr = formatBuildingRoom(schedule.building, schedule.classroom, false)
                  const fullLoc = [blockCampus, fullBr].filter(Boolean).join(' · ')

                  return (
                    <div
                      key={entry.uid}
                      className={`scu-grab-tt-course ${isTentative ? 'is-tentative' : ''} ${isConflictCourse ? 'is-conflict' : ''}`}
                      title={`${course.name} (${course.displayId || ''})\n${course.teacher || ''} · ${fullLoc || '地点待定'}\n${schedule.weekDescription || ''}${isTentative ? `\n状态：${course.statusName}` : ''}`}
                      style={{
                        gridColumn: d + 1,
                        gridRow: `${startRow} / ${endRow}`,
                        zIndex: isConflictCourse ? 4 : 2,
                        width,
                        marginLeft,
                        marginTop: 2,
                        marginBottom: 2,
                        justifySelf: 'start',
                        alignSelf: 'stretch',
                        boxSizing: 'border-box',
                        background: pal.bg,
                        border: `1px solid ${pal.border}`,
                        borderLeft: `2.5px solid ${pal.accent}`,
                      }}
                    >
                      <div
                        style={{
                          fontWeight: 600,
                          display: '-webkit-box',
                          WebkitLineClamp: entry.span >= 2 ? 2 : 1,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                          wordBreak: 'break-all',
                        }}
                      >
                        {course.name}
                      </div>
                      {(entry.span >= 2 || isTentative || isConflictCourse) && (
                        <div
                          className="scu-num"
                          style={{
                            fontSize: 9.5,
                            opacity: 0.88,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {isConflictCourse
                            ? '⚠ 冲突'
                            : isTentative
                              ? `[${course.statusName || '预选'}] ${compactLoc}`.trim()
                              : `${isCross && blockCampus ? `[${blockCampus}] ` : ''}${compactLoc || `${start}-${end}节`}`}
                        </div>
                      )}
                    </div>
                  )
                })
              )}

              {/* 悬停预览叠加层（非冲突蓝色虚线 + 冲突部分醒目标红） */}
              {previewOverlaySegments.map((seg) => {
                const startRow = sessionToGrabGridRow(seg.start)
                const endRow = sessionToGrabGridRow(seg.end) + 1
                const span = seg.end - seg.start + 1
                return (
                  <div
                    key={seg.uid}
                    className={seg.isConflict ? 'scu-grab-conflict-block' : 'scu-grab-preview-block'}
                    style={{
                      gridColumn: seg.day + 1,
                      gridRow: `${startRow} / ${endRow}`,
                      zIndex: seg.isConflict ? 6 : 5,
                      width: 'calc(100% - 4px)',
                      marginLeft: 2,
                      marginTop: 2,
                      marginBottom: 2,
                      justifySelf: 'start',
                      alignSelf: 'stretch',
                      boxSizing: 'border-box',
                    }}
                  >
                    <div
                      style={{
                        fontWeight: 700,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 3,
                      }}
                    >
                      <span
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {activePreviewCourse?.name || '预览课程'}
                      </span>
                      <span
                        style={{
                          fontSize: 9,
                          padding: '0 4px',
                          borderRadius: 3,
                          flexShrink: 0,
                          background: seg.isConflict ? 'var(--scu-red)' : 'var(--scu-accent)',
                          color: '#ffffff',
                        }}
                      >
                        {seg.isConflict ? '冲突' : '预览'}
                      </span>
                    </div>
                    {span >= 2 && (
                      <div className="scu-num" style={{ fontSize: 9.5, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {(() => {
                          const compactLoc = formatBuildingRoom(seg.building, seg.classroom, true)
                          const isCross = isCourseCrossCampus(seg.campus, primaryCampus)
                          const secTxt = seg.start === seg.end ? `第${seg.start}节` : `第${seg.start}-${seg.end}节`
                          const locPart = compactLoc ? `${isCross && seg.campus ? `[${seg.campus}] ` : ''}${compactLoc}` : (isCross && seg.campus ? seg.campus : '')
                          return locPart ? `${secTxt} · ${locPart}` : secTxt
                        })()}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        ) : (
          <div className="scu-grab-list-wrap">
            {selectedCourses.length === 0 ? (
              <div
                style={{
                  height: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  textAlign: 'center',
                  padding: '24px 16px',
                  fontSize: 12,
                  color: 'var(--scu-text-sub)',
                  boxSizing: 'border-box',
                }}
              >
                当前暂无已选课程记录，可点击右上角“刷新”或切换为“当前学期课表”对比
              </div>
            ) : (
              <div className="scu-list">
                {selectedCourses.map((c, idx) => {
                  const cKey = getCourseIdentityKey(c)
                  const isConflict = conflictAnalysis.conflictingCourseKeys.has(cKey)
                  const isSelected = c.status === '001'
                  const cCampus = getCourseCampus(c)
                  const campusMeta = getCampusBadgeMeta(cCampus, primaryCampus)
                  const fullLoc = getCourseFullLocation(c)
                  return (
                    <div
                      key={c.kcId || `${cKey}_${idx}`}
                      className="scu-list-row"
                      style={{
                        padding: '10px 12px',
                        borderLeft: isConflict ? '3px solid var(--scu-red)' : '3px solid transparent',
                        background: isConflict ? 'var(--scu-red-soft)' : undefined,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12.5 }}>{c.name}</strong>
                          {c.displayId && (
                            <span className="scu-num" style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>
                              {c.displayId}
                            </span>
                          )}
                          {campusMeta && (
                            <span className={`scu-badge ${campusMeta.badgeClass}`}>
                              {campusMeta.label}
                            </span>
                          )}
                          <span className={`scu-badge ${isSelected ? 'scu-badge--green' : 'scu-badge--amber'}`}>
                            {c.statusName || (isSelected ? '已选中' : '处理中')}
                          </span>
                          {isConflict && <span className="scu-badge scu-badge--red">与当前预览冲突</span>}
                        </div>
                        <span className="scu-num" style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>
                          {c.credit} 学分
                        </span>
                      </div>
                      <div className="scu-num" style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', marginTop: 4 }}>
                        {c.teacher || '未知教师'} · {c.scheduleText || '暂无固定排课时间'}
                        {fullLoc ? ` · ${fullLoc}` : ''}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
