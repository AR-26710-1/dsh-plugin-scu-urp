import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { apiFetch, downloadWithAuth, SCU_CACHE, SCU_TODO_STORE, SCU_CUSTOM_SCHEDULE_STORE } from '../api.js'
import {
  getCourseUniqueKey,
  parseWeekDescription,
  calculateCurrentAcademicWeek,
  getCoursePalette,
  getOfficialScuTimetable,
  DAY_NAMES,
} from '../utils.js'
import {
  RefreshIcon,
  CalendarIcon,
  GridIcon,
  ListIcon,
  PlusIcon,
  DownloadIcon,
  CheckSquareIcon,
  SquareIcon,
  TrashIcon,
  EditIcon,
  MapPinIcon,
  ClockIcon,
  UserIcon,
} from '../icons.jsx'
import { Modal, SkeletonCards, ErrorBanner, EmptyState, useToast } from '../components/UiPrimitives.jsx'

const isArrangedSchedule = (s) =>
  s &&
  typeof s.day === 'number' &&
  s.day >= 1 &&
  s.day <= 7 &&
  typeof s.startSession === 'number' &&
  s.startSession >= 1 &&
  s.startSession <= 12

function timeToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return 0
  const [h, m] = hhmm.split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}

function getCurrentMinutes() {
  const now = new Date()
  return now.getHours() * 60 + now.getMinutes()
}

/**
 * 将节次 (1..12) 映射为含午休/晚间分隔带的 CSS Grid 行号 (1-based，Row 1 为表头)
 * Row 2..5: 第 1..4 节 (上午)
 * Row 6: 午休分隔带
 * Row 7..11: 第 5..9 节 (下午)
 * Row 12: 晚间分隔带
 * Row 13..15: 第 10..12 节 (晚上)
 */
function sessionToGridRow(session) {
  const s = Math.max(1, Math.min(12, Number(session) || 1))
  if (s <= 4) return s + 1
  if (s <= 9) return s + 2
  return s + 3
}

/**
 * 为某一天的课程计算冲突分栏布局（Interval Partitioning）
 * 彻底避免跨节重叠课程被隐藏，同时间段冲突课程自动并排平分列宽
 */
function layoutDayCourses(dayItems) {
  if (!dayItems.length) return []

  const normalized = dayItems
    .map((item, rawIndex) => {
      const start = Math.max(1, Math.min(12, Number(item.schedule.startSession) || 1))
      const span = Math.max(1, Math.min(13 - start, Number(item.schedule.continuingSessions) || 1))
      const end = start + span - 1
      return { item, start, end, span, rawIndex }
    })
    .sort((a, b) => a.start - b.start || b.span - a.span || a.rawIndex - b.rawIndex)

  // 1. 聚类互相有时间交集的连通组
  const clusters = []
  let currentCluster = []
  let clusterMaxEnd = -1

  normalized.forEach((entry) => {
    if (currentCluster.length === 0 || entry.start <= clusterMaxEnd) {
      currentCluster.push(entry)
      clusterMaxEnd = Math.max(clusterMaxEnd, entry.end)
    } else {
      clusters.push(currentCluster)
      currentCluster = [entry]
      clusterMaxEnd = entry.end
    }
  })
  if (currentCluster.length > 0) clusters.push(currentCluster)

  // 2. 在每个冲突组内贪心分配列槽位
  const placed = []
  clusters.forEach((cluster) => {
    const colEnds = []
    const clusterPlaced = []
    cluster.forEach((entry) => {
      let colIndex = colEnds.findIndex((lastEnd) => lastEnd < entry.start)
      if (colIndex === -1) {
        colIndex = colEnds.length
        colEnds.push(entry.end)
      } else {
        colEnds[colIndex] = entry.end
      }
      clusterPlaced.push({ ...entry, colIndex })
    })
    const colCount = Math.max(1, colEnds.length)
    clusterPlaced.forEach((p) => {
      placed.push({ ...p, colCount })
    })
  })

  return placed
}

function getUnarrangedClassroom(course) {
  return course?.classroom || course?.schedules?.[0]?.classroom || '待安排'
}

export function ScheduleView({ isActive = true, onRequireLogin }) {
  const { toast } = useToast()

  const cachedSchedule = useMemo(() => SCU_CACHE.get('schedule'), [])
  const initialFirstMonday = cachedSchedule?.data?.firstMondayDate || '2026-08-31'

  const [loading, setLoading] = useState(!cachedSchedule?.data?.courses)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [rawCourses, setRawCourses] = useState(() => cachedSchedule?.data?.courses || [])
  const [customStore, setCustomStore] = useState(() => SCU_CUSTOM_SCHEDULE_STORE.load())
  const [meta, setMeta] = useState(() => ({
    semesterName: cachedSchedule?.data?.semesterName || '当前学期',
    firstMondayDate: initialFirstMonday,
    schoolCalendarText: cachedSchedule?.data?.schoolCalendarText || '',
  }))

  const [viewMode, setViewMode] = useState('grid')
  const [selectedWeek, setSelectedWeek] = useState(() =>
    String(calculateCurrentAcademicWeek(initialFirstMonday))
  )
  const userSelectedWeekRef = useRef(false)
  const [cacheNotice, setCacheNotice] = useState(() =>
    cachedSchedule?.data?.courses ? `缓存快照 · ${cachedSchedule.updatedAt}` : ''
  )
  const [nowMins, setNowMins] = useState(getCurrentMinutes)

  // 弹窗与待办状态
  const [activeItem, setActiveItem] = useState(null)
  const [todos, setTodos] = useState([])
  const [showTodoModal, setShowTodoModal] = useState(false)
  const [modalTodoText, setModalTodoText] = useState('')
  const [drawerCourse, setDrawerCourse] = useState('')
  const [drawerText, setDrawerText] = useState('')
  const [drawerFilter, setDrawerFilter] = useState('ALL')

  const [showExportModal, setShowExportModal] = useState(false)
  const [exportDate, setExportDate] = useState(initialFirstMonday)
  const [exportAlarm, setExportAlarm] = useState(15)
  const [exporting, setExporting] = useState(false)

  const [editModal, setEditModal] = useState(null)
  const [showAddModal, setShowAddModal] = useState(false)
  const [addForm, setAddForm] = useState({
    name: '',
    teacher: '',
    credit: '0',
    property: '自定义日程',
    hasSchedule: true,
    day: 1,
    startSession: 1,
    continuingSessions: 2,
    campus: '江安',
    classroom: '',
    weekDescription: '1-16周',
    note: '',
  })

  const todayDay = new Date().getDay() || 7

  // 每分钟刷新一次当前时刻，保持“正在上课 / 下一节”高光准确
  useEffect(() => {
    const timer = setInterval(() => setNowMins(getCurrentMinutes()), 60000)
    return () => clearInterval(timer)
  }, [])

  const fetchSchedule = useCallback(
    async (silent = false, force = false) => {
      if (force) setRefreshing(true)
      else if (!silent) setLoading(true)
      setError('')
      try {
        const resp = await apiFetch(`/api/schedule${force ? '?refresh=true' : ''}`)
        if (resp.status === 401) return onRequireLogin()
        const d = await resp.json()
        if (!resp.ok) throw new Error(d.detail || '获取课表失败')

        const nextFirstMonday = d.firstMondayDate || '2026-08-31'
        setRawCourses(d.courses || [])
        setMeta({
          semesterName: d.semesterName || '当前学期',
          firstMondayDate: nextFirstMonday,
          schoolCalendarText: d.schoolCalendarText || '',
        })
        if (d.firstMondayDate) setExportDate(d.firstMondayDate)

        // 初次拿到权威开学日期后，自动定位到当前教学周（若用户尚未手动切周）
        if (!userSelectedWeekRef.current) {
          const computedWeek = d.firstMondayDate
            ? calculateCurrentAcademicWeek(d.firstMondayDate)
            : Number(d.currentWeek) || 1
          setSelectedWeek(String(computedWeek))
        }

        SCU_CACHE.set('schedule', d)
        setCacheNotice('')
        if (force) toast.success('课表已同步最新数据')
      } catch (e) {
        const cached = SCU_CACHE.get('schedule')
        if (cached?.data?.courses) {
          setRawCourses(cached.data.courses)
          setCacheNotice(`离线快照 · ${cached.updatedAt}`)
          if (force) toast.warning('网络同步失败，已保留本地缓存快照')
        } else {
          setError(e.message || '获取课表异常')
        }
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [onRequireLogin, toast]
  )

  useEffect(() => {
    if (cachedSchedule?.data?.courses) {
      fetchSchedule(true, false)
    } else {
      fetchSchedule(false, false)
    }
    SCU_TODO_STORE.load().then(setTodos)
    setCustomStore(SCU_CUSTOM_SCHEDULE_STORE.load())
  }, [fetchSchedule, cachedSchedule])

  // 当切回课表、窗口重获焦点或 Agent 工具更新待办后，静默拉取最新待办实现零刷新联动
  useEffect(() => {
    const syncTodos = () => {
      SCU_TODO_STORE.load().then(setTodos).catch(() => {})
    }
    if (isActive) {
      syncTodos()
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') syncTodos()
    }
    window.addEventListener('focus', syncTodos)
    window.addEventListener('scu-todos-updated', syncTodos)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('focus', syncTodos)
      window.removeEventListener('scu-todos-updated', syncTodos)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [isActive])

  const handleSelectWeek = (val) => {
    userSelectedWeekRef.current = true
    setSelectedWeek(val)
  }

  const mergedCourses = useMemo(() => {
    const base = rawCourses.map((c) => {
      const key = getCourseUniqueKey(c)
      const ov = customStore.overrides?.[key]
      return ov ? { ...c, ...ov, _isOverridden: true } : c
    })
    const custom = (customStore.customCourses || []).map((c) => ({ ...c, isCustom: true }))
    return [...base, ...custom]
  }, [rawCourses, customStore])

  const { scheduledItems, unarrangedCourses, totalCredits } = useMemo(() => {
    const items = []
    const unarranged = []
    let credits = 0
    mergedCourses.forEach((c) => {
      credits += parseFloat(c.credit) || 0
      const valid = (c.schedules || []).filter(isArrangedSchedule)
      if (valid.length > 0) {
        valid.forEach((s, sIdx) => items.push({ course: c, schedule: s, _uid: `${getCourseUniqueKey(c)}_${s.day}_${s.startSession}_${sIdx}` }))
      } else {
        unarranged.push(c)
      }
    })
    return { scheduledItems: items, unarrangedCourses: unarranged, totalCredits: credits.toFixed(1) }
  }, [mergedCourses])

  const currentWeek = useMemo(() => calculateCurrentAcademicWeek(meta.firstMondayDate), [meta.firstMondayDate])

  const filteredItems = useMemo(() => {
    if (selectedWeek === 'ALL') return scheduledItems
    const wNum = Number(selectedWeek)
    return scheduledItems.filter(({ schedule }) => {
      if (Array.isArray(schedule.weeks) && schedule.weeks.length > 0) return schedule.weeks.includes(wNum)
      return parseWeekDescription(schedule.weekDescription).includes(wNum)
    })
  }, [scheduledItems, selectedWeek])

  const primaryCampus = scheduledItems[0]?.schedule?.campus || '江安'
  const timetable = useMemo(() => getOfficialScuTimetable(primaryCampus), [primaryCampus])

  // 计算今日（基于当前周）课程与“正在上课 / 今日下一节”状态
  const isViewingCurrentWeek = selectedWeek === String(currentWeek) || selectedWeek === 'ALL'

  const getSlotTimeRange = useCallback(
    (startSession, continuingSessions = 1) => {
      const s = Math.max(1, Math.min(12, Number(startSession) || 1))
      const e = Math.max(s, Math.min(12, s + (Number(continuingSessions) || 1) - 1))
      const startObj = timetable[s - 1]
      const endObj = timetable[e - 1]
      return {
        start: startObj?.start || '',
        end: endObj?.end || '',
        startMins: timeToMinutes(startObj?.start),
        endMins: timeToMinutes(endObj?.end),
      }
    },
    [timetable]
  )

  const todayCourses = useMemo(
    () =>
      filteredItems
        .filter((it) => it.schedule.day === todayDay)
        .sort((a, b) => a.schedule.startSession - b.schedule.startSession),
    [filteredItems, todayDay]
  )

  // 计算每门今日课程的实时状态：ongoing | next | done | upcoming
  const liveStatusMap = useMemo(() => {
    const map = new Map()
    if (!isViewingCurrentWeek) return map

    let hasOngoing = false
    const upcomingCandidates = []

    todayCourses.forEach((it) => {
      const { startMins, endMins } = getSlotTimeRange(it.schedule.startSession, it.schedule.continuingSessions)
      if (nowMins >= startMins && nowMins <= endMins) {
        map.set(it._uid, 'ongoing')
        hasOngoing = true
      } else if (nowMins > endMins) {
        map.set(it._uid, 'done')
      } else {
        upcomingCandidates.push({ uid: it._uid, startMins })
        map.set(it._uid, 'upcoming')
      }
    })

    if (!hasOngoing && upcomingCandidates.length > 0) {
      const earliestStart = Math.min(...upcomingCandidates.map((c) => c.startMins))
      upcomingCandidates.forEach((c) => {
        if (c.startMins === earliestStart) map.set(c.uid, 'next')
      })
    }

    return map
  }, [todayCourses, isViewingCurrentWeek, nowMins, getSlotTimeRange])

  // 当前所处节次（用于时间轴微提示）
  const currentRealtimeSession = useMemo(() => {
    for (const slot of timetable) {
      if (nowMins >= timeToMinutes(slot.start) && nowMins <= timeToMinutes(slot.end)) {
        return slot.session
      }
    }
    return 0
  }, [timetable, nowMins])

  // 按天计算网格放置数据（支持跨节重叠并排，永不吞课）
  const placedByDay = useMemo(() => {
    const res = {}
    for (let d = 1; d <= 7; d++) {
      res[d] = layoutDayCourses(filteredItems.filter((it) => it.schedule.day === d))
    }
    return res
  }, [filteredItems])

  // 按星期分组（供“今日与列表”视图使用）
  const groupedByDay = useMemo(() => {
    const groups = []
    for (let d = 1; d <= 7; d++) {
      const items = filteredItems
        .filter((it) => it.schedule.day === d)
        .sort((a, b) => a.schedule.startSession - b.schedule.startSession)
      if (items.length > 0) groups.push({ day: d, items })
    }
    return groups
  }, [filteredItems])

  const handleAddTodo = async (courseName, title) => {
    if (!title?.trim() || !courseName) return
    const next = [
      {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        courseName: courseName.trim(),
        title: title.trim(),
        completed: false,
        createdAt: new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }),
      },
      ...todos,
    ]
    setTodos(next)
    await SCU_TODO_STORE.save(next)
    toast.success('已添加随堂待办')
  }

  const handleToggleTodo = async (id) => {
    const next = todos.map((t) => (t.id === id ? { ...t, completed: !t.completed } : t))
    setTodos(next)
    await SCU_TODO_STORE.save(next)
  }

  const handleDeleteTodo = async (id) => {
    const next = todos.filter((t) => t.id !== id)
    setTodos(next)
    await SCU_TODO_STORE.save(next)
    toast.info('已移除该条待办')
  }

  const openEditModal = (course) => {
    const validS = (course.schedules || []).find(isArrangedSchedule)
    setEditModal({
      course,
      hasSchedule: Boolean(validS),
      day: validS?.day || 1,
      startSession: validS?.startSession || 1,
      continuingSessions: Math.min(4, Math.max(1, validS?.continuingSessions || 2)),
      campus: validS?.campus || '江安',
      classroom: validS?.classroom || course.classroom || '',
      weekDescription: validS?.weekDescription || '1-16周',
      note: course.userNote || course.note || '',
    })
  }

  const saveEdit = () => {
    if (!editModal) return
    const { course, hasSchedule, day, startSession, continuingSessions, campus, classroom, weekDescription, note } = editModal
    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
    const safeStart = Math.max(1, Math.min(12, Number(startSession) || 1))
    const safeSpan = Math.max(1, Math.min(13 - safeStart, Number(continuingSessions) || 1))
    const newSchedules = hasSchedule
      ? [
          {
            day: Number(day),
            startSession: safeStart,
            continuingSessions: safeSpan,
            campus: campus || '江安',
            building: '',
            classroom: classroom.trim() || '自定地点',
            weekDescription: weekDescription.trim() || '1-16周',
            weeks: parseWeekDescription(weekDescription),
          },
        ]
      : []

    if (course.isCustom) {
      store.customCourses = store.customCourses.map((cc) =>
        cc.id === course.id ? { ...cc, classroom: classroom.trim(), campus, userNote: note.trim(), schedules: newSchedules } : cc
      )
    } else {
      store.overrides[getCourseUniqueKey(course)] = {
        classroom: classroom.trim(),
        campus,
        userNote: note.trim(),
        schedules: newSchedules,
      }
    }
    SCU_CUSTOM_SCHEDULE_STORE.save(store)
    setCustomStore(store)
    setEditModal(null)
    setActiveItem(null)
    toast.success(`已保存《${course.name}》的排课调整`)
  }

  const resetEdit = (course) => {
    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
    delete store.overrides[getCourseUniqueKey(course)]
    SCU_CUSTOM_SCHEDULE_STORE.save(store)
    setCustomStore(store)
    setEditModal(null)
    setActiveItem(null)
    toast.success(`已还原《${course.name}》的教务官方排课`)
  }

  const createCustomCourse = () => {
    if (!addForm.name.trim()) {
      toast.warning('请填写课程或日程名称')
      return
    }
    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
    const safeStart = Math.max(1, Math.min(12, Number(addForm.startSession) || 1))
    const safeSpan = Math.max(1, Math.min(13 - safeStart, Number(addForm.continuingSessions) || 1))
    const newCourse = {
      id: `custom_${Date.now()}`,
      name: addForm.name.trim(),
      teacher: addForm.teacher.trim() || '自主安排',
      credit: parseFloat(addForm.credit) || 0,
      property: addForm.property || '自定义日程',
      courseNumber: 'CUSTOM',
      unitNumber: '01',
      isCustom: true,
      userNote: addForm.note.trim(),
      classroom: addForm.classroom.trim() || '自定地点',
      schedules: addForm.hasSchedule
        ? [
            {
              day: Number(addForm.day),
              startSession: safeStart,
              continuingSessions: safeSpan,
              campus: addForm.campus || '江安',
              building: '',
              classroom: addForm.classroom.trim() || '自定地点',
              weekDescription: addForm.weekDescription.trim() || '1-16周',
              weeks: parseWeekDescription(addForm.weekDescription),
            },
          ]
        : [],
    }
    store.customCourses = [newCourse, ...(store.customCourses || [])]
    SCU_CUSTOM_SCHEDULE_STORE.save(store)
    setCustomStore(store)
    setShowAddModal(false)
    setAddForm({ ...addForm, name: '', teacher: '', classroom: '', note: '' })
    toast.success(`已新增自定义日程《${newCourse.name}》`)
  }

  const deleteCustomCourse = (course) => {
    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
    store.customCourses = (store.customCourses || []).filter((cc) => cc.id !== course.id)
    SCU_CUSTOM_SCHEDULE_STORE.save(store)
    setCustomStore(store)
    setActiveItem(null)
    toast.success(`已删除自定义日程《${course.name}》`)
  }

  const handleExportIcs = async () => {
    setExporting(true)
    try {
      await downloadWithAuth('/api/schedule/export-ics', `scu_schedule_${exportDate}.ics`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          startDate: exportDate,
          alarmMinutes: exportAlarm,
          download: true,
          overrides: customStore.overrides || {},
          customCourses: customStore.customCourses || [],
        }),
      })
      setShowExportModal(false)
      toast.success('日历文件 (.ics) 已开始下载，含本地自定义排课')
    } catch (e) {
      toast.error(e.message || '导出日历失败')
      setError(e.message || '导出日历失败')
    } finally {
      setExporting(false)
    }
  }

  const uncompletedTodos = todos.filter((t) => !t.completed).length
  const customOverrideCount = Object.keys(customStore.overrides || {}).length
  const customCourseCount = (customStore.customCourses || []).length

  const noonBreakText = `午间休整 · ${timetable[3]?.end || '11:55'} - ${timetable[4]?.start || '13:50'}`
  const eveningBreakText = `晚间课前 · ${timetable[8]?.end || '18:25'} - ${timetable[9]?.start || '19:20'}`

  if (loading && rawCourses.length === 0) return <SkeletonCards count={4} height={100} />

  return (
    <div className="scu-fade-in">
      {/* 精简双分组顶部工具栏 */}
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ gap: 8 }}>
          <span style={{ fontSize: 14, fontWeight: 650, letterSpacing: '-0.01em' }}>{meta.semesterName}</span>
          <span className="scu-badge scu-badge--blue scu-num">
            第 {currentWeek} 周 · {DAY_NAMES[todayDay]}
          </span>
          <span className="scu-num" style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>
            {mergedCourses.length} 门 · {totalCredits} 学分
          </span>
          {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
        </div>

        <div className="scu-toolbar-group" style={{ gap: 8, flexWrap: 'wrap' }}>
          {/* 高频操作：周次 + 视图 + 刷新 */}
          <div className="scu-toolbar-group" style={{ gap: 6 }}>
            <select
              className="scu-select"
              style={{ width: 124, padding: '5px 8px', fontSize: 12 }}
              value={selectedWeek}
              onChange={(e) => handleSelectWeek(e.target.value)}
              aria-label="选择教学周次"
            >
              <option value="ALL">全学期周次</option>
              {Array.from({ length: 20 }, (_, i) => i + 1).map((w) => (
                <option key={w} value={String(w)}>
                  第 {w} 周{w === currentWeek ? ' (本周)' : ''}
                </option>
              ))}
            </select>

            {selectedWeek !== String(currentWeek) ? (
              <button
                type="button"
                className="scu-btn scu-btn--sm"
                onClick={() => handleSelectWeek(String(currentWeek))}
                title="快速定位到当前教学周"
              >
                本周
              </button>
            ) : (
              <button
                type="button"
                className="scu-btn scu-btn--ghost scu-btn--sm"
                onClick={() => handleSelectWeek('ALL')}
                title="查看全学期所有周次课程"
              >
                全学期
              </button>
            )}

            <div className="scu-seg">
              <button
                type="button"
                className={`scu-seg-btn ${viewMode === 'grid' ? 'is-active' : ''}`}
                onClick={() => setViewMode('grid')}
              >
                <GridIcon size={12} style={{ marginRight: 4 }} /> 周历
              </button>
              <button
                type="button"
                className={`scu-seg-btn ${viewMode === 'list' ? 'is-active' : ''}`}
                onClick={() => setViewMode('list')}
              >
                <ListIcon size={12} style={{ marginRight: 4 }} /> 今日与列表
              </button>
            </div>

            <button
              type="button"
              className="scu-btn scu-btn--sm"
              onClick={() => fetchSchedule(false, true)}
              disabled={refreshing}
              title="强制同步教务处最新课表"
            >
              <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新
            </button>
          </div>

          <span
            aria-hidden="true"
            style={{ width: 1, height: 18, background: 'var(--dsw-alias-border-l2, var(--scu-border))' }}
          />

          {/* 辅助操作：待办 + 新增 + 导出 */}
          <div className="scu-toolbar-group" style={{ gap: 6 }}>
            <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={() => setShowTodoModal(true)}>
              <CheckSquareIcon size={13} />
              <span>待办</span>
              {uncompletedTodos > 0 && (
                <span className="scu-badge scu-badge--blue scu-num" style={{ padding: '0 6px', fontSize: 11 }}>
                  {uncompletedTodos}
                </span>
              )}
            </button>
            <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={() => setShowAddModal(true)}>
              <PlusIcon size={13} /> 新增
            </button>
            <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={() => setShowExportModal(true)}>
              <DownloadIcon size={13} /> 导出
            </button>
          </div>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchSchedule(false, true)} />

      {/* 周历视图下紧凑的今日快捷条 */}
      {todayCourses.length > 0 && viewMode === 'grid' && isViewingCurrentWeek && (
        <div
          className="scu-card--flat"
          style={{
            marginBottom: 14,
            padding: '9px 14px',
            borderRadius: 'var(--scu-radius-md)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <span className="scu-badge scu-badge--green scu-num">今日 {todayCourses.length} 节</span>
          {todayCourses.map((it) => {
            const st = liveStatusMap.get(it._uid)
            const endSess = it.schedule.startSession + (it.schedule.continuingSessions || 1) - 1
            return (
              <button
                key={it._uid}
                type="button"
                className={`scu-chip ${st === 'ongoing' || st === 'next' ? 'is-active' : ''}`}
                onClick={() => setActiveItem(it)}
                style={{ opacity: st === 'done' ? 0.6 : 1 }}
              >
                {st === 'ongoing' && (
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      cornerShape: 'round',
                      background: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                    }}
                  />
                )}
                <strong style={{ fontWeight: 600 }}>{it.course.name}</strong>
                <span className="scu-num" style={{ opacity: 0.78 }}>
                  {it.schedule.startSession}-{endSess}节 · {it.schedule.classroom || '地点待定'}
                </span>
                {st === 'ongoing' && <span style={{ fontSize: 11, fontWeight: 600 }}>进行中</span>}
                {st === 'next' && <span style={{ fontSize: 11, fontWeight: 600 }}>下一节</span>}
              </button>
            )
          })}
        </div>
      )}

      {mergedCourses.length === 0 ? (
        <EmptyState icon={<CalendarIcon size={28} />} title="暂无本学期课表数据" subtitle="请确认已登录当前学期教务系统" />
      ) : viewMode === 'grid' ? (
        <div className="scu-schedule-wrap">
          <div
            className="scu-schedule-grid"
            style={{
              gridTemplateRows: 'auto repeat(4, minmax(56px, 1fr)) auto repeat(5, minmax(56px, 1fr)) auto repeat(3, minmax(56px, 1fr))',
            }}
          >
            {/* 表头行 (Row 1) */}
            <div
              className="scu-schedule-cell"
              style={{
                gridColumn: 1,
                gridRow: 1,
                background: 'var(--scu-surface-sub)',
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--scu-text-sub)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                minHeight: 38,
              }}
            >
              节次
            </div>
            {[1, 2, 3, 4, 5, 6, 7].map((d) => {
              const isToday = d === todayDay
              return (
                <div
                  key={`head-${d}`}
                  className="scu-schedule-cell"
                  style={{
                    gridColumn: d + 1,
                    gridRow: 1,
                    background: isToday
                      ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--scu-accent)) 9%, var(--scu-surface-sub))'
                      : 'var(--scu-surface-sub)',
                    color: isToday ? 'var(--dsw-alias-state-business-primary, var(--scu-accent))' : 'var(--scu-text)',
                    fontWeight: isToday ? 650 : 600,
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 5,
                    padding: '8px 4px',
                    minHeight: 38,
                    borderRight: d === 7 ? 'none' : undefined,
                  }}
                >
                  <span>{DAY_NAMES[d]}</span>
                  {isToday && (
                    <span
                      style={{
                        fontSize: 11,
                        padding: '1px 6px',
                        borderRadius: 999,
                        cornerShape: 'round',
                        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--scu-accent)) 14%, transparent)',
                      }}
                    >
                      今
                    </span>
                  )}
                </div>
              )
            })}

            {/* 左侧时间轴 + 背景空单元格 (1~12 节) */}
            {timetable.map((slot) => {
              const row = sessionToGridRow(slot.session)
              const isCurSlot = slot.session === currentRealtimeSession
              return (
                <React.Fragment key={`row-${slot.session}`}>
                  <div
                    className="scu-schedule-cell"
                    style={{
                      gridColumn: 1,
                      gridRow: row,
                      background: isCurSlot
                        ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--scu-accent)) 8%, var(--scu-surface-sub))'
                        : 'var(--scu-surface-sub)',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 2,
                      padding: '4px 2px',
                      borderBottom: slot.session === 12 ? 'none' : undefined,
                    }}
                  >
                    <strong
                      className="scu-num"
                      style={{
                        fontSize: 12,
                        color: isCurSlot ? 'var(--dsw-alias-state-business-primary, var(--scu-accent))' : 'var(--scu-text)',
                      }}
                    >
                      {slot.session}
                    </strong>
                    <span className="scu-num" style={{ fontSize: 11, color: 'var(--scu-text-sub)', lineHeight: 1.1 }}>
                      {slot.start}
                    </span>
                  </div>

                  {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                    <div
                      key={`bg-${d}-${slot.session}`}
                      className="scu-schedule-cell"
                      style={{
                        gridColumn: d + 1,
                        gridRow: row,
                        background:
                          d === todayDay
                            ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--scu-accent)) 3%, transparent)'
                            : 'transparent',
                        borderRight: d === 7 ? 'none' : undefined,
                        borderBottom: slot.session === 12 ? 'none' : undefined,
                      }}
                    />
                  ))}
                </React.Fragment>
              )
            })}

            {/* 午休与晚间节奏分隔带 */}
            <div
              className="scu-schedule-break"
              style={{ gridColumn: '1 / -1', gridRow: 6 }}
            >
              <span className="scu-num">{noonBreakText}</span>
            </div>
            <div
              className="scu-schedule-break"
              style={{ gridColumn: '1 / -1', gridRow: 12 }}
            >
              <span className="scu-num">{eveningBreakText}</span>
            </div>

            {/* 课程块叠加层（按精确行区间与冲突分栏渲染，永不吞重叠课） */}
            {[1, 2, 3, 4, 5, 6, 7].map((d) =>
              (placedByDay[d] || []).map((entry) => {
                const { item, start, end, span, colIndex, colCount } = entry
                const pal = getCoursePalette(item.course.name)
                const startRow = sessionToGridRow(start)
                const endRow = sessionToGridRow(end) + 1
                const liveSt = liveStatusMap.get(item._uid)
                const isNow = liveSt === 'ongoing' || liveSt === 'next'
                const isCompact = colCount > 1 || span === 1

                const gapPx = colCount > 1 ? 4 : 6
                const blockWidth = colCount > 1 ? `calc(${100 / colCount}% - ${gapPx}px)` : 'calc(100% - 6px)'
                const blockMarginLeft = colCount > 1 ? `calc(${(colIndex * 100) / colCount}% + 2px)` : '3px'

                return (
                  <div
                    key={item._uid}
                    role="button"
                    tabIndex={0}
                    className={`scu-course-block ${isNow ? 'is-now' : ''}`}
                    style={{
                      gridColumn: d + 1,
                      gridRow: `${startRow} / ${endRow}`,
                      zIndex: isNow ? 3 : 2,
                      width: blockWidth,
                      marginLeft: blockMarginLeft,
                      marginTop: 3,
                      marginBottom: 3,
                      justifySelf: 'start',
                      alignSelf: 'stretch',
                      boxSizing: 'border-box',
                      padding: isCompact ? '5px 6px' : '7px 8px',
                      background: pal.bg,
                      border: `1px solid ${pal.border}`,
                      borderLeft: `3px solid ${pal.accent}`,
                      opacity: liveSt === 'done' ? 0.72 : 1,
                    }}
                    onClick={() => setActiveItem(item)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setActiveItem(item)
                      }
                    }}
                    title={`${item.course.name} · ${item.schedule.classroom || '地点待定'} · ${item.schedule.weekDescription || ''}`}
                  >
                    <div>
                      {isNow && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 3 }}>
                          <span
                            style={{
                              fontSize: 11,
                              fontWeight: 600,
                              lineHeight: 1.2,
                              color: pal.accent,
                            }}
                          >
                            {liveSt === 'ongoing' ? '● 进行中' : '● 下一节'}
                          </span>
                        </div>
                      )}
                      <div
                        style={{
                          fontWeight: 600,
                          fontSize: isCompact ? 11.5 : 12,
                          lineHeight: 1.32,
                          color: 'var(--scu-text)',
                          display: '-webkit-box',
                          WebkitLineClamp: span >= 3 ? 3 : 2,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                        }}
                      >
                        {item.course.name}
                      </div>
                    </div>

                    <div
                      style={{
                        fontSize: 11,
                        lineHeight: 1.3,
                        color: 'var(--scu-text-sub)',
                        marginTop: 4,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 1,
                      }}
                    >
                      <div
                        style={{
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontWeight: 500,
                        }}
                      >
                        {item.schedule.classroom || item.schedule.building || '地点待定'}
                      </div>
                      {(selectedWeek === 'ALL' || span >= 2) && item.schedule.weekDescription && (
                        <div
                          className="scu-num"
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            opacity: 0.82,
                          }}
                        >
                          {item.schedule.weekDescription}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>
      ) : (
        /* 今日与列表视图 */
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* 上方：今日课程时间轴卡片 */}
          <div className="scu-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ClockIcon size={15} style={{ color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))' }} />
                <span style={{ fontSize: 14, fontWeight: 650 }}>今日课程时间轴</span>
                <span className="scu-badge scu-badge--blue scu-num">
                  {DAY_NAMES[todayDay]} · {selectedWeek === 'ALL' ? '全学期' : `第 ${selectedWeek} 周`}
                </span>
              </div>
              <span className="scu-num" style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>
                共 {todayCourses.length} 门安排
              </span>
            </div>

            {todayCourses.length === 0 ? (
              <div
                className="scu-card--flat"
                style={{
                  padding: '20px 16px',
                  borderRadius: 'var(--scu-radius-md)',
                  textAlign: 'center',
                  fontSize: 13,
                  color: 'var(--scu-text-sub)',
                }}
              >
                今日暂无排课安排，适合安排自习或自由休整
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {todayCourses.map((it, idx) => {
                  const pal = getCoursePalette(it.course.name)
                  const range = getSlotTimeRange(it.schedule.startSession, it.schedule.continuingSessions)
                  const endSess = it.schedule.startSession + (it.schedule.continuingSessions || 1) - 1
                  const st = liveStatusMap.get(it._uid)
                  const isNow = st === 'ongoing' || st === 'next'

                  return (
                    <div
                      key={it._uid}
                      role="button"
                      tabIndex={0}
                      onClick={() => setActiveItem(it)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          setActiveItem(it)
                        }
                      }}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '94px 18px 1fr auto',
                        alignItems: 'center',
                        gap: 12,
                        padding: '10px 12px',
                        borderRadius: 'var(--scu-radius-md)',
                        cursor: 'pointer',
                        background: isNow
                          ? 'color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--scu-accent)) 7%, transparent)'
                          : 'transparent',
                        opacity: st === 'done' ? 0.62 : 1,
                        transition: 'background 0.15s ease',
                      }}
                    >
                      <div className="scu-num" style={{ fontSize: 12, textAlign: 'right' }}>
                        <div style={{ fontWeight: 600, color: 'var(--scu-text)' }}>{range.start}</div>
                        <div style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>{range.end}</div>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', alignSelf: 'stretch', justifyContent: 'center', position: 'relative' }}>
                        {idx > 0 && (
                          <span
                            style={{
                              position: 'absolute',
                              top: -10,
                              bottom: '50%',
                              width: 1.5,
                              background: 'var(--dsw-alias-border-l2, var(--scu-border))',
                            }}
                          />
                        )}
                        <span
                          style={{
                            width: isNow ? 10 : 8,
                            height: isNow ? 10 : 8,
                            borderRadius: '50%',
                            cornerShape: 'round',
                            background: pal.accent,
                            zIndex: 1,
                            boxShadow: isNow ? `0 0 0 4px ${pal.bg}` : 'none',
                          }}
                        />
                        {idx < todayCourses.length - 1 && (
                          <span
                            style={{
                              position: 'absolute',
                              top: '50%',
                              bottom: -10,
                              width: 1.5,
                              background: 'var(--dsw-alias-border-l2, var(--scu-border))',
                            }}
                          />
                        )}
                      </div>

                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13.5, fontWeight: 600 }}>{it.course.name}</strong>
                          <span className="scu-num" style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>
                            第 {it.schedule.startSession}-{endSess} 节
                          </span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginTop: 3, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                          <span>
                            <MapPinIcon size={12} style={{ marginRight: 4 }} />
                            {it.schedule.campus ? `${it.schedule.campus} ` : ''}
                            {it.schedule.classroom || it.schedule.building || '地点待定'}
                          </span>
                          <span>
                            <UserIcon size={12} style={{ marginRight: 4 }} />
                            {it.course.teacher || '任课教师'}
                          </span>
                        </div>
                      </div>

                      <div>
                        {st === 'ongoing' && <span className="scu-badge scu-badge--green">上课中</span>}
                        {st === 'next' && <span className="scu-badge scu-badge--blue">下一节</span>}
                        {st === 'done' && <span className="scu-badge">已结束</span>}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* 下方：按周一~周日清晰分组列表 */}
          {groupedByDay.length === 0 ? (
            <EmptyState
              icon={<CalendarIcon size={26} />}
              title={`第 ${selectedWeek} 周暂无排课`}
              subtitle="可切换至全学期或其他教学周查看完整课程"
              action={
                <button type="button" className="scu-btn" onClick={() => handleSelectWeek('ALL')}>
                  查看全学期课表
                </button>
              }
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {groupedByDay.map(({ day, items }) => {
                const isToday = day === todayDay
                return (
                  <div key={`day-group-${day}`}>
                    <div className="scu-section-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <span>{DAY_NAMES[day]}</span>
                        {isToday && <span className="scu-badge scu-badge--blue">今天</span>}
                      </span>
                      <span className="scu-num" style={{ fontSize: 12, fontWeight: 500, color: 'var(--scu-text-sub)' }}>
                        {items.length} 门课
                      </span>
                    </div>

                    <div className="scu-card" style={{ padding: '4px 6px' }}>
                      <div className="scu-list">
                        {items.map((it) => {
                          const pal = getCoursePalette(it.course.name)
                          const range = getSlotTimeRange(it.schedule.startSession, it.schedule.continuingSessions)
                          const endSess = it.schedule.startSession + (it.schedule.continuingSessions || 1) - 1
                          return (
                            <div
                              key={it._uid}
                              className="scu-list-row"
                              role="button"
                              tabIndex={0}
                              style={{ cursor: 'pointer', gap: 12 }}
                              onClick={() => setActiveItem(it)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  setActiveItem(it)
                                }
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: 1 }}>
                                <span
                                  style={{
                                    width: 3,
                                    height: 34,
                                    borderRadius: 999,
                                    cornerShape: 'round',
                                    background: pal.accent,
                                    flexShrink: 0,
                                  }}
                                />
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                    <strong style={{ fontSize: 13.5, fontWeight: 600 }}>{it.course.name}</strong>
                                    {it.course.isCustom && <span className="scu-badge scu-badge--green">自定义</span>}
                                    {it.course._isOverridden && <span className="scu-badge scu-badge--amber">已调整</span>}
                                  </div>
                                  <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginTop: 3, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                                    <span>
                                      <MapPinIcon size={12} style={{ marginRight: 4 }} />
                                      {it.schedule.campus ? `${it.schedule.campus} ` : ''}
                                      {it.schedule.classroom || it.schedule.building || '地点待定'}
                                    </span>
                                    <span>
                                      <UserIcon size={12} style={{ marginRight: 4 }} />
                                      {it.course.teacher || '未知教师'} · {it.schedule.weekDescription}
                                    </span>
                                  </div>
                                </div>
                              </div>

                              <div className="scu-num" style={{ textAlign: 'right', flexShrink: 0 }}>
                                <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                                  第 {it.schedule.startSession}-{endSess} 节
                                </div>
                                <div style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>
                                  {range.start}-{range.end}
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 待安排时间地点的课程（无框套框，修复 classroom 读取） */}
      {unarrangedCourses.length > 0 && (
        <div style={{ marginTop: 20 }}>
          <div className="scu-section-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span>待安排时间地点的课程 / 实践课</span>
            <span className="scu-num" style={{ fontSize: 12, fontWeight: 500, color: 'var(--scu-text-sub)' }}>
              {unarrangedCourses.length} 门
            </span>
          </div>
          <div className="scu-card" style={{ padding: '4px 6px' }}>
            <div className="scu-list">
              {unarrangedCourses.map((c, idx) => (
                <div
                  key={getCourseUniqueKey(c) + '_' + idx}
                  className="scu-list-row"
                  role="button"
                  tabIndex={0}
                  style={{ cursor: 'pointer' }}
                  onClick={() => setActiveItem({ course: c, schedule: c.schedules?.[0] || null })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setActiveItem({ course: c, schedule: c.schedules?.[0] || null })
                    }
                  }}
                >
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 600 }}>{c.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginTop: 2 }} className="scu-num">
                      {c.teacher || '任课教师'} · {c.credit} 学分 · {getUnarrangedClassroom(c)}
                    </div>
                  </div>
                  <span className="scu-badge">点击排课</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 课程详情与随堂待办弹窗 */}
      <Modal
        open={Boolean(activeItem)}
        onClose={() => setActiveItem(null)}
        title={activeItem?.course?.name || '课程详情'}
      >
        {activeItem && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <span className="scu-badge scu-badge--blue">{activeItem.course.property || '课程'}</span>
              <span className="scu-badge scu-num">{activeItem.course.credit} 学分</span>
              {activeItem.course._isOverridden && <span className="scu-badge scu-badge--amber">已手动调整</span>}
              {activeItem.course.isCustom && <span className="scu-badge scu-badge--green">自定义日程</span>}
            </div>

            <div
              className="scu-card--flat"
              style={{
                padding: '12px 14px',
                borderRadius: 'var(--scu-radius-md)',
                fontSize: 13,
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
              }}
            >
              <div>
                <UserIcon size={13} style={{ marginRight: 7, color: 'var(--scu-text-sub)' }} />
                教师：{activeItem.course.teacher || '未知'}
              </div>
              {activeItem.schedule && isArrangedSchedule(activeItem.schedule) ? (
                <>
                  <div className="scu-num">
                    <ClockIcon size={13} style={{ marginRight: 7, color: 'var(--scu-text-sub)' }} />
                    时间：{DAY_NAMES[activeItem.schedule.day]} 第 {activeItem.schedule.startSession}~
                    {activeItem.schedule.startSession + (activeItem.schedule.continuingSessions || 1) - 1} 节（
                    {activeItem.schedule.weekDescription}）
                  </div>
                  <div>
                    <MapPinIcon size={13} style={{ marginRight: 7, color: 'var(--scu-text-sub)' }} />
                    地点：{activeItem.schedule.campus} {activeItem.schedule.building} {activeItem.schedule.classroom || '待定'}
                  </div>
                </>
              ) : (
                <div>
                  <MapPinIcon size={13} style={{ marginRight: 7, color: 'var(--scu-text-sub)' }} />
                  地点：{getUnarrangedClassroom(activeItem.course)}
                </div>
              )}
              {activeItem.course.userNote && <div>备注：{activeItem.course.userNote}</div>}
            </div>

            {/* 本课程随堂待办 */}
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--scu-text-sub)', marginBottom: 8 }}>
                随堂备忘与作业待办
              </div>
              <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                <input
                  className="scu-input"
                  placeholder="记录本课程作业 / DDL..."
                  value={modalTodoText}
                  onChange={(e) => setModalTodoText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && modalTodoText.trim()) {
                      handleAddTodo(activeItem.course.name, modalTodoText)
                      setModalTodoText('')
                    }
                  }}
                />
                <button
                  type="button"
                  className="scu-btn scu-btn--accent"
                  onClick={() => {
                    handleAddTodo(activeItem.course.name, modalTodoText)
                    setModalTodoText('')
                  }}
                >
                  添加
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {todos
                  .filter((t) => t.courseName === activeItem.course.name)
                  .map((t) => (
                    <div
                      key={t.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '6px 8px',
                        borderRadius: 'var(--scu-radius-sm)',
                        background: 'var(--scu-surface-sub)',
                        fontSize: 12.5,
                      }}
                    >
                      <span
                        role="button"
                        tabIndex={0}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 7,
                          cursor: 'pointer',
                          textDecoration: t.completed ? 'line-through' : 'none',
                          opacity: t.completed ? 0.58 : 1,
                          flex: 1,
                        }}
                        onClick={() => handleToggleTodo(t.id)}
                        onKeyDown={(e) => e.key === 'Enter' && handleToggleTodo(t.id)}
                      >
                        {t.completed ? (
                          <CheckSquareIcon size={14} style={{ color: 'var(--scu-green)' }} />
                        ) : (
                          <SquareIcon size={14} style={{ color: 'var(--scu-text-sub)' }} />
                        )}
                        <span>{t.title}</span>
                      </span>
                      <button
                        type="button"
                        className="scu-btn scu-btn--ghost scu-btn--sm"
                        onClick={() => handleDeleteTodo(t.id)}
                        aria-label="删除待办"
                      >
                        <TrashIcon size={12} />
                      </button>
                    </div>
                  ))}
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              {activeItem.course.isCustom && (
                <button
                  type="button"
                  className="scu-btn scu-btn--danger"
                  onClick={() => deleteCustomCourse(activeItem.course)}
                >
                  <TrashIcon size={13} /> 删除自定义日程
                </button>
              )}
              <button type="button" className="scu-btn" onClick={() => openEditModal(activeItem.course)}>
                <EditIcon size={13} /> 修改时间地点
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* 待办总览弹窗（统一图标，无框套框） */}
      <Modal open={showTodoModal} onClose={() => setShowTodoModal(false)} title="课程随堂备忘与待办">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              className="scu-select"
              style={{ width: 148, flexShrink: 0 }}
              value={drawerCourse}
              onChange={(e) => setDrawerCourse(e.target.value)}
            >
              <option value="">选择课程...</option>
              {mergedCourses.map((c, idx) => (
                <option key={idx} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
            <input
              className="scu-input"
              placeholder="输入作业或提醒..."
              value={drawerText}
              onChange={(e) => setDrawerText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && drawerText.trim()) {
                  handleAddTodo(drawerCourse || mergedCourses[0]?.name || '日常备忘', drawerText)
                  setDrawerText('')
                }
              }}
            />
            <button
              type="button"
              className="scu-btn scu-btn--accent"
              onClick={() => {
                handleAddTodo(drawerCourse || mergedCourses[0]?.name || '日常备忘', drawerText)
                setDrawerText('')
              }}
            >
              添加
            </button>
          </div>

          <div className="scu-seg" style={{ alignSelf: 'flex-start' }}>
            {[
              { k: 'ALL', l: `全部 (${todos.length})` },
              { k: 'UNCOMPLETED', l: `未完成 (${uncompletedTodos})` },
              { k: 'COMPLETED', l: `已完成 (${todos.length - uncompletedTodos})` },
            ].map((f) => (
              <button
                key={f.k}
                type="button"
                className={`scu-seg-btn ${drawerFilter === f.k ? 'is-active' : ''}`}
                onClick={() => setDrawerFilter(f.k)}
              >
                {f.l}
              </button>
            ))}
          </div>

          {(() => {
            const visibleTodos = todos.filter((t) =>
              drawerFilter === 'ALL' ? true : drawerFilter === 'COMPLETED' ? t.completed : !t.completed
            )
            if (visibleTodos.length === 0) {
              return (
                <div
                  className="scu-card--flat"
                  style={{ padding: '24px 12px', textAlign: 'center', fontSize: 12.5, color: 'var(--scu-text-sub)', borderRadius: 'var(--scu-radius-md)' }}
                >
                  当前筛选下暂无待办事项
                </div>
              )
            }
            return (
              <div className="scu-list">
                {visibleTodos.map((t) => (
                  <div key={t.id} className="scu-list-row" style={{ gap: 10 }}>
                    <div
                      role="button"
                      tabIndex={0}
                      style={{ cursor: 'pointer', flex: 1, display: 'flex', alignItems: 'flex-start', gap: 9 }}
                      onClick={() => handleToggleTodo(t.id)}
                      onKeyDown={(e) => e.key === 'Enter' && handleToggleTodo(t.id)}
                    >
                      <span style={{ marginTop: 2, color: t.completed ? 'var(--scu-green)' : 'var(--scu-text-sub)' }}>
                        {t.completed ? <CheckSquareIcon size={15} /> : <SquareIcon size={15} />}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 500,
                            textDecoration: t.completed ? 'line-through' : 'none',
                            opacity: t.completed ? 0.58 : 1,
                          }}
                        >
                          {t.title}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', marginTop: 2 }} className="scu-num">
                          {t.courseName} · {t.createdAt}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="scu-btn scu-btn--ghost scu-btn--sm"
                      onClick={() => handleDeleteTodo(t.id)}
                      aria-label="删除待办"
                    >
                      <TrashIcon size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )
          })()}
        </div>
      </Modal>

      {/* 修改排课弹窗 */}
      <Modal open={Boolean(editModal)} onClose={() => setEditModal(null)} title={`调整排课 · ${editModal?.course?.name || ''}`}>
        {editModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={editModal.hasSchedule}
                onChange={(e) => setEditModal({ ...editModal, hasSchedule: e.target.checked })}
              />
              <span>在周历网格中显示具体上课时间</span>
            </label>

            {editModal.hasSchedule && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>星期</label>
                  <select
                    className="scu-select"
                    value={editModal.day}
                    onChange={(e) => setEditModal({ ...editModal, day: Number(e.target.value) })}
                  >
                    {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                      <option key={d} value={d}>
                        {DAY_NAMES[d]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>起始节次</label>
                  <input
                    type="number"
                    min="1"
                    max="12"
                    className="scu-input scu-num"
                    value={editModal.startSession}
                    onChange={(e) => setEditModal({ ...editModal, startSession: Number(e.target.value) })}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>连上节数</label>
                  <input
                    type="number"
                    min="1"
                    max="4"
                    className="scu-input scu-num"
                    value={editModal.continuingSessions}
                    onChange={(e) => setEditModal({ ...editModal, continuingSessions: Number(e.target.value) })}
                  />
                </div>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>教室地点</label>
                <input
                  className="scu-input"
                  placeholder="如 一教A201"
                  value={editModal.classroom}
                  onChange={(e) => setEditModal({ ...editModal, classroom: e.target.value })}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>周次描述</label>
                <input
                  className="scu-input"
                  placeholder="如 1-16周"
                  value={editModal.weekDescription}
                  onChange={(e) => setEditModal({ ...editModal, weekDescription: e.target.value })}
                />
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>个人备注</label>
              <input
                className="scu-input"
                placeholder="可选备注..."
                value={editModal.note}
                onChange={(e) => setEditModal({ ...editModal, note: e.target.value })}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
              {editModal.course._isOverridden ? (
                <button type="button" className="scu-btn" onClick={() => resetEdit(editModal.course)}>
                  还原官方排课
                </button>
              ) : (
                <span />
              )}
              <button type="button" className="scu-btn scu-btn--primary" onClick={saveEdit}>
                保存修改
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* 新增自定义课程弹窗 */}
      <Modal open={showAddModal} onClose={() => setShowAddModal(false)} title="新增自定义课程 / 日程">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
          <div>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>课程或日程名称 *</label>
            <input
              className="scu-input"
              placeholder="例如：组会讨论 / 雅思口语班"
              value={addForm.name}
              onChange={(e) => setAddForm({ ...addForm, name: e.target.value })}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>教师 / 联系人</label>
              <input
                className="scu-input"
                placeholder="可选"
                value={addForm.teacher}
                onChange={(e) => setAddForm({ ...addForm, teacher: e.target.value })}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>地点</label>
              <input
                className="scu-input"
                placeholder="如 一教A201"
                value={addForm.classroom}
                onChange={(e) => setAddForm({ ...addForm, classroom: e.target.value })}
              />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>星期</label>
              <select
                className="scu-select"
                value={addForm.day}
                onChange={(e) => setAddForm({ ...addForm, day: Number(e.target.value) })}
              >
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <option key={d} value={d}>
                    {DAY_NAMES[d]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>起始节次</label>
              <input
                type="number"
                min="1"
                max="12"
                className="scu-input scu-num"
                value={addForm.startSession}
                onChange={(e) => setAddForm({ ...addForm, startSession: Number(e.target.value) })}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>连上节数</label>
              <input
                type="number"
                min="1"
                max="4"
                className="scu-input scu-num"
                value={addForm.continuingSessions}
                onChange={(e) => setAddForm({ ...addForm, continuingSessions: Number(e.target.value) })}
              />
            </div>
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>周次范围</label>
            <input
              className="scu-input"
              placeholder="如 1-16周 或 1-16周(单周)"
              value={addForm.weekDescription}
              onChange={(e) => setAddForm({ ...addForm, weekDescription: e.target.value })}
            />
          </div>
          <button type="button" className="scu-btn scu-btn--primary" onClick={createCustomCourse} style={{ marginTop: 4 }}>
            确认添加
          </button>
        </div>
      </Modal>

      {/* 导出 ICS 弹窗（同步本地自定义排课） */}
      <Modal open={showExportModal} onClose={() => setShowExportModal(false)} title="导出手机日历 (.ics)">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div
            className="scu-card--flat"
            style={{ padding: '10px 12px', borderRadius: 'var(--scu-radius-md)', fontSize: 12, color: 'var(--scu-text-sub)', lineHeight: 1.6 }}
          >
            将同步导出教务官方课表以及本地自定义安排
            {(customOverrideCount > 0 || customCourseCount > 0) && (
              <span className="scu-num" style={{ color: 'var(--scu-text)', fontWeight: 600 }}>
                （含 {customOverrideCount} 项排课调整、{customCourseCount} 项自定义日程）
              </span>
            )}
            ，支持一键导入 Apple 日历 / Outlook / Google 日历。
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>第一教学周周一日期</label>
            <input type="date" className="scu-input scu-num" value={exportDate} onChange={(e) => setExportDate(e.target.value)} />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>课前提醒提前分钟数</label>
            <select className="scu-select" value={exportAlarm} onChange={(e) => setExportAlarm(Number(e.target.value))}>
              <option value={0}>不提醒</option>
              <option value={10}>提前 10 分钟</option>
              <option value={15}>提前 15 分钟</option>
              <option value={30}>提前 30 分钟</option>
            </select>
          </div>
          <button type="button" className="scu-btn scu-btn--primary" onClick={handleExportIcs} disabled={exporting}>
            <DownloadIcon size={14} /> {exporting ? '正在生成日历...' : '下载 .ics 日历文件'}
          </button>
        </div>
      </Modal>
    </div>
  )
}
