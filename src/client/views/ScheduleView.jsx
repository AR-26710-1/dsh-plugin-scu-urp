import React, { useState, useEffect, useCallback, useMemo } from 'react'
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
import { Modal, SkeletonCards, ErrorBanner, EmptyState } from '../components/UiPrimitives.jsx'

const isArrangedSchedule = (s) =>
  s && typeof s.day === 'number' && s.day >= 1 && s.day <= 7 && typeof s.startSession === 'number' && s.startSession >= 1 && s.startSession <= 12

export function ScheduleView({ onRequireLogin }) {
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [rawCourses, setRawCourses] = useState([])
  const [customStore, setCustomStore] = useState(() => SCU_CUSTOM_SCHEDULE_STORE.load())
  const [meta, setMeta] = useState(() => {
    const cached = SCU_CACHE.get('schedule')
    return {
      semesterName: cached?.data?.semesterName || '当前学期',
      firstMondayDate: cached?.data?.firstMondayDate || '2026-08-31',
      schoolCalendarText: cached?.data?.schoolCalendarText || '',
    }
  })

  const [viewMode, setViewMode] = useState('grid')
  const [selectedWeek, setSelectedWeek] = useState('ALL')
  const [cacheNotice, setCacheNotice] = useState('')

  // 弹窗与待办状态
  const [activeItem, setActiveItem] = useState(null)
  const [todos, setTodos] = useState([])
  const [showTodoModal, setShowTodoModal] = useState(false)
  const [modalTodoText, setModalTodoText] = useState('')
  const [drawerCourse, setDrawerCourse] = useState('')
  const [drawerText, setDrawerText] = useState('')
  const [drawerFilter, setDrawerFilter] = useState('ALL')

  const [showExportModal, setShowExportModal] = useState(false)
  const [exportDate, setExportDate] = useState('2026-08-31')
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

  const fetchSchedule = useCallback(async (silent = false, force = false) => {
    if (force) setRefreshing(true)
    else if (!silent) setLoading(true)
    setError('')
    try {
      const resp = await apiFetch(`/api/schedule${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取课表失败')
      setRawCourses(d.courses || [])
      setMeta({
        semesterName: d.semesterName || '当前学期',
        firstMondayDate: d.firstMondayDate || '2026-08-31',
        schoolCalendarText: d.schoolCalendarText || '',
      })
      if (d.firstMondayDate) setExportDate(d.firstMondayDate)
      SCU_CACHE.set('schedule', d)
      setCacheNotice('')
    } catch (e) {
      const cached = SCU_CACHE.get('schedule')
      if (cached?.data?.courses) {
        setRawCourses(cached.data.courses)
        setCacheNotice(`离线快照 · ${cached.updatedAt}`)
      } else {
        setError(e.message || '获取课表异常')
      }
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [onRequireLogin])

  useEffect(() => {
    const cached = SCU_CACHE.get('schedule')
    if (cached?.data?.courses) {
      setRawCourses(cached.data.courses)
      setLoading(false)
      setCacheNotice(`缓存快照 · ${cached.updatedAt}`)
      fetchSchedule(true, false)
    } else {
      fetchSchedule(false, false)
    }
    SCU_TODO_STORE.load().then(setTodos)
    setCustomStore(SCU_CUSTOM_SCHEDULE_STORE.load())
  }, [fetchSchedule])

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
        valid.forEach((s) => items.push({ course: c, schedule: s }))
      } else {
        unarranged.push(c)
      }
    })
    return { scheduledItems: items, unarrangedCourses: unarranged, totalCredits: credits.toFixed(1) }
  }, [mergedCourses])

  const filteredItems = useMemo(() => {
    if (selectedWeek === 'ALL') return scheduledItems
    const wNum = Number(selectedWeek)
    return scheduledItems.filter(({ schedule }) => {
      if (Array.isArray(schedule.weeks) && schedule.weeks.length > 0) return schedule.weeks.includes(wNum)
      return parseWeekDescription(schedule.weekDescription).includes(wNum)
    })
  }, [scheduledItems, selectedWeek])

  const currentWeek = useMemo(() => calculateCurrentAcademicWeek(meta.firstMondayDate), [meta.firstMondayDate])
  const todayCourses = useMemo(
    () =>
      filteredItems
        .filter((it) => it.schedule.day === todayDay)
        .sort((a, b) => a.schedule.startSession - b.schedule.startSession),
    [filteredItems, todayDay]
  )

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
      classroom: validS?.classroom || '',
      weekDescription: validS?.weekDescription || '1-16周',
      note: course.userNote || course.note || '',
    })
  }

  const saveEdit = () => {
    if (!editModal) return
    const { course, hasSchedule, day, startSession, continuingSessions, campus, classroom, weekDescription, note } = editModal
    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
    const newSchedules = hasSchedule
      ? [
          {
            day: Number(day),
            startSession: Number(startSession),
            continuingSessions: Number(continuingSessions),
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
  }

  const resetEdit = (course) => {
    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
    delete store.overrides[getCourseUniqueKey(course)]
    SCU_CUSTOM_SCHEDULE_STORE.save(store)
    setCustomStore(store)
    setEditModal(null)
    setActiveItem(null)
  }

  const createCustomCourse = () => {
    if (!addForm.name.trim()) return
    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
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
              startSession: Number(addForm.startSession),
              continuingSessions: Number(addForm.continuingSessions),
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
  }

  const handleExportIcs = async () => {
    setExporting(true)
    try {
      await downloadWithAuth(
        `/api/schedule/export-ics?startDate=${encodeURIComponent(exportDate)}&alarmMinutes=${exportAlarm}&download=true`,
        `scu_schedule_${exportDate}.ics`
      )
      setShowExportModal(false)
    } catch (e) {
      setError(e.message)
    } finally {
      setExporting(false)
    }
  }

  const primaryCampus = scheduledItems[0]?.schedule?.campus || '江安'
  const timetable = getOfficialScuTimetable(primaryCampus)
  const uncompletedTodos = todos.filter((t) => !t.completed).length

  if (loading && rawCourses.length === 0) return <SkeletonCards count={4} height={100} />

  // 渲染周历单元格矩阵（提前按 (day, session) 建立索引，避免重复扫描）
  const cellStartMap = new Map()
  const coveredCells = new Set()
  filteredItems.forEach((item) => {
    const { day, startSession, continuingSessions = 1 } = item.schedule
    const key = `${day}-${startSession}`
    if (!cellStartMap.has(key)) cellStartMap.set(key, [])
    cellStartMap.get(key).push(item)
    for (let offset = 1; offset < continuingSessions; offset++) {
      coveredCells.add(`${day}-${startSession + offset}`)
    }
  })

  return (
    <div className="scu-fade-in">
      {/* 顶部控制条 */}
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 15, fontWeight: 650 }}>{meta.semesterName}</span>
          <span className="scu-badge scu-badge--blue scu-num">第 {currentWeek} 周 · {DAY_NAMES[todayDay]}</span>
          <span className="scu-badge scu-num">
            {mergedCourses.length} 门课程 · {totalCredits} 学分
          </span>
          {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <select
            className="scu-select"
            style={{ width: 120, padding: '5px 8px' }}
            value={selectedWeek}
            onChange={(e) => setSelectedWeek(e.target.value)}
          >
            <option value="ALL">全学期周次</option>
            {Array.from({ length: 20 }, (_, i) => i + 1).map((w) => (
              <option key={w} value={String(w)}>
                第 {w} 周 {w === currentWeek ? '(本周)' : ''}
              </option>
            ))}
          </select>

          <div className="scu-seg">
            <button type="button" className={`scu-seg-btn ${viewMode === 'grid' ? 'is-active' : ''}`} onClick={() => setViewMode('grid')}>
              <GridIcon size={12} style={{ marginRight: 4 }} /> 周历
            </button>
            <button type="button" className={`scu-seg-btn ${viewMode === 'list' ? 'is-active' : ''}`} onClick={() => setViewMode('list')}>
              <ListIcon size={12} style={{ marginRight: 4 }} /> 今日与列表
            </button>
          </div>

          <button type="button" className="scu-btn" onClick={() => setShowTodoModal(true)}>
            <CheckSquareIcon size={13} /> 待办 {uncompletedTodos > 0 ? `(${uncompletedTodos})` : ''}
          </button>
          <button type="button" className="scu-btn" onClick={() => setShowAddModal(true)}>
            <PlusIcon size={13} /> 新增日程
          </button>
          <button type="button" className="scu-btn" onClick={() => setShowExportModal(true)}>
            <DownloadIcon size={13} /> 日历导出
          </button>
          <button type="button" className="scu-btn" onClick={() => fetchSchedule(false, true)} disabled={refreshing}>
            <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchSchedule(false, true)} />

      {/* 今日快捷条 */}
      {todayCourses.length > 0 && viewMode === 'grid' && (
        <div className="scu-card" style={{ marginBottom: 14, padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span className="scu-badge scu-badge--green">今日课程 ({todayCourses.length})</span>
          {todayCourses.map(({ course, schedule }, idx) => (
            <button
              key={idx}
              type="button"
              className="scu-btn"
              style={{ fontSize: 12, padding: '4px 10px' }}
              onClick={() => setActiveItem({ course, schedule })}
            >
              <strong style={{ marginRight: 4 }}>{course.name}</strong>
              <span className="scu-num" style={{ color: 'var(--scu-text-sub)' }}>
                {schedule.startSession}-{schedule.startSession + (schedule.continuingSessions || 1) - 1}节 · {schedule.classroom || '待定'}
              </span>
            </button>
          ))}
        </div>
      )}

      {mergedCourses.length === 0 ? (
        <EmptyState icon={<CalendarIcon size={28} />} title="暂无本学期课表数据" subtitle="请确认已登录当前学期教务系统" />
      ) : viewMode === 'grid' ? (
        <div className="scu-schedule-wrap">
          <div className="scu-schedule-grid">
            {/* 表头 */}
            <div className="scu-schedule-cell" style={{ background: 'var(--scu-surface-sub)', fontSize: 11, fontWeight: 600, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              节次
            </div>
            {[1, 2, 3, 4, 5, 6, 7].map((d) => (
              <div
                key={d}
                className="scu-schedule-cell"
                style={{
                  background: d === todayDay ? 'rgba(37, 99, 235, 0.08)' : 'var(--scu-surface-sub)',
                  color: d === todayDay ? 'var(--scu-accent)' : 'var(--scu-text)',
                  fontWeight: 600,
                  fontSize: 12,
                  textAlign: 'center',
                  padding: '9px 4px',
                }}
              >
                {DAY_NAMES[d]} {d === todayDay ? '· 今天' : ''}
              </div>
            ))}

            {/* 1~12 节主体网格 */}
            {timetable.map((slot) => (
              <React.Fragment key={slot.session}>
                <div
                  className="scu-schedule-cell"
                  style={{
                    background: 'var(--scu-surface-sub)',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: 11,
                    lineHeight: 1.25,
                  }}
                >
                  <strong className="scu-num">{slot.session}</strong>
                  <span className="scu-num" style={{ fontSize: 9, color: 'var(--scu-text-sub)' }}>{slot.start}</span>
                </div>
                {[1, 2, 3, 4, 5, 6, 7].map((d) => {
                  const key = `${d}-${slot.session}`
                  if (coveredCells.has(key)) return null
                  const items = cellStartMap.get(key) || []
                  const maxSpan = items.reduce((m, it) => Math.max(m, it.schedule.continuingSessions || 1), 1)
                  return (
                    <div
                      key={key}
                      className="scu-schedule-cell"
                      style={{
                        gridRow: maxSpan > 1 ? `span ${maxSpan}` : undefined,
                        background: d === todayDay ? 'rgba(37, 99, 235, 0.02)' : 'transparent',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      {items.map((it, idx) => {
                        const pal = getCoursePalette(it.course.name)
                        return (
                          <div
                            key={idx}
                            className="scu-course-block"
                            style={{
                              flex: 1,
                              background: pal.bg,
                              border: `1px solid ${pal.border}`,
                              borderLeft: `3px solid ${pal.accent}`,
                            }}
                            onClick={() => setActiveItem(it)}
                          >
                            <div style={{ fontWeight: 600, fontSize: 11.5 }}>{it.course.name}</div>
                            <div style={{ fontSize: 10, color: 'var(--scu-text-sub)', marginTop: 3 }}>
                              <div>{it.schedule.classroom || it.schedule.building || '地点待定'}</div>
                              <div className="scu-num">{it.schedule.weekDescription}</div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
              </React.Fragment>
            ))}
          </div>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))', gap: 12 }}>
          {filteredItems.map((it, i) => (
            <div key={i} className="scu-card scu-card--interactive" onClick={() => setActiveItem(it)}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <strong style={{ fontSize: 14 }}>{it.course.name}</strong>
                <span className="scu-badge scu-badge--blue scu-num">
                  {DAY_NAMES[it.schedule.day]} {it.schedule.startSession}-{it.schedule.startSession + (it.schedule.continuingSessions || 1) - 1}节
                </span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span><MapPinIcon size={12} style={{ marginRight: 5 }} />{it.schedule.campus} {it.schedule.classroom || '地点待定'}</span>
                <span><UserIcon size={12} style={{ marginRight: 5 }} />{it.course.teacher || '未知教师'} · {it.schedule.weekDescription}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 待安排时间地点的课程 */}
      {unarrangedCourses.length > 0 && (
        <div className="scu-card" style={{ marginTop: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>
            待安排时间地点的课程 / 实践课 ({unarrangedCourses.length})
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 10 }}>
            {unarrangedCourses.map((c, idx) => (
              <div
                key={idx}
                className="scu-card scu-card--interactive"
                style={{ padding: '10px 12px' }}
                onClick={() => setActiveItem({ course: c, schedule: c.schedules?.[0] || null })}
              >
                <div style={{ fontSize: 13, fontWeight: 600 }}>{c.name}</div>
                <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginTop: 4 }}>
                  {c.teacher || '任课教师'} · {c.credit} 学分 · {c.classroom || '待安排'}
                </div>
              </div>
            ))}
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
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <span className="scu-badge scu-badge--blue">{activeItem.course.property || '课程'}</span>
              <span className="scu-badge scu-num">{activeItem.course.credit} 学分</span>
              {activeItem.course._isOverridden && <span className="scu-badge scu-badge--amber">已手动调整</span>}
              {activeItem.course.isCustom && <span className="scu-badge scu-badge--green">自定义日程</span>}
            </div>

            <div className="scu-card" style={{ padding: 12, fontSize: 13, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div><UserIcon size={13} style={{ marginRight: 6 }} />教师：{activeItem.course.teacher || '未知'}</div>
              {activeItem.schedule && (
                <>
                  <div>
                    <ClockIcon size={13} style={{ marginRight: 6 }} />
                    时间：{DAY_NAMES[activeItem.schedule.day]} 第{activeItem.schedule.startSession}~
                    {activeItem.schedule.startSession + (activeItem.schedule.continuingSessions || 1) - 1}节（{activeItem.schedule.weekDescription}）
                  </div>
                  <div>
                    <MapPinIcon size={13} style={{ marginRight: 6 }} />
                    地点：{activeItem.schedule.campus} {activeItem.schedule.building} {activeItem.schedule.classroom || '待定'}
                  </div>
                </>
              )}
              {activeItem.course.userNote && <div>备注：{activeItem.course.userNote}</div>}
            </div>

            {/* 本课程随堂待办 */}
            <div>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>随堂备忘与作业待办</div>
              <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
                <input
                  className="scu-input"
                  placeholder="记录本课程作业/ddl..."
                  value={modalTodoText}
                  onChange={(e) => setModalTodoText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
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
              {todos
                .filter((t) => t.courseName === activeItem.course.name)
                .map((t) => (
                  <div key={t.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '5px 0', fontSize: 12 }}>
                    <span
                      style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', textDecoration: t.completed ? 'line-through' : 'none', opacity: t.completed ? 0.6 : 1 }}
                      onClick={() => handleToggleTodo(t.id)}
                    >
                      {t.completed ? <CheckSquareIcon size={13} /> : <SquareIcon size={13} />}
                      {t.title}
                    </span>
                    <button type="button" className="scu-btn" style={{ padding: '2px 6px' }} onClick={() => handleDeleteTodo(t.id)}>
                      <TrashIcon size={12} />
                    </button>
                  </div>
                ))}
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              {activeItem.course.isCustom && (
                <button
                  type="button"
                  className="scu-btn scu-btn--danger"
                  onClick={() => {
                    const store = SCU_CUSTOM_SCHEDULE_STORE.load()
                    store.customCourses = store.customCourses.filter((cc) => cc.id !== activeItem.course.id)
                    SCU_CUSTOM_SCHEDULE_STORE.save(store)
                    setCustomStore(store)
                    setActiveItem(null)
                  }}
                >
                  删除自定义课程
                </button>
              )}
              <button type="button" className="scu-btn" onClick={() => openEditModal(activeItem.course)}>
                <EditIcon size={13} /> 修改时间地点
              </button>
            </div>
          </div>
        )}
      </Modal>

      {/* 待办总览弹窗 */}
      <Modal open={showTodoModal} onClose={() => setShowTodoModal(false)} title="课程随堂备忘与待办">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <select className="scu-select" style={{ width: 150 }} value={drawerCourse} onChange={(e) => setDrawerCourse(e.target.value)}>
              <option value="">选择课程...</option>
              {mergedCourses.map((c, idx) => (
                <option key={idx} value={c.name}>{c.name}</option>
              ))}
            </select>
            <input className="scu-input" placeholder="输入作业或提醒..." value={drawerText} onChange={(e) => setDrawerText(e.target.value)} />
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
          <div className="scu-seg">
            {[
              { k: 'ALL', l: '全部' },
              { k: 'UNCOMPLETED', l: '未完成' },
              { k: 'COMPLETED', l: '已完成' },
            ].map((f) => (
              <button key={f.k} type="button" className={`scu-seg-btn ${drawerFilter === f.k ? 'is-active' : ''}`} onClick={() => setDrawerFilter(f.k)}>
                {f.l}
              </button>
            ))}
          </div>
          {todos
            .filter((t) => (drawerFilter === 'ALL' ? true : drawerFilter === 'COMPLETED' ? t.completed : !t.completed))
            .map((t) => (
              <div key={t.id} className="scu-card" style={{ padding: '8px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ cursor: 'pointer', flex: 1 }} onClick={() => handleToggleTodo(t.id)}>
                  <div style={{ fontSize: 13, fontWeight: 500, textDecoration: t.completed ? 'line-through' : 'none', opacity: t.completed ? 0.6 : 1 }}>
                    {t.completed ? '✓ ' : '○ '}
                    {t.title}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>{t.courseName} · {t.createdAt}</div>
                </div>
                <button type="button" className="scu-btn" onClick={() => handleDeleteTodo(t.id)}>
                  <TrashIcon size={12} />
                </button>
              </div>
            ))}
        </div>
      </Modal>

      {/* 修改排课弹窗 */}
      <Modal open={Boolean(editModal)} onClose={() => setEditModal(null)} title={`调整排课: ${editModal?.course?.name || ''}`}>
        {editModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
              <div>
                <label style={{ fontSize: 11 }}>星期</label>
                <select className="scu-select" value={editModal.day} onChange={(e) => setEditModal({ ...editModal, day: Number(e.target.value) })}>
                  {[1, 2, 3, 4, 5, 6, 7].map((d) => <option key={d} value={d}>{DAY_NAMES[d]}</option>)}
                </select>
              </div>
              <div>
                <label style={{ fontSize: 11 }}>起始节次</label>
                <input type="number" min="1" max="12" className="scu-input" value={editModal.startSession} onChange={(e) => setEditModal({ ...editModal, startSession: Number(e.target.value) })} />
              </div>
              <div>
                <label style={{ fontSize: 11 }}>连上节数</label>
                <input type="number" min="1" max="4" className="scu-input" value={editModal.continuingSessions} onChange={(e) => setEditModal({ ...editModal, continuingSessions: Number(e.target.value) })} />
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <input className="scu-input" placeholder="教室地点" value={editModal.classroom} onChange={(e) => setEditModal({ ...editModal, classroom: e.target.value })} />
              <input className="scu-input" placeholder="周次描述 (如 1-16周)" value={editModal.weekDescription} onChange={(e) => setEditModal({ ...editModal, weekDescription: e.target.value })} />
            </div>
            <input className="scu-input" placeholder="备注..." value={editModal.note} onChange={(e) => setEditModal({ ...editModal, note: e.target.value })} />
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6 }}>
              {editModal.course._isOverridden ? (
                <button type="button" className="scu-btn" onClick={() => resetEdit(editModal.course)}>还原官方排课</button>
              ) : <span />}
              <button type="button" className="scu-btn scu-btn--primary" onClick={saveEdit}>保存修改</button>
            </div>
          </div>
        )}
      </Modal>

      {/* 新增自定义课程弹窗 */}
      <Modal open={showAddModal} onClose={() => setShowAddModal(false)} title="新增自定义课程 / 日程">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input className="scu-input" placeholder="课程或日程名称 *" value={addForm.name} onChange={(e) => setAddForm({ ...addForm, name: e.target.value })} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <input className="scu-input" placeholder="教师/备注人" value={addForm.teacher} onChange={(e) => setAddForm({ ...addForm, teacher: e.target.value })} />
            <input className="scu-input" placeholder="地点 (如 一教A201)" value={addForm.classroom} onChange={(e) => setAddForm({ ...addForm, classroom: e.target.value })} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
            <select className="scu-select" value={addForm.day} onChange={(e) => setAddForm({ ...addForm, day: Number(e.target.value) })}>
              {[1, 2, 3, 4, 5, 6, 7].map((d) => <option key={d} value={d}>{DAY_NAMES[d]}</option>)}
            </select>
            <input type="number" min="1" max="12" className="scu-input" value={addForm.startSession} onChange={(e) => setAddForm({ ...addForm, startSession: Number(e.target.value) })} />
            <input type="number" min="1" max="4" className="scu-input" value={addForm.continuingSessions} onChange={(e) => setAddForm({ ...addForm, continuingSessions: Number(e.target.value) })} />
          </div>
          <input className="scu-input" placeholder="周次 (如 1-16周)" value={addForm.weekDescription} onChange={(e) => setAddForm({ ...addForm, weekDescription: e.target.value })} />
          <button type="button" className="scu-btn scu-btn--primary" onClick={createCustomCourse}>确认添加</button>
        </div>
      </Modal>

      {/* 导出 ICS 弹窗 */}
      <Modal open={showExportModal} onClose={() => setShowExportModal(false)} title="导出手机日历 (.ics)">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>第一教学周周一日期</label>
            <input type="date" className="scu-input" value={exportDate} onChange={(e) => setExportDate(e.target.value)} />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>课前提醒提前分钟数</label>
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
