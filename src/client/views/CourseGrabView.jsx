import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { apiFetch, getAuthTicket, getServiceUrl, safeReadJson } from '../api.js'
import {
  SearchIcon,
  PlusIcon,
  PlayIcon,
  SquareStopIcon,
  TrashIcon,
  ChevronUpIcon,
  ChevronDownIcon,
  TerminalIcon,
  SettingsIcon,
  CrosshairIcon,
  ClockIcon,
  XIcon,
  RefreshIcon,
  CalendarIcon,
} from '../icons.jsx'
import { Modal, useToast } from '../components/UiPrimitives.jsx'
import {
  GrabSchedulePreview,
  analyzeCourseConflict,
  detectPrimaryCampus,
  getCampusBadgeMeta,
  getCourseCampus,
  getCourseFullLocation,
} from '../components/GrabSchedulePreview.jsx'
import {
  buildGroupSelectOptions,
  getGroupToneIndex,
  summarizeGrabGroups,
} from '../grabGroups.js'
import {
  OFFICIAL_GRAB_PHASES,
  normalizeGrabPhases,
  getGrabPhaseMeta,
  canPhaseBrowseAll,
  readAutoLoadPhasePref,
  writeAutoLoadPhasePref,
} from '../grabPhases.js'
import {
  resolveCourseProperty,
  resolveCourseCategory,
  getCoursePropertyBadgeClass,
  summarizeCourseFilterOptions,
  filterSearchCourses,
  togglePropertyFilterSelection,
  normalizeServerCategories,
} from '../grabFilters.js'

const TASK_STATUS_META = {
  WAITING: { label: '待抢', badgeClass: 'scu-badge--blue' },
  GRABBING: { label: '轮询中', badgeClass: 'scu-badge--amber' },
  SUCCESS: { label: '已抢中', badgeClass: 'scu-badge--green' },
  FAILED: { label: '已熔断', badgeClass: 'scu-badge--red' },
  CANCELLED: { label: '已取消', badgeClass: '' },
}

const ERROR_CATEGORY_LABELS = {
  ACCOUNT_SUBMIT_LIMITED: '账号已被限制提交选课',
  TIME_CONFLICT: '时间冲突',
  RESTRICTION_MISMATCH: '选课限制不符',
  ALREADY_ENROLLED: '已选/已修',
  RULE_LIMIT: '规则上限',
  COURSE_ABNORMAL: '课程异常',
  SEATS_FULL: '名额已满',
  CAPTCHA_OR_TOKEN: '验证码/Token异常',
  NETWORK_OR_TIMEOUT: '网络/排队异常',
}

const LOG_LEVEL_COLOR = {
  ERROR: 'var(--dsw-alias-state-error-primary, var(--scu-red))',
  WARNING: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))',
  SUCCESS: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
  DEBUG: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))',
  INFO: 'var(--dsw-alias-label-primary, var(--scu-text))',
}

function getTaskStatusMeta(task) {
  const key = String(task?.status || '').toUpperCase()
  if (key === 'FAILED' && task?.errorCategory === 'ACCOUNT_SUBMIT_LIMITED') {
    return { label: '账号限流急停', badgeClass: 'scu-badge--red' }
  }
  if (key === 'CANCELLED' && task?.groupCompleted) {
    return { label: '同组已中', badgeClass: 'scu-badge--green' }
  }
  if (key === 'CANCELLED' && task?.autoCancelled) {
    return { label: '已自动取消', badgeClass: 'scu-badge--red' }
  }
  return TASK_STATUS_META[key] || { label: task?.status || '未知', badgeClass: '' }
}

function parseScheduledTarget(raw) {
  const s = String(raw || '').trim()
  if (!s) return null

  // 兼容 YYYY-MM-DD HH:MM:SS 或 YYYY/MM/DD HH:MM:SS
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}/.test(s)) {
    const parsed = new Date(s.replace(/-/g, '/'))
    if (!Number.isNaN(parsed.getTime())) return parsed
  }

  // 当天 HH:MM[:SS]
  const parts = s.split(':')
  if (parts.length >= 2) {
    const hh = parseInt(parts[0], 10)
    const mm = parseInt(parts[1], 10)
    const ss = parseInt(parts[2] || '0', 10)
    if (!Number.isNaN(hh) && !Number.isNaN(mm) && !Number.isNaN(ss)) {
      const now = new Date()
      const target = new Date()
      target.setHours(hh, mm, ss, 0)
      if (target.getTime() <= now.getTime() && now.getTime() - target.getTime() > 10000) {
        target.setDate(target.getDate() + 1)
      }
      return target
    }
  }
  return null
}

export function CourseGrabView({ onRequireLogin }) {
  const { toast } = useToast()

  const [phases, setPhases] = useState(OFFICIAL_GRAB_PHASES)
  const [selectedPhase, setSelectedPhase] = useState('free')
  const [keyword, setKeyword] = useState('')
  const [autoLoadOnPhaseSwitch, setAutoLoadOnPhaseSwitch] = useState(() => readAutoLoadPhasePref())
  const [visibleResultCount, setVisibleResultCount] = useState(80)
  const [searching, setSearching] = useState(false)
  const [searchResults, setSearchResults] = useState([])
  const [searchMsg, setSearchMsg] = useState('')

  // 服务端课程类别 (kclbdm) 与前端本地双维筛选状态
  const [serverCategories, setServerCategories] = useState([])
  const [categoriesLoading, setCategoriesLoading] = useState(false)
  const [selectedServerCategory, setSelectedServerCategory] = useState('')
  const [selectedProperties, setSelectedProperties] = useState([])
  const [selectedLocalCategory, setSelectedLocalCategory] = useState('')

  const [directCourseId, setDirectCourseId] = useState('')
  const [directSeqNo, setDirectSeqNo] = useState('')

  const [tasks, setTasks] = useState([])
  const [isRunning, setIsRunning] = useState(false)
  const [stats, setStats] = useState({
    duration: '--:--:--',
    totalAttempts: 0,
    successCount: 0,
    failedCount: 0,
    waitingCount: 0,
    grabbingCount: 0,
  })
  const [actionLoading, setActionLoading] = useState(false)

  const [showSettings, setShowSettings] = useState(false)
  const [sleepTime, setSleepTime] = useState(2.0)
  const [sleepJitter, setSleepJitter] = useState(0.5)
  const [maxFailures, setMaxFailures] = useState(5)
  const [majorId, setMajorId] = useState('')
  const [detectingMajorId, setDetectingMajorId] = useState(false)
  const [ignoreSeatsLimit, setIgnoreSeatsLimit] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)

  const [scheduledTime, setScheduledTime] = useState('')
  const [isScheduled, setIsScheduled] = useState(false)
  const [countdownText, setCountdownText] = useState('')

  // 实时选课结果课表与鼠标悬停预览联动状态
  const [scheduleSource, setScheduleSource] = useState('auto') // 'auto' | 'selection' | 'schedule'
  const [selectedData, setSelectedData] = useState({
    courses: [],
    source: 'selection',
    sourceLabel: '',
    totalCredits: 0,
  })
  const [selectedLoading, setSelectedLoading] = useState(false)
  const [selectedError, setSelectedError] = useState('')
  const [hoveredCourse, setHoveredCourse] = useState(null)
  const [pinnedCourse, setPinnedCourse] = useState(null)

  const [logs, setLogs] = useState([])
  const [autoScroll, setAutoScroll] = useState(true)
  const [streamMode, setStreamMode] = useState('connecting') // 'sse' | 'poll' | 'connecting'
  const logContainerRef = useRef(null)
  const lastLogIdRef = useRef(0)
  const isRunningRef = useRef(false)
  const showSettingsRef = useRef(false)
  const prevSuccessCountRef = useRef(0)
  const selectedReqSeqRef = useRef(0)
  const searchReqSeqRef = useRef(0)
  const categoryReqSeqRef = useRef(0)
  const reorderingRef = useRef(false)
  const queueInFlightRef = useRef(false)
  const queueBackoffRef = useRef(0)

  const selectedPhaseRef = useRef(selectedPhase)
  const phasesRef = useRef(phases)
  const keywordRef = useRef(keyword)
  const selectedServerCategoryRef = useRef(selectedServerCategory)
  const autoLoadOnPhaseSwitchRef = useRef(autoLoadOnPhaseSwitch)
  const scheduleSourceRef = useRef(scheduleSource)
  const onRequireLoginRef = useRef(onRequireLogin)
  const userChangedPhaseRef = useRef(false)
  const userChangedSourceRef = useRef(false)
  const phaseSyncSeqRef = useRef(0)
  const backendSupportsEmptySearchRef = useRef(true)

  onRequireLoginRef.current = onRequireLogin

  useEffect(() => {
    selectedPhaseRef.current = selectedPhase
  }, [selectedPhase])

  useEffect(() => {
    phasesRef.current = phases
  }, [phases])

  useEffect(() => {
    keywordRef.current = keyword
  }, [keyword])

  useEffect(() => {
    selectedServerCategoryRef.current = selectedServerCategory
  }, [selectedServerCategory])

  useEffect(() => {
    autoLoadOnPhaseSwitchRef.current = autoLoadOnPhaseSwitch
  }, [autoLoadOnPhaseSwitch])

  useEffect(() => {
    scheduleSourceRef.current = scheduleSource
  }, [scheduleSource])

  useEffect(() => {
    isRunningRef.current = isRunning
  }, [isRunning])

  useEffect(() => {
    showSettingsRef.current = showSettings
  }, [showSettings])

  const fetchSelectedSchedule = useCallback(
    async (sourceOverride, phaseOverride, silent = false) => {
      const seq = ++selectedReqSeqRef.current
      const src = sourceOverride ?? scheduleSourceRef.current
      const ph = phaseOverride ?? selectedPhaseRef.current
      if (!silent) setSelectedLoading(true)
      setSelectedError('')
      try {
        const resp = await apiFetch(
          `/api/grab/selected?phase=${encodeURIComponent(ph)}&source=${encodeURIComponent(src)}`
        )
        if (seq !== selectedReqSeqRef.current) return
        if (resp.status === 401) return onRequireLoginRef.current?.()
        const d = await safeReadJson(resp, {})
        if (seq !== selectedReqSeqRef.current) return
        if (!resp.ok) throw new Error(d.detail || d.message || '获取选课结果失败')
        setSelectedData({
          courses: Array.isArray(d.courses) ? d.courses : [],
          source: d.source || 'selection',
          sourceLabel: d.sourceLabel || '',
          totalCredits: d.totalCredits ?? 0,
        })
      } catch (e) {
        if (seq === selectedReqSeqRef.current) {
          setSelectedError(e.message || '获取选课结果失败')
        }
      } finally {
        if (!silent && seq === selectedReqSeqRef.current) setSelectedLoading(false)
      }
    },
    []
  )

  const refreshQueueAndStatus = useCallback(async () => {
    if (queueInFlightRef.current) return false
    queueInFlightRef.current = true
    let okAny = false
    try {
      const [tResp, sResp] = await Promise.all([
        apiFetch('/api/grab/tasks').catch(() => null),
        apiFetch('/api/grab/status').catch(() => null),
      ])
      if (tResp?.ok) {
        okAny = true
        const td = await safeReadJson(tResp, {})
        if (Array.isArray(td.tasks) && !reorderingRef.current) setTasks(td.tasks)
      }
      if (sResp?.ok) {
        okAny = true
        const sd = await safeReadJson(sResp, {})
        const running = Boolean(sd.isRunning ?? sd.is_running)
        setIsRunning(running)
        const nextSuccess = sd.successCount ?? sd.success_count ?? 0
        setStats({
          duration: sd.duration || sd.elapsedFormatted || '--:--:--',
          totalAttempts: sd.totalAttempts ?? sd.total_attempts ?? 0,
          successCount: nextSuccess,
          failedCount: sd.failedCount ?? sd.failed_count ?? 0,
          waitingCount: sd.waitingCount ?? sd.waiting_count ?? 0,
          grabbingCount: sd.grabbingCount ?? sd.grabbing_count ?? 0,
        })
        if (nextSuccess > prevSuccessCountRef.current) {
          prevSuccessCountRef.current = nextSuccess
          fetchSelectedSchedule(undefined, undefined, true)
        } else {
          prevSuccessCountRef.current = nextSuccess
        }
        if (!showSettingsRef.current) {
          if (sd.ignoreSeatsLimit !== undefined) {
            setIgnoreSeatsLimit(Boolean(sd.ignoreSeatsLimit))
          }
          if (sd.majorId) {
            setMajorId(String(sd.majorId))
          }
        }
        const scheduledActive = Boolean(sd.isWaiting || sd.isScheduledWaiting || sd.isScheduled || sd.hasScheduled)
        setIsScheduled(scheduledActive)
        if (scheduledActive && sd.scheduledTime) {
          setScheduledTime((prev) => prev || sd.scheduledTime)
        }
      }
    } catch {}
    finally {
      queueInFlightRef.current = false
      queueBackoffRef.current = okAny ? 0 : Math.min(queueBackoffRef.current + 1, 5)
    }
    return okAny
  }, [fetchSelectedSchedule])

  const fetchPhaseCategories = useCallback(async (phaseOverride) => {
    const ph = phaseOverride ?? selectedPhaseRef.current
    const seq = ++categoryReqSeqRef.current
    setCategoriesLoading(true)
    try {
      const resp = await apiFetch(`/api/grab/categories?phase=${encodeURIComponent(ph)}`)
      if (seq !== categoryReqSeqRef.current) return
      if (!resp.ok) {
        setServerCategories([])
        return
      }
      const d = await safeReadJson(resp, {})
      if (seq !== categoryReqSeqRef.current) return
      setServerCategories(normalizeServerCategories(d.categories))
    } catch {
      if (seq === categoryReqSeqRef.current) {
        setServerCategories([])
      }
    } finally {
      if (seq === categoryReqSeqRef.current) {
        setCategoriesLoading(false)
      }
    }
  }, [])

  const runSearch = useCallback(
    async (phaseOverride, keywordOverride, { autoTriggered = false, categoryCodeOverride } = {}) => {
      const ph = phaseOverride ?? selectedPhaseRef.current
      const kw = String(keywordOverride ?? keywordRef.current ?? '').trim()
      const catCode = String(categoryCodeOverride ?? selectedServerCategoryRef.current ?? '').trim()
      const phaseMeta = getGrabPhaseMeta(phasesRef.current, ph)
      const allowEmpty = Boolean(phaseMeta?.allowEmptySearch)

      if (!kw && !catCode && !allowEmpty) {
        if (!autoTriggered) {
          toast.warning('自由选课请先输入课程名称或课程号，或选择课程类别')
        }
        return
      }

      const seq = ++searchReqSeqRef.current
      setSearching(true)
      setSearchMsg(
        autoTriggered
          ? (catCode
              ? `正在获取选定课程类别下的${phaseMeta?.name || ''}课程...`
              : `正在尝试获取${phaseMeta?.name || '该组别'}全部课程...`)
          : ''
      )
      try {
        const catQs = catCode ? `&categoryCode=${encodeURIComponent(catCode)}` : ''
        const resp = await apiFetch(
          `/api/grab/search?keyword=${encodeURIComponent(kw)}&phase=${encodeURIComponent(ph)}${catQs}`
        )
        if (seq !== searchReqSeqRef.current) return
        if (resp.status === 401) {
          if (autoTriggered) {
            setSearchResults([])
            setSelectedProperties([])
            setSelectedLocalCategory('')
            setSearchMsg('请先登录教务系统后再浏览该组别课程')
            return
          }
          return onRequireLoginRef.current?.()
        }
        const d = await safeReadJson(resp, {})
        if (seq !== searchReqSeqRef.current) return
        if (!resp.ok) throw new Error(d.detail || d.message || '检索课程失败')
        const list = Array.isArray(d.courses) ? d.courses : []
        setSearchResults(list)
        setSelectedProperties([])
        setSelectedLocalCategory('')
        setVisibleResultCount(80)
        if (!list.length) {
          if (!kw && !catCode && !backendSupportsEmptySearchRef.current) {
            setSearchMsg('检测到本地后端服务仍是旧版本（暂不支持留空浏览全部），请重启后台服务或重新打开应用后再试')
          } else if (catCode) {
            setSearchMsg('当前选定课程类别下暂未获取到可选课程，可尝试切换类别或调整关键词')
          } else {
            setSearchMsg(
              kw
                ? '未匹配到符合条件的课程，可尝试更换选课组别或关键词'
                : `${phaseMeta?.name || '该组别'}下暂未获取到可选课程（可能当前非选课开放期或该组别暂无课程）`
            )
          }
        } else {
          setSearchMsg('')
        }
      } catch (e) {
        if (seq === searchReqSeqRef.current) {
          const msg = e?.message || '检索课程失败'
          setSearchMsg(msg)
          if (!autoTriggered) {
            toast.error(msg)
          }
        }
      } finally {
        if (seq === searchReqSeqRef.current) setSearching(false)
      }
    },
    [toast]
  )

  useEffect(() => {
    let cancelled = false
    async function init() {
      const [pResp, cResp, schResp] = await Promise.all([
        apiFetch('/api/grab/phases').catch(() => null),
        apiFetch('/api/grab/config').catch(() => null),
        apiFetch('/api/grab/scheduled').catch(() => null),
      ])
      if (cancelled) return
      const initPhase = selectedPhaseRef.current || 'free'
      if (pResp?.ok) {
        const pd = await safeReadJson(pResp, {})
        backendSupportsEmptySearchRef.current = Array.isArray(pd.phases)
          && pd.phases.some((p) => p && Object.prototype.hasOwnProperty.call(p, 'allowEmptySearch'))
        const normalized = normalizeGrabPhases(pd.phases)
        phasesRef.current = normalized
        setPhases(normalized)
      }
      let loadedMajorId = ''
      if (cResp?.ok) {
        const cd = await safeReadJson(cResp, {})
        if (cd.sleepTime !== undefined) setSleepTime(cd.sleepTime)
        if (cd.sleepJitter !== undefined) setSleepJitter(cd.sleepJitter)
        if (cd.maxFailures !== undefined) setMaxFailures(cd.maxFailures)
        if (cd.ignoreSeatsLimit !== undefined) setIgnoreSeatsLimit(Boolean(cd.ignoreSeatsLimit))
        if (cd.majorId) {
          loadedMajorId = String(cd.majorId)
          setMajorId(loadedMajorId)
        }
      }
      if (!loadedMajorId) {
        apiFetch('/api/grab/major-id')
          .then((r) => (r.ok ? safeReadJson(r, null) : null))
          .then((md) => {
            if (!cancelled && md?.majorId) {
              setMajorId(String(md.majorId))
            }
          })
          .catch(() => {})
      }
      if (schResp?.ok) {
        const sd = await safeReadJson(schResp, {})
        if (sd.isWaiting || sd.isScheduled || sd.hasScheduled) {
          setIsScheduled(true)
          if (sd.scheduledTime) setScheduledTime(sd.scheduledTime)
        }
      }
      const initSource = userChangedSourceRef.current ? scheduleSourceRef.current : 'auto'
      fetchPhaseCategories(initPhase)
      await Promise.all([
        refreshQueueAndStatus(),
        fetchSelectedSchedule(initSource, initPhase, false),
      ])
      if (
        !cancelled
        && canPhaseBrowseAll(phasesRef.current, initPhase)
        && autoLoadOnPhaseSwitchRef.current
        && !keywordRef.current.trim()
      ) {
        runSearch(initPhase, '', { autoTriggered: true })
      }
    }
    init()
    return () => { cancelled = true }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // 优先使用短时效 SSE Ticket 建立日志流；异常时指数退避降级轮询并定期自动尝试回升 SSE
  useEffect(() => {
    let es = null
    let pollTimer = null
    let unmounted = false
    let pollFailures = 0
    let pollSuccessTicks = 0

    const stopFallbackPoll = () => {
      if (pollTimer) {
        clearTimeout(pollTimer)
        pollTimer = null
      }
    }

    const scheduleFallbackPoll = () => {
      if (unmounted) return
      stopFallbackPoll()
      setStreamMode('poll')
      const tick = async () => {
        if (unmounted) return
        if (document.visibilityState === 'hidden' && !isRunningRef.current) {
          pollTimer = setTimeout(tick, 10000)
          return
        }
        let ok = false
        try {
          const r = await apiFetch(`/api/grab/logs?since_id=${lastLogIdRef.current}`)
          if (r.ok) {
            ok = true
            const d = await safeReadJson(r, {})
            if (Array.isArray(d.logs) && d.logs.length > 0) {
              setLogs((prev) => {
                const existingIds = new Set(prev.map((x) => x.id).filter(Boolean))
                const incoming = d.logs.filter((x) => !x.id || !existingIds.has(x.id))
                if (!incoming.length) return prev
                return [...prev, ...incoming].slice(-250)
              })
              lastLogIdRef.current = d.latestId || d.last_id || lastLogIdRef.current
            }
          }
        } catch {}
        if (unmounted) return
        if (ok) {
          pollFailures = 0
          pollSuccessTicks += 1
          // 连续稳定轮询后尝试平滑升级回 SSE 实时流
          if (pollSuccessTicks >= 5 && typeof window !== 'undefined' && window.EventSource) {
            pollSuccessTicks = 0
            connectSse()
            return
          }
        } else {
          pollSuccessTicks = 0
          pollFailures = Math.min(pollFailures + 1, 5)
        }
        const baseDelay = document.visibilityState === 'hidden'
          ? 10000
          : isRunningRef.current
            ? 1500
            : 4500
        const delay = ok ? baseDelay : Math.min(30000, Math.max(baseDelay, 2000 * Math.pow(2, pollFailures - 1)))
        pollTimer = setTimeout(tick, delay)
      }
      pollTimer = setTimeout(tick, 1200)
    }

    async function connectSse() {
      if (unmounted || typeof window === 'undefined' || !window.EventSource) {
        scheduleFallbackPoll()
        return
      }
      try {
        const ticket = await getAuthTicket('sse')
        if (unmounted) return
        if (!ticket) {
          scheduleFallbackPoll()
          return
        }
        if (es) {
          es.close()
          es = null
        }
        const qs = `?token=${encodeURIComponent(ticket)}`
        es = new EventSource(`${getServiceUrl()}/api/grab/logs/stream${qs}`)
        es.onopen = () => {
          if (!unmounted) {
            stopFallbackPoll()
            pollFailures = 0
            pollSuccessTicks = 0
            setStreamMode('sse')
          }
        }
        es.onmessage = (e) => {
          if (!e.data || unmounted) return
          try {
            const payload = JSON.parse(e.data)
            const logItem = payload.type === 'log' ? payload.log : payload
            if (logItem?.message) {
              setLogs((prev) => {
                if (logItem.id && prev.some((x) => x.id === logItem.id)) return prev
                return [...prev.slice(-249), logItem]
              })
              if (logItem.id) lastLogIdRef.current = Math.max(lastLogIdRef.current, logItem.id)
            }
          } catch {}
        }
        es.onerror = () => {
          if (es) {
            es.close()
            es = null
          }
          if (!unmounted && !pollTimer) scheduleFallbackPoll()
        }
      } catch {
        scheduleFallbackPoll()
      }
    }

    connectSse()

    return () => {
      unmounted = true
      if (es) es.close()
      stopFallbackPoll()
    }
  }, [])

  // 状态与队列同步：串行互斥 + 失败指数退避（最大 30s）+ 窗口隐藏降频/挂起
  useEffect(() => {
    let cancelled = false
    let timer = null

    const scheduleNext = () => {
      if (cancelled) return
      const failures = queueBackoffRef.current
      let delay
      if (document.visibilityState === 'hidden') {
        delay = isRunningRef.current ? 10000 : 30000
      } else {
        const base = isRunningRef.current ? 2000 : 6000
        delay = failures > 0 ? Math.min(30000, 2000 * Math.pow(2, failures - 1)) : base
      }
      timer = setTimeout(async () => {
        if (cancelled) return
        if (document.visibilityState === 'visible' || isRunningRef.current) {
          await refreshQueueAndStatus()
        }
        scheduleNext()
      }, delay)
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        queueBackoffRef.current = 0
        if (timer) clearTimeout(timer)
        refreshQueueAndStatus().finally(scheduleNext)
      }
    }

    scheduleNext()
    window.addEventListener('scu-grab-refresh', refreshQueueAndStatus)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      window.removeEventListener('scu-grab-refresh', refreshQueueAndStatus)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [isRunning, refreshQueueAndStatus])

  useEffect(() => {
    if (autoScroll && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight
    }
  }, [logs, autoScroll])

  // 定时开抢倒计时
  useEffect(() => {
    if (!isScheduled || !scheduledTime) {
      setCountdownText('')
      return
    }
    const update = () => {
      const target = parseScheduledTarget(scheduledTime)
      if (!target) {
        setCountdownText('待命中')
        return
      }
      const diff = Math.max(0, Math.floor((target.getTime() - Date.now()) / 1000))
      if (diff === 0) {
        setCountdownText('出击时刻到达')
      } else {
        const hh = String(Math.floor(diff / 3600)).padStart(2, '0')
        const mm = String(Math.floor((diff % 3600) / 60)).padStart(2, '0')
        const ss = String(diff % 60).padStart(2, '0')
        setCountdownText(`${hh}:${mm}:${ss}`)
      }
    }
    update()
    const t = setInterval(update, 1000)
    return () => clearInterval(t)
  }, [isScheduled, scheduledTime])

  const primaryCampus = useMemo(() => detectPrimaryCampus(selectedData?.courses), [selectedData])
  const groupSummary = useMemo(() => summarizeGrabGroups(tasks), [tasks])

  // 预计算每条检索结果与已选课表的时间冲突情况
  const searchConflictMap = useMemo(() => {
    const map = new Map()
    const selectedCourses = selectedData?.courses || []
    for (const c of searchResults) {
      map.set(c.kcId, analyzeCourseConflict(c, selectedCourses, 'ALL'))
    }
    return map
  }, [searchResults, selectedData])

  const currentPhaseMeta = useMemo(() => getGrabPhaseMeta(phases, selectedPhase), [phases, selectedPhase])
  const canBrowseAll = Boolean(currentPhaseMeta?.allowEmptySearch)

  const filterOptions = useMemo(
    () => summarizeCourseFilterOptions(searchResults, selectedPhase),
    [searchResults, selectedPhase]
  )
  const filteredSearchResults = useMemo(
    () =>
      filterSearchCourses(searchResults, {
        properties: selectedProperties,
        category: selectedLocalCategory,
        phase: selectedPhase,
      }),
    [searchResults, selectedProperties, selectedLocalCategory, selectedPhase]
  )
  const hasActiveLocalFilter = selectedProperties.length > 0 || Boolean(selectedLocalCategory)

  const handleResetLocalFilters = () => {
    setSelectedProperties([])
    setSelectedLocalCategory('')
    setVisibleResultCount(80)
  }

  const handleTogglePropertyFilter = (value) => {
    setSelectedProperties((prev) => togglePropertyFilterSelection(prev, value))
    setVisibleResultCount(80)
  }

  const handleLocalCategoryFilterChange = (value) => {
    setSelectedLocalCategory(value)
    setVisibleResultCount(80)
  }

  const handlePhaseChange = (nextPhase) => {
    userChangedPhaseRef.current = true
    selectedPhaseRef.current = nextPhase
    setSelectedPhase(nextPhase)
    selectedServerCategoryRef.current = ''
    setSelectedServerCategory('')
    setServerCategories([])
    setSelectedProperties([])
    setSelectedLocalCategory('')
    fetchPhaseCategories(nextPhase)
    if (scheduleSourceRef.current !== 'schedule') {
      fetchSelectedSchedule(scheduleSourceRef.current, nextPhase, true)
    }
    if (canPhaseBrowseAll(phasesRef.current, nextPhase) && autoLoadOnPhaseSwitchRef.current) {
      keywordRef.current = ''
      setKeyword('')
      setSearchResults([])
      setHoveredCourse(null)
      setVisibleResultCount(80)
      runSearch(nextPhase, '', { autoTriggered: true, categoryCodeOverride: '' })
    } else {
      searchReqSeqRef.current += 1
      setSearching(false)
      setSearchResults([])
      setSearchMsg('')
      setHoveredCourse(null)
      setVisibleResultCount(80)
    }
  }

  const handleServerCategoryChange = (nextCode) => {
    const cleanCode = String(nextCode || '').trim()
    selectedServerCategoryRef.current = cleanCode
    setSelectedServerCategory(cleanCode)
    setSelectedProperties([])
    setSelectedLocalCategory('')
    setHoveredCourse(null)
    setVisibleResultCount(80)
    if (cleanCode) {
      runSearch(selectedPhaseRef.current, keywordRef.current, {
        autoTriggered: false,
        categoryCodeOverride: cleanCode,
      })
      return
    }
    // 切回「全部课程类别」：可留空浏览的阶段或关键词非空时自动刷新，自由选课空词时不发空请求
    if (canPhaseBrowseAll(phasesRef.current, selectedPhaseRef.current) || keywordRef.current.trim()) {
      runSearch(selectedPhaseRef.current, keywordRef.current, {
        autoTriggered: true,
        categoryCodeOverride: '',
      })
    }
  }

  const handleToggleAutoLoad = (checked) => {
    autoLoadOnPhaseSwitchRef.current = checked
    setAutoLoadOnPhaseSwitch(checked)
    writeAutoLoadPhasePref(checked)
    if (checked && canPhaseBrowseAll(phasesRef.current, selectedPhaseRef.current) && searchResults.length === 0 && !searching) {
      runSearch(selectedPhaseRef.current, keywordRef.current, { autoTriggered: true })
    }
  }

  const handleChangeDataSource = (nextSource) => {
    userChangedSourceRef.current = true
    scheduleSourceRef.current = nextSource
    setScheduleSource(nextSource)
    fetchSelectedSchedule(nextSource, selectedPhaseRef.current, false)
  }

  const handleSearch = () => {
    runSearch(selectedPhaseRef.current, keywordRef.current, { autoTriggered: false })
  }

  const handleAddTask = async (course) => {
    try {
      const resp = await apiFetch('/api/grab/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          courseId: course.courseId,
          seqNo: course.seqNo,
          name: course.name,
          teacher: course.teacher || '',
          seatsFree: course.seatsFree ?? 0,
          capacity: course.capacity ?? 0,
          classroom: course.classroom || '',
          planId: course.planId || '',
          schedule: course.schedule || '',
          credit: course.credit || 0,
          campus: course.campus || '',
          courseCategory: resolveCourseCategory(course),
          courseCategoryCode: course.courseCategoryCode || '',
          courseProperty: resolveCourseProperty(course, selectedPhaseRef.current),
          restriction: course.restriction || '',
          schedules: course.schedules || [],
          raw: course.raw || {},
        }),
      })
      const d = await safeReadJson(resp, {})
      if (!resp.ok) throw new Error(d.detail || d.message || '添加任务失败')
      if (d.alreadySucceededSameCourse) {
        toast.warning(d.notice || d.message || '同课程号课程已抢中，本次新课保持独立加入')
      } else if (d.autoGrouped) {
        toast.success(d.notice || d.message || '已自动归入选课组')
      } else {
        toast.success(d.message || '已加入抢课队列')
      }
      await refreshQueueAndStatus()
    } catch (e) {
      toast.error(e.message || '添加任务失败')
    }
  }

  const handleChangeTaskGroup = async (kcId, rawValue) => {
    try {
      const payload = rawValue === '__new__'
        ? { createNew: true }
        : { groupId: Number(rawValue) }
      const resp = await apiFetch(`/api/grab/tasks/${encodeURIComponent(kcId)}/group`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const d = await safeReadJson(resp, {})
      if (!resp.ok) {
        if (resp.status === 404 && String(d.detail || '').trim() === 'Not Found') {
          throw new Error('本地后端服务尚未重启更新，请重启后端或重新打开应用后再试')
        }
        throw new Error(d.detail || d.message || '调整选课组失败')
      }
      toast.success(d.message || '选课组已更新')
      await refreshQueueAndStatus()
    } catch (e) {
      toast.error(e.message || '调整选课组失败')
    }
  }

  const handleDirectAdd = async () => {
    const cId = directCourseId.trim()
    const seq = directSeqNo.trim()
    if (!cId || !seq) {
      toast.warning('请同时输入课程号与课序号')
      return
    }
    await handleAddTask({ courseId: cId, seqNo: seq, name: `直添课程_${cId}_${seq}`, seatsFree: 0 })
    setDirectCourseId('')
    setDirectSeqNo('')
  }

  const handleRemoveTask = async (kcId) => {
    try {
      const resp = await apiFetch(`/api/grab/tasks/${encodeURIComponent(kcId)}`, { method: 'DELETE' })
      if (resp.ok) {
        toast.info('已移出抢课队列')
        await refreshQueueAndStatus()
      } else {
        const d = await resp.json().catch(() => ({}))
        toast.error(d.detail || '移除任务失败')
      }
    } catch (e) {
      toast.error(e.message || '移除任务失败')
    }
  }

  const handleRequeueTask = async (kcId) => {
    try {
      const resp = await apiFetch(`/api/grab/tasks/${encodeURIComponent(kcId)}/requeue`, { method: 'POST' })
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(d.detail || '重新排队失败')
      toast.success(d.message || '已重新放回抢课队列')
      await refreshQueueAndStatus()
    } catch (e) {
      toast.error(e.message || '重新排队失败')
    }
  }

  const handleMoveTask = async (idx, delta) => {
    const target = idx + delta
    if (target < 0 || target >= tasks.length) return
    const next = [...tasks]
    ;[next[idx], next[target]] = [next[target], next[idx]]
    reorderingRef.current = true
    setTasks(next)
    try {
      await apiFetch('/api/grab/tasks/reorder', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedKcIds: next.map((t) => t.kcId) }),
      })
    } catch {}
    finally {
      setTimeout(() => {
        reorderingRef.current = false
      }, 400)
    }
  }

  const handleClearTasks = async () => {
    try {
      const resp = await apiFetch('/api/grab/tasks/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ onlyFinished: false }),
      })
      if (resp.ok) {
        toast.info('抢课队列已清空')
        await refreshQueueAndStatus()
      }
    } catch (e) {
      toast.error(e.message || '清空队列失败')
    }
  }

  const handleStartGrab = async () => {
    if (!tasks.length) {
      toast.warning('抢课队列为空，请先添加目标课程')
      return
    }
    setActionLoading(true)
    try {
      await apiFetch('/api/grab/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: selectedPhaseRef.current,
          sleepTime,
          sleepJitter,
          maxFailures,
          ignoreSeatsLimit,
        }),
      })
      const resp = await apiFetch('/api/grab/start', { method: 'POST' })
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(d.detail || d.message || '启动失败')
      setIsRunning(true)
      toast.success(d.message || '抢课引擎已在后台启动')
      await refreshQueueAndStatus()
    } catch (e) {
      toast.error(e.message || '启动抢课失败')
    } finally {
      setActionLoading(false)
    }
  }

  const handleStopGrab = async () => {
    setActionLoading(true)
    try {
      const resp = await apiFetch('/api/grab/stop', { method: 'POST' })
      const d = await resp.json().catch(() => ({}))
      if (resp.ok) {
        setIsRunning(false)
        toast.info(d.message || '已停止抢课引擎')
        await refreshQueueAndStatus()
      } else {
        toast.error(d.detail || '停止失败')
      }
    } catch (e) {
      toast.error(e.message || '停止失败')
    } finally {
      setActionLoading(false)
    }
  }

  const handleSetSchedule = async () => {
    if (!scheduledTime.trim()) {
      toast.warning('请输入目标开抢时间（如 13:00:00）')
      return
    }
    setActionLoading(true)
    try {
      await apiFetch('/api/grab/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phase: selectedPhaseRef.current,
          sleepTime,
          sleepJitter,
          maxFailures,
          ignoreSeatsLimit,
        }),
      })
      const resp = await apiFetch('/api/grab/scheduled', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scheduledTime: scheduledTime.trim() }),
      })
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) {
        toast.error(d.detail || d.message || '设置定时失败')
        return
      }
      setIsScheduled(true)
      toast.success(d.message || '已开启定时抢课待命')
      await refreshQueueAndStatus()
    } catch (e) {
      toast.error(e.message || '设置定时失败')
    } finally {
      setActionLoading(false)
    }
  }

  const handleCancelSchedule = async () => {
    try {
      await apiFetch('/api/grab/scheduled', { method: 'DELETE' })
      setIsScheduled(false)
      setCountdownText('')
      toast.info('已取消定时开抢计划')
      await refreshQueueAndStatus()
    } catch (e) {
      toast.error(e.message || '取消定时失败')
    }
  }

  const queuedKcIds = new Set(tasks.map((t) => t.kcId))

  return (
    <div className="scu-fade-in">
      {/* 顶部控制栏 */}
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <CrosshairIcon size={16} style={{ color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))' }} />
          <span style={{ fontSize: 15, fontWeight: 650 }}>智能选课与抢课引擎</span>
          <span
            className={`scu-badge ${isRunning ? 'scu-badge--green' : isScheduled ? 'scu-badge--amber' : ''}`}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                cornerShape: 'round',
                background: isRunning
                  ? 'var(--dsw-alias-state-success-primary, var(--scu-green))'
                  : isScheduled
                    ? 'var(--dsw-alias-state-warn-primary, var(--scu-amber))'
                    : 'var(--dsw-alias-state-idle-primary, var(--scu-text-sub))',
              }}
            />
            {isRunning ? (isScheduled ? '定时待命中' : '轮询运行中') : '空闲待命'}
          </span>
          {ignoreSeatsLimit && (
            <span className="scu-badge scu-badge--amber" title="课余量 ≤ 0 时仍会提交选课请求，适用于预选抽签阶段">
              抽签模式
            </span>
          )}
          <span className="scu-badge scu-num">
            尝试 {stats.totalAttempts} · 已抢中 {stats.successCount} · 待抢 {stats.waitingCount + stats.grabbingCount}
          </span>
          {isRunning && stats.duration && stats.duration !== '--:--:--' && (
            <span className="scu-badge scu-num">
              <ClockIcon size={11} /> {stats.duration}
            </span>
          )}
        </div>

        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={() => setShowSettings(true)}>
            <SettingsIcon size={13} /> 频率参数 ({sleepTime}s)
          </button>
          {isRunning ? (
            <button type="button" className="scu-btn scu-btn--danger" disabled={actionLoading} onClick={handleStopGrab}>
              <SquareStopIcon size={13} /> 停止抢课
            </button>
          ) : (
            <button type="button" className="scu-btn scu-btn--primary" disabled={actionLoading} onClick={handleStartGrab}>
              <PlayIcon size={13} /> 启动抢课
            </button>
          )}
        </div>
      </div>

      {/* 左右联动主区域：左侧选课搜索与检索结果 + 右侧实时选课结果课表与悬停冲突高亮 */}
      <div className="scu-grab-workspace" style={{ marginBottom: 16 }}>
        {/* 左栏：搜索、直添、定时与固定高度检索结果 */}
        <div className="scu-grab-left-col">
          <div className="scu-card scu-grab-search-card">
            <div className="scu-grab-search-row">
              <select
                className="scu-select"
                value={selectedPhase}
                onChange={(e) => handlePhaseChange(e.target.value)}
              >
                {phases.map((p) => (
                  <option key={p.id} value={p.id}>{p.name || p.label}</option>
                ))}
              </select>
              <div style={{ minWidth: 0, position: 'relative' }}>
                <SearchIcon
                  size={13}
                  style={{
                    position: 'absolute',
                    left: 11,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                    pointerEvents: 'none',
                  }}
                />
                <input
                  className="scu-input"
                  style={{ paddingLeft: 32, width: '100%' }}
                  placeholder={canBrowseAll ? `留空浏览全部${currentPhaseMeta?.name || ''}，或输入课名/课号筛选...` : '输入课程名称或课程号检索...'}
                  value={keyword}
                  onChange={(e) => {
                    keywordRef.current = e.target.value
                    setKeyword(e.target.value)
                  }}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
                />
              </div>
              <button
                type="button"
                className="scu-btn scu-btn--accent"
                style={{ width: '100%', padding: '0 8px' }}
                onClick={handleSearch}
                disabled={searching}
              >
                {searching ? '检索中...' : (canBrowseAll && !keyword.trim() && !selectedServerCategory ? '浏览全部' : '检索课程')}
              </button>
            </div>

            <div className="scu-grab-cat-row">
              <span className="scu-grab-cat-label">课程类别</span>
              <select
                className="scu-select scu-grab-cat-select"
                value={selectedServerCategory}
                onChange={(e) => handleServerCategoryChange(e.target.value)}
                disabled={categoriesLoading && serverCategories.length === 0}
                title={
                  serverCategories.length > 0
                    ? '选择教务官方课程类别直接按类别检索（切换立即触发）'
                    : (categoriesLoading ? '正在从教务选课页读取课程类别...' : '当前选课页未返回可选类别列表（可能非开放期或旧后端未重启），仍可检索后使用结果筛选')
                }
              >
                <option value="">
                  {categoriesLoading && serverCategories.length === 0 ? '加载课程类别中...' : '全部课程类别'}
                </option>
                {serverCategories.map((cat) => (
                  <option key={cat.code} value={cat.code}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
                fontSize: 11.5,
                color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
              }}
            >
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  cursor: 'pointer',
                  userSelect: 'none',
                }}
                title="开启后，切换到「方案选课 / 系任选课 / 校任选课」时会自动清空关键词并尝试获取该组别下的全部课程"
              >
                <input
                  type="checkbox"
                  checked={autoLoadOnPhaseSwitch}
                  onChange={(e) => handleToggleAutoLoad(e.target.checked)}
                />
                <span>切换组别自动获取全部课程</span>
              </label>
              <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))' }}>
                {canBrowseAll ? '当前组别可留空直接浏览全部' : '自由选课可输入关键词或选类别'}
              </span>
            </div>

            <div className="scu-grab-subtools">
              <div className="scu-grab-tool-line">
                <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', whiteSpace: 'nowrap' }}>
                  直添：
                </span>
                <div style={{ display: 'grid', gridTemplateColumns: '1.35fr 1fr', gap: 6, minWidth: 0 }}>
                  <input
                    className="scu-input scu-num"
                    style={{ padding: '0 10px', width: '100%' }}
                    placeholder="课程号"
                    value={directCourseId}
                    onChange={(e) => setDirectCourseId(e.target.value)}
                  />
                  <input
                    className="scu-input scu-num"
                    style={{ padding: '0 10px', width: '100%' }}
                    placeholder="课序号"
                    value={directSeqNo}
                    onChange={(e) => setDirectSeqNo(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') handleDirectAdd() }}
                  />
                </div>
                <button
                  type="button"
                  className="scu-btn scu-btn--sm"
                  style={{ width: '100%', padding: '0 8px' }}
                  onClick={handleDirectAdd}
                >
                  <PlusIcon size={12} /> 加入队列
                </button>
              </div>

              <div className="scu-grab-tool-line">
                <span
                  style={{
                    fontSize: 12,
                    color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    whiteSpace: 'nowrap',
                  }}
                >
                  <ClockIcon size={12} /> 定时
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <input
                    className="scu-input scu-num"
                    style={{ padding: '0 10px', flex: 1, minWidth: 0 }}
                    placeholder="开抢时间如 13:00:00"
                    value={scheduledTime}
                    onChange={(e) => setScheduledTime(e.target.value)}
                    disabled={isScheduled}
                  />
                  {isScheduled && countdownText && (
                    <span className="scu-badge scu-badge--amber scu-num" style={{ flexShrink: 0 }}>
                      {countdownText}
                    </span>
                  )}
                </div>
                {isScheduled ? (
                  <button
                    type="button"
                    className="scu-btn scu-btn--danger scu-btn--sm"
                    style={{ width: '100%', padding: '0 8px' }}
                    onClick={handleCancelSchedule}
                  >
                    取消定时
                  </button>
                ) : (
                  <button
                    type="button"
                    className="scu-btn scu-btn--sm"
                    style={{ width: '100%', padding: '0 8px' }}
                    disabled={actionLoading}
                    onClick={handleSetSchedule}
                  >
                    定时开抢
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* 检索结果卡片：始终占位，高度与右侧课表齐平 */}
          <div className="scu-card scu-grab-panel scu-grab-results-card">
            <div className="scu-grab-panel-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, overflow: 'hidden' }}>
                <span className="scu-section-title" style={{ margin: 0, flexShrink: 0 }}>检索结果</span>
                <span className="scu-badge scu-num" style={{ flexShrink: 0 }}>
                  {hasActiveLocalFilter
                    ? `${filteredSearchResults.length}/${searchResults.length} 门`
                    : `${searchResults.length} 门`}
                </span>
                <span className="scu-grab-clamp-1" style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>
                  悬停可在右侧课表预览冲突
                </span>
              </div>
              {searchResults.length > 0 && (
                <button
                  type="button"
                  className="scu-btn scu-btn--ghost scu-btn--sm"
                  style={{ flexShrink: 0 }}
                  onClick={() => {
                    setSearchResults([])
                    setSearchMsg('')
                    setHoveredCourse(null)
                    setSelectedProperties([])
                    setSelectedLocalCategory('')
                    setVisibleResultCount(80)
                  }}
                >
                  <XIcon size={12} /> 清空结果
                </button>
              )}
            </div>

            {searchResults.length > 0 && (
              <div className="scu-grab-filter-bar" aria-label="课程属性与课程类别筛选">
                <div className="scu-grab-filter-chips">
                  <button
                    type="button"
                    className={`scu-grab-filter-chip${selectedProperties.length === 0 ? ' is-active' : ''}`}
                    onClick={() => handleTogglePropertyFilter('')}
                  >
                    全部 <span className="scu-num">{searchResults.length}</span>
                  </button>
                  {filterOptions.propertyOptions.map((opt) => {
                    const active = selectedProperties.includes(opt.value)
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        className={`scu-grab-filter-chip${active ? ' is-active' : ''}`}
                        aria-pressed={active}
                        onClick={() => handleTogglePropertyFilter(opt.value)}
                      >
                        {opt.label} <span className="scu-num">{opt.count}</span>
                      </button>
                    )
                  })}
                </div>
                <div className="scu-grab-filter-right">
                  <select
                    className="scu-select scu-grab-filter-select"
                    value={selectedLocalCategory}
                    onChange={(e) => handleLocalCategoryFilterChange(e.target.value)}
                    aria-label="按课程类别筛选结果"
                  >
                    <option value="">全部类别 ({searchResults.length})</option>
                    {filterOptions.categoryOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} ({opt.count})
                      </option>
                    ))}
                  </select>
                  {hasActiveLocalFilter && (
                    <button
                      type="button"
                      className="scu-btn scu-btn--ghost scu-btn--sm"
                      style={{ height: 26, padding: '0 7px', fontSize: 11, flexShrink: 0 }}
                      onClick={handleResetLocalFilters}
                    >
                      重置
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="scu-grab-panel-body">
              {searchResults.length === 0 ? (
                <div
                  style={{
                    height: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    textAlign: 'center',
                    padding: '24px 18px',
                    fontSize: 12,
                    color: 'var(--scu-text-sub)',
                    boxSizing: 'border-box',
                    lineHeight: 1.6,
                  }}
                >
                  {searchMsg || (
                    canBrowseAll
                      ? `当前为「${currentPhaseMeta?.name || ''}」，可留空直接点击“浏览全部”（或勾选上方自动获取）查看该组别全部课程；悬停任意课程即可在右侧课表预览冲突。`
                      : '输入课程名称/课程号，或选择上方「课程类别」直接检索；悬停任意课程即可在右侧课表预览冲突。'
                  )}
                </div>
              ) : filteredSearchResults.length === 0 ? (
                <div
                  style={{
                    height: '100%',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 10,
                    textAlign: 'center',
                    padding: '24px 18px',
                    fontSize: 12,
                    color: 'var(--scu-text-sub)',
                    boxSizing: 'border-box',
                  }}
                >
                  <span>当前属性/类别筛选条件下无匹配课程（共检索到 {searchResults.length} 门）</span>
                  <button
                    type="button"
                    className="scu-btn scu-btn--sm"
                    onClick={handleResetLocalFilters}
                  >
                    清除筛选
                  </button>
                </div>
              ) : (
                <div className="scu-list">
                  {filteredSearchResults.slice(0, visibleResultCount).map((c) => {
                    const alreadyQueued = queuedKcIds.has(c.kcId)
                    const conflict = searchConflictMap.get(c.kcId)
                    const isHovered = hoveredCourse?.kcId === c.kcId || pinnedCourse?.kcId === c.kcId
                    const isPinned = pinnedCourse?.kcId === c.kcId
                    const cCampus = getCourseCampus(c)
                    const campusMeta = getCampusBadgeMeta(cCampus, primaryCampus)
                    const fullLoc = getCourseFullLocation(c)
                    const cProp = resolveCourseProperty(c, selectedPhase)
                    const cPropBadgeClass = getCoursePropertyBadgeClass(cProp)
                    const cCat = resolveCourseCategory(c)
                    const conflictTooltip = conflict?.hasConflict
                      ? conflict.conflicts
                          .map((x) => `与《${x.existingCourse?.name || '已选课'}》第${x.overlapStart}-${x.overlapEnd}节冲突`)
                          .join('；')
                      : ''

                    return (
                      <div
                        key={c.kcId}
                        className={`scu-list-row scu-grab-result-row ${isHovered ? 'is-hovered' : ''} ${conflict?.hasConflict ? 'is-conflict' : ''}`}
                        onMouseEnter={() => setHoveredCourse(c)}
                        onMouseLeave={() => setHoveredCourse((prev) => (prev?.kcId === c.kcId ? null : prev))}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <strong style={{ fontSize: 13 }}>{c.name}</strong>
                            <span className="scu-num" style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                              {c.displayId}
                            </span>
                            {cProp && (
                              <span
                                className={`scu-badge ${cPropBadgeClass}`}
                                title={`课程属性：${cProp}`}
                              >
                                {cProp}
                              </span>
                            )}
                            {cCat && (
                              <span
                                className="scu-badge scu-grab-cat-badge"
                                title={`课程类别：${cCat}`}
                              >
                                {cCat}
                              </span>
                            )}
                            {campusMeta && (
                              <span
                                className={`scu-badge ${campusMeta.badgeClass}`}
                                title={campusMeta.isCrossCampus ? `注意：该课程位于${cCampus}校区，与主校区(${primaryCampus})不同` : `${cCampus}校区`}
                              >
                                {campusMeta.label}
                              </span>
                            )}
                            {c.seatsFree > 0 ? (
                              <span className="scu-badge scu-num scu-badge--green">
                                余 {c.seatsFree}/{c.capacity}
                              </span>
                            ) : c.seatsFree < 0 ? (
                              ignoreSeatsLimit ? (
                                <span className="scu-badge scu-num scu-badge--amber" title="预选抽签超选池状态（已开启预选/抽签模式，将直接提交）">
                                  超选抽签 ({c.seatsFree}/{c.capacity})
                                </span>
                              ) : (
                                <span className="scu-badge scu-num scu-badge--amber" title="课余量为负：正式抢课模式不会自动提交，如需预选抽签请在频率参数中勾选“预选 / 抽签模式”">
                                  余 {c.seatsFree}/{c.capacity}
                                </span>
                              )
                            ) : (
                              <span className="scu-badge scu-num scu-badge--amber">
                                余 0/{c.capacity}
                              </span>
                            )}
                            {conflict?.isAlreadySelected ? (
                              <span className="scu-badge scu-badge--green">已选</span>
                            ) : conflict?.hasConflict ? (
                              <span className="scu-badge scu-badge--red" title={conflictTooltip}>
                                时间冲突
                              </span>
                            ) : conflict?.hasSameSlotDiffWeek?.length > 0 ? (
                              <span className="scu-badge scu-badge--amber">同节不同周</span>
                            ) : null}
                            {alreadyQueued && <span className="scu-badge scu-badge--blue">已在队列</span>}
                          </div>
                          <div
                            className="scu-num scu-grab-clamp-1"
                            title={`${c.teacher || '未知教师'} · ${c.credit} 学分 · ${c.schedule || '时间待定'}${fullLoc ? ` · ${fullLoc}` : ''}`}
                            style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', marginTop: 4 }}
                          >
                            {c.teacher || '未知教师'} · {c.credit} 学分 · {c.schedule || '时间待定'}
                            {fullLoc ? ` · ${fullLoc}` : ''}
                          </div>
                          {c.restriction && (
                            <div
                              className="scu-grab-clamp-1"
                              title={c.restriction}
                              style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))', marginTop: 2 }}
                            >
                              选课限制：{c.restriction}
                            </div>
                          )}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                          <button
                            type="button"
                            className={`scu-btn scu-btn--sm ${isPinned ? 'scu-btn--accent' : 'scu-btn--ghost'}`}
                            style={{ padding: '4px 7px' }}
                            title={isPinned ? '取消锁定课表预览' : '在右侧课表锁定预览'}
                            onClick={() => setPinnedCourse((prev) => (prev?.kcId === c.kcId ? null : c))}
                          >
                            <CalendarIcon size={12} />
                          </button>
                          <button
                            type="button"
                            className={`scu-btn scu-btn--sm ${alreadyQueued ? 'scu-btn--ghost' : ''}`}
                            onClick={() => handleAddTask(c)}
                          >
                            <PlusIcon size={12} /> {alreadyQueued ? '再次加入' : '加入队列'}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                  {filteredSearchResults.length > visibleResultCount && (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 8,
                        padding: '10px 12px',
                        borderTop: '1px solid var(--scu-border-subtle)',
                      }}
                    >
                      <button
                        type="button"
                        className="scu-btn scu-btn--sm"
                        onClick={() => setVisibleResultCount((prev) => prev + 80)}
                      >
                        加载更多 (+80)（剩余 {filteredSearchResults.length - visibleResultCount} 门）
                      </button>
                      <button
                        type="button"
                        className="scu-btn scu-btn--ghost scu-btn--sm"
                        onClick={() => setVisibleResultCount(filteredSearchResults.length)}
                      >
                        全部展开
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 右栏：实时选课结果课表与冲突预览 */}
        <GrabSchedulePreview
          selectedData={selectedData}
          loading={selectedLoading}
          error={selectedError}
          hoveredCourse={hoveredCourse}
          pinnedCourse={pinnedCourse}
          onClearPin={() => setPinnedCourse(null)}
          onRefresh={() => fetchSelectedSchedule(scheduleSource, selectedPhase, false)}
          dataSource={scheduleSource}
          onChangeDataSource={handleChangeDataSource}
        />
      </div>

      {/* 下方双栏主工作区：待抢队列 + 实时日志终端（严格等宽等高对齐） */}
      <div className="scu-grab-bottom-grid">
        {/* 目标抢课队列 */}
        <div className="scu-card scu-grab-panel scu-grab-bottom-panel">
          <div className="scu-grab-panel-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="scu-section-title" style={{ margin: 0 }}>目标抢课队列</span>
              <span className="scu-badge scu-num">{tasks.length}</span>
              {groupSummary.activeGroupCount > 0 && (
                <span
                  className="scu-badge scu-badge--blue scu-num"
                  title="同选课组内任意一门抢中后，组内其余课程自动结束"
                >
                  {groupSummary.activeGroupCount} 个多选一组
                </span>
              )}
            </div>
            {tasks.length > 0 && (
              <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={handleClearTasks}>
                清空队列
              </button>
            )}
          </div>

          <div className="scu-grab-panel-body">
            {tasks.length === 0 ? (
              <div
                style={{
                  height: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  textAlign: 'center',
                  padding: '24px 16px',
                  fontSize: 12,
                  color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                  boxSizing: 'border-box',
                }}
              >
                暂未添加抢课任务，请从上方检索课程或输入课程号直添
              </div>
            ) : (
              <div className="scu-list">
                {tasks.map((t, idx) => {
                  const statusMeta = getTaskStatusMeta(t)
                  const catLabel = t.errorCategory ? ERROR_CATEGORY_LABELS[t.errorCategory] : ''
                  const canRequeue = t.status === 'CANCELLED' || t.status === 'FAILED'
                  const gid = Number(t.groupId || 0)
                  const groupInfo = gid > 0 ? groupSummary.groupMap.get(gid) : null
                  const toneIdx = getGroupToneIndex(gid)
                  const isGroupLocked = Boolean(groupInfo?.isCompleted)
                  const isSelfSuccess = t.status === 'SUCCESS'
                  const groupOptions = buildGroupSelectOptions(t, groupSummary)
                  const requeueBlockedByGroup = canRequeue && isGroupLocked && !isSelfSuccess
                  const tCampus = getCourseCampus(t.course)
                  const tCampusMeta = getCampusBadgeMeta(tCampus, primaryCampus)
                  const tFullLoc = getCourseFullLocation(t.course)
                  const tProp = resolveCourseProperty(t.course)
                  const tPropBadgeClass = getCoursePropertyBadgeClass(tProp)
                  const tCat = resolveCourseCategory(t.course)
                  const groupSelectTitle = isSelfSuccess
                    ? '已抢中课程不可修改选课组'
                    : isGroupLocked
                      ? `选课组 ${gid} 已有课程抢中并已结束；可将本课移出该组以恢复待抢`
                      : gid > 0
                        ? `选课组 ${gid}（多选一：同组任一门抢中其余自动结束）`
                        : '点击切换选课组（同组多选一，任一门抢中其余自动结束）'
                  return (
                    <div
                      key={t.kcId}
                      className={`scu-list-row scu-grab-task-row${gid > 0 ? ` scu-grab-task-row--grouped scu-group-tone-${toneIdx}` : ''}`}
                      onMouseEnter={() => t.course && setHoveredCourse(t.course)}
                      onMouseLeave={() => setHoveredCourse((prev) => (prev?.kcId === t.kcId ? null : prev))}
                    >
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0, flex: 1 }}>
                        <span
                          className="scu-num"
                          style={{
                            width: 22,
                            height: 22,
                            borderRadius: '50%',
                            cornerShape: 'round',
                            background: 'var(--dsw-alias-bg-module-platform, var(--scu-surface-sub))',
                            color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                            fontSize: 11,
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                            marginTop: 1,
                          }}
                        >
                          {idx + 1}
                        </span>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 13, fontWeight: 600 }}>{t.course?.name || '未命名课程'}</span>
                            <span className="scu-num" style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                              {t.course?.displayId}
                            </span>
                            {tProp && (
                              <span
                                className={`scu-badge ${tPropBadgeClass}`}
                                title={`课程属性：${tProp}`}
                              >
                                {tProp}
                              </span>
                            )}
                            {tCat && (
                              <span
                                className="scu-badge scu-grab-cat-badge"
                                title={`课程类别：${tCat}`}
                              >
                                {tCat}
                              </span>
                            )}
                            <select
                              className={`scu-group-pill scu-num${gid > 0 ? ` scu-group-pill--${toneIdx}` : ''}${isGroupLocked ? ' is-locked' : ''}`}
                              value={String(gid)}
                              disabled={isSelfSuccess}
                              aria-label="选择选课组"
                              title={groupSelectTitle}
                              onChange={(e) => handleChangeTaskGroup(t.kcId, e.target.value)}
                            >
                              {groupOptions.map((opt) => (
                                <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                            {tCampusMeta && (
                              <span
                                className={`scu-badge ${tCampusMeta.badgeClass}`}
                                title={tCampusMeta.isCrossCampus ? `跨校区提醒：${tCampus}校区（主校区：${primaryCampus}）` : `${tCampus}校区`}
                              >
                                {tCampusMeta.label}
                              </span>
                            )}
                            <span className={`scu-badge ${statusMeta.badgeClass}`}>{statusMeta.label}</span>
                            {(t.autoCancelled || t.errorCategory === 'ACCOUNT_SUBMIT_LIMITED') && catLabel && (
                              <span
                                className={`scu-badge ${t.errorCategory === 'ACCOUNT_SUBMIT_LIMITED' ? 'scu-badge--red' : 'scu-badge--amber'}`}
                              >
                                {catLabel}
                              </span>
                            )}
                          </div>
                          {(t.course?.schedule || tFullLoc) && (
                            <div
                              className="scu-num scu-grab-clamp-1"
                              title={[t.course?.schedule, tFullLoc].filter(Boolean).join(' · ')}
                              style={{
                                fontSize: 11,
                                color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                                marginTop: 3,
                              }}
                            >
                              {[t.course?.schedule, tFullLoc].filter(Boolean).join(' · ')}
                            </div>
                          )}
                          <div
                            className="scu-num"
                            style={{
                              fontSize: 11,
                              color: (t.autoCancelled || t.errorCategory === 'ACCOUNT_SUBMIT_LIMITED')
                                ? 'var(--dsw-alias-state-error-primary, var(--scu-red))'
                                : t.groupCompleted
                                  ? 'var(--dsw-alias-state-success-primary, var(--scu-green))'
                                  : 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                              marginTop: 3,
                              lineHeight: 1.45,
                              wordBreak: 'break-word',
                            }}
                          >
                            尝试 {t.attempts ?? 0} 次{t.lastMessage ? ` · ${t.lastMessage}` : ''}
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                        {canRequeue && (
                          <button
                            type="button"
                            className="scu-btn scu-btn--ghost scu-btn--sm"
                            style={{ padding: '4px 6px' }}
                            disabled={requeueBlockedByGroup}
                            title={
                              requeueBlockedByGroup
                                ? '所属选课组已有课程抢中，请先将该课移出该组后再重新排队'
                                : '重新放回待抢队列'
                            }
                            aria-label="重新排队"
                            onClick={() => handleRequeueTask(t.kcId)}
                          >
                            <RefreshIcon size={12} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="scu-btn scu-btn--ghost scu-btn--sm"
                          style={{ padding: '4px 6px' }}
                          disabled={idx === 0}
                          aria-label="上移优先级"
                          onClick={() => handleMoveTask(idx, -1)}
                        >
                          <ChevronUpIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="scu-btn scu-btn--ghost scu-btn--sm"
                          style={{ padding: '4px 6px' }}
                          disabled={idx === tasks.length - 1}
                          aria-label="下移优先级"
                          onClick={() => handleMoveTask(idx, 1)}
                        >
                          <ChevronDownIcon size={12} />
                        </button>
                        <button
                          type="button"
                          className="scu-btn scu-btn--danger scu-btn--sm"
                          style={{ padding: '4px 6px' }}
                          aria-label="移除任务"
                          onClick={() => handleRemoveTask(t.kcId)}
                        >
                          <TrashIcon size={12} />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        {/* 实时日志终端 */}
        <div className="scu-card scu-grab-panel scu-grab-bottom-panel">
          <div className="scu-grab-panel-head">
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <TerminalIcon size={14} style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }} />
              <span className="scu-section-title" style={{ margin: 0 }}>实时日志流</span>
              <span
                className={`scu-badge ${streamMode === 'sse' ? 'scu-badge--green' : ''}`}
                style={{ fontSize: 11 }}
              >
                {streamMode === 'sse' ? 'SSE 实时' : streamMode === 'poll' ? '轮询同步' : '连接中'}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <label
                style={{
                  fontSize: 12,
                  color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  cursor: 'pointer',
                }}
              >
                <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
                自动滚屏
              </label>
              <button
                type="button"
                className="scu-btn scu-btn--ghost scu-btn--sm"
                disabled={logs.length === 0}
                onClick={() => setLogs([])}
              >
                清空视图日志
              </button>
            </div>
          </div>

          <div style={{ padding: '10px 14px', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <div
              ref={logContainerRef}
              className="scu-card--flat scu-num"
              style={{
                flex: 1,
                minHeight: 0,
                height: '100%',
                boxSizing: 'border-box',
                overflowY: 'auto',
                borderRadius: 'var(--scu-radius-md)',
                padding: '10px 12px',
                fontSize: 12,
                lineHeight: 1.6,
                fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
              }}
            >
              {logs.length === 0 ? (
                <div style={{ color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))' }}>
                  等待选课引擎事件推送...
                </div>
              ) : (
                logs.map((l, idx) => {
                  const level = String(l.level || 'INFO').toUpperCase()
                  const color = LOG_LEVEL_COLOR[level] || LOG_LEVEL_COLOR.INFO
                  return (
                    <div key={l.id || idx} style={{ wordBreak: 'break-word', color }}>
                      <span style={{ color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))' }}>
                        [{l.time || '--:--:--'}]
                      </span>{' '}
                      <span style={{ fontWeight: level === 'ERROR' || level === 'SUCCESS' ? 600 : 500 }}>
                        [{level}]
                      </span>{' '}
                      <span>{l.message}</span>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        </div>
      </div>

      <Modal open={showSettings} onClose={() => setShowSettings(false)} title="抢课并发与策略参数">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div
            style={{
              padding: '9px 12px',
              borderRadius: 'var(--scu-radius-md)',
              border: '1px solid var(--scu-border-subtle)',
              background: 'var(--scu-surface-sub)',
              fontSize: 12,
              lineHeight: 1.5,
              color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
            }}
          >
            <strong style={{ color: 'var(--dsw-alias-label-primary, var(--scu-text))' }}>防风控保护已默认启用：</strong>
            系统已内置验证码拟人停顿、连错指数退避、上下文复用与「限制提交选课」全局急停保护，不建议将轮询基础间隔设为低于 1.5s。
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              轮询基础间隔（秒，不建议低于 1.5s 以避免触发教务限流）
            </label>
            <input
              type="number"
              step="0.2"
              min="0.5"
              className="scu-input scu-num"
              value={sleepTime}
              onChange={(e) => setSleepTime(Number(e.target.value))}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              随机抖动区间（秒）
            </label>
            <input
              type="number"
              step="0.1"
              min="0"
              className="scu-input scu-num"
              value={sleepJitter}
              onChange={(e) => setSleepJitter(Number(e.target.value))}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              连续临时失败熔断次数（注：时间冲突/院系限制不符等硬性错误会立即自动取消，不消耗此次数）
            </label>
            <input
              type="number"
              step="1"
              min="1"
              max="20"
              className="scu-input scu-num"
              value={maxFailures}
              onChange={(e) => setMaxFailures(Math.max(1, Number(e.target.value) || 5))}
            />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              培养方案计划号 (<code>fajhh</code>，提交选课必填，系统会自动探测)
            </label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input
                type="text"
                className="scu-input scu-num"
                placeholder="如 9182，留空可点击右侧自动探测"
                value={majorId}
                onChange={(e) => setMajorId(e.target.value)}
              />
              <button
                type="button"
                className="scu-btn scu-btn--sm"
                style={{ flexShrink: 0 }}
                disabled={detectingMajorId}
                onClick={async () => {
                  setDetectingMajorId(true)
                  try {
                    const resp = await apiFetch('/api/grab/major-id?refresh=true')
                    if (resp.status === 401) return onRequireLogin()
                    const d = await resp.json().catch(() => ({}))
                    if (d?.majorId) {
                      setMajorId(String(d.majorId))
                      toast.success(`已自动探测方案计划号：${d.majorId}`)
                    } else {
                      toast.warning('未能从选课页自动探测到方案计划号，请确认当前已登录且处于选课开放期')
                    }
                  } catch (e) {
                    toast.error(e.message || '自动探测失败')
                  } finally {
                    setDetectingMajorId(false)
                  }
                }}
              >
                <RefreshIcon size={12} className={detectingMajorId ? 'scu-spin' : ''} />
                {detectingMajorId ? '探测中...' : '自动探测'}
              </button>
            </div>
          </div>
          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: '10px 12px',
              borderRadius: 'var(--scu-radius-md)',
              border: '1px solid var(--scu-border-subtle)',
              background: 'var(--scu-surface-sub)',
              cursor: 'pointer',
              fontSize: 12,
              lineHeight: 1.45,
            }}
          >
            <input
              type="checkbox"
              checked={ignoreSeatsLimit}
              onChange={(e) => setIgnoreSeatsLimit(e.target.checked)}
              style={{ marginTop: 2 }}
            />
            <span>
              <strong>预选 / 抽签模式</strong>（课余量 ≤ 0 时仍尝试提交，适合抽签制预选阶段；补退选阶段建议关闭以避免无效提交）
            </span>
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
            <button type="button" className="scu-btn scu-btn--ghost" onClick={() => setShowSettings(false)} disabled={savingSettings}>
              取消
            </button>
            <button
              type="button"
              className="scu-btn scu-btn--primary"
              disabled={savingSettings}
              onClick={async () => {
                setSavingSettings(true)
                try {
                  const resp = await apiFetch('/api/grab/config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      sleepTime,
                      sleepJitter,
                      maxFailures,
                      majorId: majorId.trim(),
                      ignoreSeatsLimit,
                    }),
                  })
                  if (!resp.ok) {
                    const d = await resp.json().catch(() => ({}))
                    throw new Error(d.detail || '保存配置失败')
                  }
                  setShowSettings(false)
                  toast.success('抢课策略参数已保存')
                } catch (e) {
                  toast.error(e.message || '保存配置失败')
                } finally {
                  setSavingSettings(false)
                }
              }}
            >
              {savingSettings ? '保存中...' : '保存配置'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}
