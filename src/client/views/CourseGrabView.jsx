import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch, getAuthToken, SERVICE_URL } from '../api.js'
import { SearchIcon, PlusIcon, PlayIcon, SquareStopIcon, TrashIcon, ChevronUpIcon, ChevronDownIcon, TerminalIcon, SettingsIcon, CrosshairIcon } from '../icons.jsx'
import { Modal } from '../components/UiPrimitives.jsx'

export function CourseGrabView({ onRequireLogin }) {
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
  const [banner, setBanner] = useState({ text: '', type: 'info' })
  const [isRunning, setIsRunning] = useState(false)
  const [stats, setStats] = useState({ duration: '--:--:--', totalAttempts: 0, successCount: 0, failedCount: 0, waitingCount: 0 })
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
  const logContainerRef = useRef(null)
  const lastLogIdRef = useRef(0)

  const notify = (text, type = 'info') => {
    setBanner({ text, type })
    setTimeout(() => setBanner({ text: '', type: 'info' }), 3200)
  }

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
        setIsRunning(Boolean(sd.isRunning ?? sd.is_running))
        setStats({
          duration: sd.duration || '--:--:--',
          totalAttempts: sd.totalAttempts ?? sd.total_attempts ?? 0,
          successCount: sd.successCount ?? sd.success_count ?? 0,
          failedCount: sd.failedCount ?? sd.failed_count ?? 0,
          waitingCount: sd.waitingCount ?? sd.waiting_count ?? 0,
        })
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
        if (sd.isWaiting || sd.isScheduled) {
          setIsScheduled(true)
          if (sd.scheduledTime) setScheduledTime(sd.scheduledTime)
        }
      }
      await refreshQueueAndStatus()
    }
    init()
    return () => { cancelled = true }
  }, [refreshQueueAndStatus])

  // 带 Token 的 SSE 实时日志流
  useEffect(() => {
    let es = null
    let pollTimer = null
    let unmounted = false

    const startFallback = () => {
      if (pollTimer || unmounted) return
      pollTimer = setInterval(async () => {
        await refreshQueueAndStatus()
        try {
          const r = await apiFetch(`/api/grab/logs?since_id=${lastLogIdRef.current}`)
          if (r.ok) {
            const d = await r.json()
            if (Array.isArray(d.logs) && d.logs.length > 0) {
              setLogs((prev) => [...prev, ...d.logs].slice(-250))
              lastLogIdRef.current = d.latestId || lastLogIdRef.current
            }
          }
        } catch {}
      }, isRunning ? 1500 : 4500)
    }

    async function connectSse() {
      const token = await getAuthToken()
      if (unmounted || !window.EventSource) {
        startFallback()
        return
      }
      try {
        const qs = token ? `?token=${encodeURIComponent(token)}` : ''
        es = new EventSource(`${SERVICE_URL}/api/grab/logs/stream${qs}`)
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
              if (logItem.id) lastLogIdRef.current = logItem.id
            }
          } catch {}
        }
        es.onerror = () => {
          if (es) { es.close(); es = null }
          startFallback()
        }
      } catch {
        startFallback()
      }
    }

    connectSse()
    const statusTimer = setInterval(refreshQueueAndStatus, isRunning ? 2000 : 6000)

    return () => {
      unmounted = true
      if (es) es.close()
      if (pollTimer) clearInterval(pollTimer)
      clearInterval(statusTimer)
    }
  }, [isRunning, refreshQueueAndStatus])

  useEffect(() => {
    if (autoScroll && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight
    }
  }, [logs, autoScroll])

  useEffect(() => {
    if (!isScheduled || !scheduledTime) {
      setCountdownText('')
      return
    }
    const update = () => {
      const now = new Date()
      const target = new Date()
      const parts = scheduledTime.trim().split(':')
      if (parts.length >= 2) {
        target.setHours(parseInt(parts[0], 10), parseInt(parts[1], 10), parseInt(parts[2] || 0, 10), 0)
        if (target.getTime() <= now.getTime() && now.getTime() - target.getTime() > 10000) {
          target.setDate(target.getDate() + 1)
        }
      }
      const diff = Math.max(0, Math.floor((target.getTime() - now.getTime()) / 1000))
      if (diff === 0) setCountdownText('出击时刻到达')
      else {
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
    if (!kw) return setSearchMsg('请输入课程名称或课程号')
    setSearching(true)
    setSearchMsg('')
    try {
      const resp = await apiFetch(`/api/grab/search?keyword=${encodeURIComponent(kw)}&phase=${encodeURIComponent(selectedPhase)}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '检索课程失败')
      setSearchResults(d.courses || [])
      if (!d.courses?.length) setSearchMsg('未匹配到符合条件的课程，可尝试更换选课批次')
    } catch (e) {
      setSearchMsg(e.message)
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
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '添加任务失败')
      notify(d.message || `已加入抢课队列`, 'success')
      await refreshQueueAndStatus()
    } catch (e) {
      notify(e.message, 'error')
    }
  }

  const handleDirectAdd = async () => {
    const cId = directCourseId.trim()
    const seq = directSeqNo.trim()
    if (!cId || !seq) return notify('请同时输入课程号与课序号', 'error')
    await handleAddTask({ courseId: cId, seqNo: seq, name: `直添课程_${cId}_${seq}`, seatsFree: 0 })
    setDirectCourseId('')
    setDirectSeqNo('')
  }

  const handleRemoveTask = async (kcId) => {
    try {
      const resp = await apiFetch(`/api/grab/tasks/${encodeURIComponent(kcId)}`, { method: 'DELETE' })
      if (resp.ok) await refreshQueueAndStatus()
    } catch {}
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

  const handleStartGrab = async () => {
    if (!tasks.length) return notify('抢课队列为空，请先添加目标课程', 'error')
    setActionLoading(true)
    try {
      await apiFetch('/api/grab/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phase: selectedPhase, sleepTime, sleepJitter }),
      })
      const resp = await apiFetch('/api/grab/start', { method: 'POST' })
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '启动失败')
      setIsRunning(true)
      notify(d.message || '抢课引擎已在后台启动', 'success')
    } catch (e) {
      notify(e.message, 'error')
    } finally {
      setActionLoading(false)
    }
  }

  const handleStopGrab = async () => {
    setActionLoading(true)
    try {
      const resp = await apiFetch('/api/grab/stop', { method: 'POST' })
      if (resp.ok) {
        setIsRunning(false)
        notify('已停止抢课引擎')
      }
    } finally {
      setActionLoading(false)
    }
  }

  const handleSetSchedule = async () => {
    if (!scheduledTime.trim()) return notify('请输入目标开抢时间 (如 13:00:00)', 'error')
    const resp = await apiFetch('/api/grab/scheduled', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduledTime: scheduledTime.trim() }),
    })
    const d = await resp.json()
    if (!resp.ok) return notify(d.detail || '设置定时失败', 'error')
    setIsScheduled(true)
    notify(d.message || '已开启定时抢课待命', 'success')
  }

  const handleCancelSchedule = async () => {
    await apiFetch('/api/grab/scheduled', { method: 'DELETE' }).catch(() => {})
    setIsScheduled(false)
    setCountdownText('')
    notify('已取消定时计划')
  }

  return (
    <div className="scu-fade-in">
      {banner.text && (
        <div className={`scu-alert ${banner.type === 'error' ? 'scu-alert--error' : banner.type === 'success' ? 'scu-alert--success' : 'scu-alert--info'}`}>
          <span>{banner.text}</span>
        </div>
      )}

      {/* 顶部控制栏 */}
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <CrosshairIcon size={17} />
          <span style={{ fontSize: 15, fontWeight: 650 }}>智能选课与抢课引擎</span>
          <span className={`scu-badge ${isRunning ? 'scu-badge--green' : ''}`}>
            {isRunning ? '轮询运行中' : '待命中'}
          </span>
          <span className="scu-badge scu-num">
            尝试 {stats.totalAttempts} · 成功 {stats.successCount} · 等待 {stats.waitingCount}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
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

      {/* 选课搜索 + 快速直添 + 定时开抢 */}
      <div className="scu-card" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <select
            className="scu-select"
            style={{ width: 170 }}
            value={selectedPhase}
            onChange={(e) => setSelectedPhase(e.target.value)}
          >
            {phases.map((p) => (
              <option key={p.id} value={p.id}>{p.name || p.label}</option>
            ))}
          </select>
          <div style={{ flex: 1, minWidth: 200, position: 'relative' }}>
            <SearchIcon size={13} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }} />
            <input
              className="scu-input"
              style={{ paddingLeft: 30 }}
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

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, paddingTop: 10, borderTop: '1px solid var(--scu-border)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input className="scu-input" style={{ width: 120, padding: '5px 9px' }} placeholder="课程号" value={directCourseId} onChange={(e) => setDirectCourseId(e.target.value)} />
            <input className="scu-input" style={{ width: 85, padding: '5px 9px' }} placeholder="课序号" value={directSeqNo} onChange={(e) => setDirectSeqNo(e.target.value)} />
            <button type="button" className="scu-btn" onClick={handleDirectAdd}>
              <PlusIcon size={12} /> 直添队列
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input
              className="scu-input"
              style={{ width: 135, padding: '5px 9px' }}
              placeholder="定时 13:00:00"
              value={scheduledTime}
              onChange={(e) => setScheduledTime(e.target.value)}
            />
            {isScheduled ? (
              <>
                <span className="scu-badge scu-badge--amber scu-num">{countdownText}</span>
                <button type="button" className="scu-btn scu-btn--danger" onClick={handleCancelSchedule}>取消定时</button>
              </>
            ) : (
              <button type="button" className="scu-btn" onClick={handleSetSchedule}>开启定时开抢</button>
            )}
          </div>
        </div>
      </div>

      {/* 搜索结果 */}
      {searchMsg && <div className="scu-alert scu-alert--info">{searchMsg}</div>}
      {searchResults.length > 0 && (
        <div className="scu-card" style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>检索结果 ({searchResults.length})</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 10 }}>
            {searchResults.map((c) => (
              <div key={c.kcId} className="scu-card" style={{ padding: 12, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 8 }}>
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <strong style={{ fontSize: 13 }}>{c.name}</strong>
                    <span className={`scu-badge ${c.seatsFree > 0 ? 'scu-badge--green' : 'scu-badge--amber'} scu-num`}>
                      余 {c.seatsFree}/{c.capacity}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginTop: 4 }} className="scu-num">
                    {c.displayId} · {c.teacher || '未知教师'} · {c.credit} 学分
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginTop: 2 }}>
                    {c.schedule || '待定'} · {c.classroom || c.campus}
                  </div>
                </div>
                <button type="button" className="scu-btn" onClick={() => handleAddTask(c)}>
                  <PlusIcon size={12} /> 加入抢课队列
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 双栏：待抢队列 + 实时日志终端 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 14 }}>
        <div className="scu-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <span style={{ fontSize: 14, fontWeight: 600 }}>目标抢课队列 ({tasks.length})</span>
            {tasks.length > 0 && (
              <button
                type="button"
                className="scu-btn"
                onClick={async () => {
                  await apiFetch('/api/grab/tasks/clear', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ onlyFinished: false }),
                  })
                  await refreshQueueAndStatus()
                }}
              >
                清空队列
              </button>
            )}
          </div>
          {tasks.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '28px 10px', fontSize: 12, color: 'var(--scu-text-sub)' }}>
              暂未添加抢课任务，请从上方检索或直添课程号
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {tasks.map((t, idx) => (
                <div key={t.kcId} className="scu-card" style={{ padding: '10px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>
                      {t.course?.name} <span className="scu-num" style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>({t.course?.displayId})</span>
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginTop: 2 }} className="scu-num">
                      状态: {t.status} · 尝试 {t.attempts} 次 {t.lastMessage ? `· ${t.lastMessage}` : ''}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button type="button" className="scu-btn" style={{ padding: '3px 6px' }} onClick={() => handleMoveTask(idx, -1)}><ChevronUpIcon size={12} /></button>
                    <button type="button" className="scu-btn" style={{ padding: '3px 6px' }} onClick={() => handleMoveTask(idx, 1)}><ChevronDownIcon size={12} /></button>
                    <button type="button" className="scu-btn scu-btn--danger" style={{ padding: '3px 6px' }} onClick={() => handleRemoveTask(t.kcId)}><TrashIcon size={12} /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="scu-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 14, fontWeight: 600 }}>
              <TerminalIcon size={14} /> 实时日志流
            </span>
            <label style={{ fontSize: 11, color: 'var(--scu-text-sub)', display: 'flex', alignItems: 'center', gap: 4 }}>
              <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
              自动滚屏
            </label>
          </div>
          <div
            ref={logContainerRef}
            className="scu-num"
            style={{
              height: 260,
              overflowY: 'auto',
              background: 'var(--scu-surface-sub)',
              borderRadius: 8,
              padding: 10,
              fontSize: 11.5,
              lineHeight: 1.55,
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
            }}
          >
            {logs.length === 0 ? (
              <div style={{ color: 'var(--scu-text-sub)' }}>等待选课引擎事件...</div>
            ) : (
              logs.map((l, idx) => (
                <div key={l.id || idx} style={{ color: l.level === 'ERROR' ? 'var(--scu-red)' : l.level === 'SUCCESS' ? 'var(--scu-green)' : 'var(--scu-text)' }}>
                  [{l.time}] [{l.level}] {l.message}
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      <Modal open={showSettings} onClose={() => setShowSettings(false)} title="抢课并发与节流参数">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>轮询基础间隔 (秒，建议 ≥ 1.0)</label>
            <input type="number" step="0.2" min="0.5" className="scu-input" value={sleepTime} onChange={(e) => setSleepTime(Number(e.target.value))} />
          </div>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>随机抖动区间 (秒)</label>
            <input type="number" step="0.1" min="0" className="scu-input" value={sleepJitter} onChange={(e) => setSleepJitter(Number(e.target.value))} />
          </div>
          <button
            type="button"
            className="scu-btn scu-btn--primary"
            disabled={savingSettings}
            onClick={async () => {
              setSavingSettings(true)
              try {
                await apiFetch('/api/grab/config', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ sleepTime, sleepJitter }),
                })
                setShowSettings(false)
                notify('参数已保存', 'success')
              } finally {
                setSavingSettings(false)
              }
            }}
          >
            保存配置
          </button>
        </div>
      </Modal>
    </div>
  )
}
