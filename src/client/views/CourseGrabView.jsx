import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch, getAuthTicket, getServiceUrl } from '../api.js'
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
} from '../icons.jsx'
import { Modal, useToast } from '../components/UiPrimitives.jsx'

const TASK_STATUS_META = {
  WAITING: { label: '待抢', badgeClass: 'scu-badge--blue' },
  GRABBING: { label: '轮询中', badgeClass: 'scu-badge--amber' },
  SUCCESS: { label: '已抢中', badgeClass: 'scu-badge--green' },
  FAILED: { label: '已熔断', badgeClass: 'scu-badge--red' },
  CANCELLED: { label: '已取消', badgeClass: '' },
}

const LOG_LEVEL_COLOR = {
  ERROR: 'var(--dsw-alias-state-error-primary, var(--scu-red))',
  WARNING: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))',
  SUCCESS: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
  DEBUG: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))',
  INFO: 'var(--dsw-alias-label-primary, var(--scu-text))',
}

function getTaskStatusMeta(status) {
  const key = String(status || '').toUpperCase()
  return TASK_STATUS_META[key] || { label: status || '未知', badgeClass: '' }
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

  const [phases, setPhases] = useState([
    { id: 'free', name: '自由选课(补退选)' },
    { id: 'plan', name: '培养方案选课' },
    { id: 'depart', name: '院系课程' },
    { id: 'school', name: '校级公选课' },
  ])
  const [selectedPhase, setSelectedPhase] = useState('free')
  const [keyword, setKeyword] = useState('')
  const [searching, setSearching] = useState(false)
  const [searchResults, setSearchResults] = useState([])
  const [searchMsg, setSearchMsg] = useState('')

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
  const [savingSettings, setSavingSettings] = useState(false)

  const [scheduledTime, setScheduledTime] = useState('')
  const [isScheduled, setIsScheduled] = useState(false)
  const [countdownText, setCountdownText] = useState('')

  const [logs, setLogs] = useState([])
  const [autoScroll, setAutoScroll] = useState(true)
  const [streamMode, setStreamMode] = useState('connecting') // 'sse' | 'poll' | 'connecting'
  const logContainerRef = useRef(null)
  const lastLogIdRef = useRef(0)
  const isRunningRef = useRef(false)

  useEffect(() => {
    isRunningRef.current = isRunning
  }, [isRunning])

  const refreshQueueAndStatus = useCallback(async () => {
    try {
      const [tResp, sResp] = await Promise.all([
        apiFetch('/api/grab/tasks').catch(() => null),
        apiFetch('/api/grab/status').catch(() => null),
      ])
      if (tResp?.ok) {
        const td = await tResp.json()
        if (Array.isArray(td.tasks)) setTasks(td.tasks)
      }
      if (sResp?.ok) {
        const sd = await sResp.json()
        const running = Boolean(sd.isRunning ?? sd.is_running)
        setIsRunning(running)
        setStats({
          duration: sd.duration || sd.elapsedFormatted || '--:--:--',
          totalAttempts: sd.totalAttempts ?? sd.total_attempts ?? 0,
          successCount: sd.successCount ?? sd.success_count ?? 0,
          failedCount: sd.failedCount ?? sd.failed_count ?? 0,
          waitingCount: sd.waitingCount ?? sd.waiting_count ?? 0,
          grabbingCount: sd.grabbingCount ?? sd.grabbing_count ?? 0,
        })
        const scheduledActive = Boolean(sd.isWaiting || sd.isScheduledWaiting || sd.isScheduled || sd.hasScheduled)
        setIsScheduled(scheduledActive)
        if (scheduledActive && sd.scheduledTime) {
          setScheduledTime((prev) => prev || sd.scheduledTime)
        }
      }
    } catch {}
  }, [])

  useEffect(() => {
    let cancelled = false
    async function init() {
      const [pResp, cResp, schResp] = await Promise.all([
        apiFetch('/api/grab/phases').catch(() => null),
        apiFetch('/api/grab/config').catch(() => null),
        apiFetch('/api/grab/scheduled').catch(() => null),
      ])
      if (cancelled) return
      if (pResp?.ok) {
        const pd = await pResp.json()
        if (Array.isArray(pd.phases) && pd.phases.length) setPhases(pd.phases)
        if (pd.currentPhase || pd.current_phase) setSelectedPhase(pd.currentPhase || pd.current_phase)
      }
      if (cResp?.ok) {
        const cd = await cResp.json()
        if (cd.sleepTime !== undefined) setSleepTime(cd.sleepTime)
        if (cd.sleepJitter !== undefined) setSleepJitter(cd.sleepJitter)
      }
      if (schResp?.ok) {
        const sd = await schResp.json()
        if (sd.isWaiting || sd.isScheduled || sd.hasScheduled) {
          setIsScheduled(true)
          if (sd.scheduledTime) setScheduledTime(sd.scheduledTime)
        }
      }
      await refreshQueueAndStatus()
    }
    init()
    return () => { cancelled = true }
  }, [refreshQueueAndStatus])

  // 优先使用短时效 SSE Ticket 建立日志流，异常时平滑降级为增量轮询
  useEffect(() => {
    let es = null
    let pollTimer = null
    let unmounted = false

    const scheduleFallbackPoll = () => {
      if (unmounted) return
      setStreamMode('poll')
      const tick = async () => {
        if (unmounted) return
        try {
          const r = await apiFetch(`/api/grab/logs?since_id=${lastLogIdRef.current}`)
          if (r.ok) {
            const d = await r.json()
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
        if (!unmounted) {
          pollTimer = setTimeout(tick, isRunningRef.current ? 1500 : 4500)
        }
      }
      tick()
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
        const qs = ticket ? `?token=${encodeURIComponent(ticket)}` : ''
        es = new EventSource(`${getServiceUrl()}/api/grab/logs/stream${qs}`)
        es.onopen = () => {
          if (!unmounted) setStreamMode('sse')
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
          if (!pollTimer) scheduleFallbackPoll()
        }
      } catch {
        scheduleFallbackPoll()
      }
    }

    connectSse()

    return () => {
      unmounted = true
      if (es) es.close()
      if (pollTimer) clearTimeout(pollTimer)
    }
  }, [])

  // 状态与队列同步定时器（根据运行状态动态调整刷新节奏）
  useEffect(() => {
    const timer = setInterval(refreshQueueAndStatus, isRunning ? 2000 : 6000)
    window.addEventListener('scu-grab-refresh', refreshQueueAndStatus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('scu-grab-refresh', refreshQueueAndStatus)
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

  const handleSearch = async () => {
    const kw = keyword.trim()
    if (!kw) {
      toast.warning('请输入课程名称或课程号')
      return
    }
    setSearching(true)
    setSearchMsg('')
    try {
      const resp = await apiFetch(`/api/grab/search?keyword=${encodeURIComponent(kw)}&phase=${encodeURIComponent(selectedPhase)}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(d.detail || d.message || '检索课程失败')
      const list = Array.isArray(d.courses) ? d.courses : []
      setSearchResults(list)
      if (!list.length) setSearchMsg('未匹配到符合条件的课程，可尝试更换选课批次或关键词')
    } catch (e) {
      setSearchMsg(e.message)
      toast.error(e.message || '检索课程失败')
    } finally {
      setSearching(false)
    }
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
          courseCategory: course.courseCategory || '',
          restriction: course.restriction || '',
          groupId: 0,
          raw: course.raw || {},
        }),
      })
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(d.detail || d.message || '添加任务失败')
      toast.success(d.message || '已加入抢课队列')
      await refreshQueueAndStatus()
    } catch (e) {
      toast.error(e.message || '添加任务失败')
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

  const handleMoveTask = async (idx, delta) => {
    const target = idx + delta
    if (target < 0 || target >= tasks.length) return
    const next = [...tasks]
    ;[next[idx], next[target]] = [next[target], next[idx]]
    setTasks(next)
    await apiFetch('/api/grab/tasks/reorder', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderedKcIds: next.map((t) => t.kcId) }),
    }).catch(() => {})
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
        body: JSON.stringify({ phase: selectedPhase, sleepTime, sleepJitter }),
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
      // 开启定时后后端会自动拉起引擎进入待命模式，立即同步运行状态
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

      {/* 选课搜索 + 课程号直添 + 定时开抢 */}
      <div className="scu-card" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <select
            className="scu-select"
            style={{ width: 176 }}
            value={selectedPhase}
            onChange={(e) => setSelectedPhase(e.target.value)}
          >
            {phases.map((p) => (
              <option key={p.id} value={p.id}>{p.name || p.label}</option>
            ))}
          </select>
          <div style={{ flex: 1, minWidth: 210, position: 'relative' }}>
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
              style={{ paddingLeft: 32 }}
              placeholder="输入课程名称或课程号检索..."
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
            />
          </div>
          <button type="button" className="scu-btn scu-btn--accent" onClick={handleSearch} disabled={searching}>
            {searching ? '检索中...' : '检索课程'}
          </button>
        </div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            paddingTop: 12,
            borderTop: '1px solid var(--dsw-alias-border-l1, var(--scu-border))',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', marginRight: 2 }}>直添：</span>
            <input
              className="scu-input scu-num"
              style={{ width: 124, padding: '6px 10px' }}
              placeholder="课程号"
              value={directCourseId}
              onChange={(e) => setDirectCourseId(e.target.value)}
            />
            <input
              className="scu-input scu-num"
              style={{ width: 88, padding: '6px 10px' }}
              placeholder="课序号"
              value={directSeqNo}
              onChange={(e) => setDirectSeqNo(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleDirectAdd() }}
            />
            <button type="button" className="scu-btn scu-btn--sm" onClick={handleDirectAdd}>
              <PlusIcon size={12} /> 加入队列
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <ClockIcon size={13} style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }} />
            <input
              className="scu-input scu-num"
              style={{ width: 146, padding: '6px 10px' }}
              placeholder="定时如 13:00:00"
              value={scheduledTime}
              onChange={(e) => setScheduledTime(e.target.value)}
              disabled={isScheduled}
            />
            {isScheduled ? (
              <>
                {countdownText && <span className="scu-badge scu-badge--amber scu-num">{countdownText}</span>}
                <button type="button" className="scu-btn scu-btn--danger scu-btn--sm" onClick={handleCancelSchedule}>
                  取消定时
                </button>
              </>
            ) : (
              <button type="button" className="scu-btn scu-btn--sm" disabled={actionLoading} onClick={handleSetSchedule}>
                开启定时开抢
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 检索提示与结果区（外层单卡 + 内部 .scu-list-row，彻底消灭卡片套卡片） */}
      {searchMsg && <div className="scu-alert scu-alert--info">{searchMsg}</div>}
      {searchResults.length > 0 && (
        <div className="scu-card" style={{ marginBottom: 16, padding: 0, overflow: 'hidden' }}>
          <div
            style={{
              padding: '12px 18px',
              borderBottom: '1px solid var(--dsw-alias-border-l2, var(--scu-border))',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="scu-section-title" style={{ margin: 0 }}>检索结果</span>
              <span className="scu-badge scu-num">{searchResults.length} 门</span>
            </div>
            <button
              type="button"
              className="scu-btn scu-btn--ghost scu-btn--sm"
              onClick={() => {
                setSearchResults([])
                setSearchMsg('')
              }}
            >
              <XIcon size={12} /> 收起结果
            </button>
          </div>

          <div className="scu-list" style={{ maxHeight: 340, overflowY: 'auto' }}>
            {searchResults.map((c) => {
              const alreadyQueued = queuedKcIds.has(c.kcId)
              return (
                <div
                  key={c.kcId}
                  className="scu-list-row"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 14,
                    padding: '12px 18px',
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 13 }}>{c.name}</strong>
                      <span className="scu-num" style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                        {c.displayId}
                      </span>
                      <span className={`scu-badge scu-num ${c.seatsFree > 0 ? 'scu-badge--green' : 'scu-badge--amber'}`}>
                        余 {c.seatsFree}/{c.capacity}
                      </span>
                      {alreadyQueued && <span className="scu-badge scu-badge--blue">已在队列</span>}
                    </div>
                    <div
                      className="scu-num"
                      style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', marginTop: 4 }}
                    >
                      {c.teacher || '未知教师'} · {c.credit} 学分 · {c.schedule || '时间待定'}
                      {c.classroom || c.campus ? ` · ${c.classroom || c.campus}` : ''}
                    </div>
                    {c.restriction && (
                      <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))', marginTop: 2 }}>
                        选课限制：{c.restriction}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className={`scu-btn scu-btn--sm ${alreadyQueued ? 'scu-btn--ghost' : ''}`}
                    onClick={() => handleAddTask(c)}
                  >
                    <PlusIcon size={12} /> {alreadyQueued ? '再次加入' : '加入队列'}
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* 双栏主工作区：待抢队列 + 实时日志终端 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 14, alignItems: 'start' }}>
        {/* 目标抢课队列（外层单卡 + 内部 .scu-list-row，消灭框套框） */}
        <div className="scu-card" style={{ padding: 0, overflow: 'hidden' }}>
          <div
            style={{
              padding: '12px 18px',
              borderBottom: '1px solid var(--dsw-alias-border-l2, var(--scu-border))',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="scu-section-title" style={{ margin: 0 }}>目标抢课队列</span>
              <span className="scu-badge scu-num">{tasks.length}</span>
            </div>
            {tasks.length > 0 && (
              <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={handleClearTasks}>
                清空队列
              </button>
            )}
          </div>

          {tasks.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '36px 16px', fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              暂未添加抢课任务，请从上方检索课程或输入课程号直添
            </div>
          ) : (
            <div className="scu-list">
              {tasks.map((t, idx) => {
                const statusMeta = getTaskStatusMeta(t.status)
                return (
                  <div
                    key={t.kcId}
                    className="scu-list-row"
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      padding: '12px 16px',
                    }}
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
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13, fontWeight: 600 }}>{t.course?.name || '未命名课程'}</span>
                          <span className="scu-num" style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                            {t.course?.displayId}
                          </span>
                          <span className={`scu-badge ${statusMeta.badgeClass}`}>{statusMeta.label}</span>
                        </div>
                        <div
                          className="scu-num"
                          style={{
                            fontSize: 11,
                            color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                            marginTop: 4,
                            lineHeight: 1.45,
                          }}
                        >
                          尝试 {t.attempts ?? 0} 次{t.lastMessage ? ` · ${t.lastMessage}` : ''}
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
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

        {/* 实时日志终端 */}
        <div className="scu-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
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

          <div
            ref={logContainerRef}
            className="scu-card--flat scu-num"
            style={{
              height: 280,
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

      <Modal open={showSettings} onClose={() => setShowSettings(false)} title="抢课并发与节流参数">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              轮询基础间隔（秒，建议 ≥ 1.0 以避免触发教务限流）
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
                    body: JSON.stringify({ sleepTime, sleepJitter }),
                  })
                  if (!resp.ok) {
                    const d = await resp.json().catch(() => ({}))
                    throw new Error(d.detail || '保存配置失败')
                  }
                  setShowSettings(false)
                  toast.success('抢课频率参数已保存')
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
