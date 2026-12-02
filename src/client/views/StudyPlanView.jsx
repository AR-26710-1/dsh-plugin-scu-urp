import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { apiFetch, SCU_CACHE } from '../api.js'
import { CompassIcon, PlusIcon, RefreshIcon, SearchIcon } from '../icons.jsx'
import { Modal, SkeletonCards, ErrorBanner } from '../components/UiPrimitives.jsx'

function scoreToGpa(score) {
  if (score >= 95) return 4.0
  if (score >= 90) return 3.8
  if (score >= 85) return 3.6
  if (score >= 80) return 3.2
  if (score >= 75) return 2.7
  if (score >= 70) return 2.2
  if (score >= 65) return 1.7
  if (score >= 60) return 1.0
  return 0.0
}

export function StudyPlanView({ onRequireLogin }) {
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState(null)
  const [cacheNotice, setCacheNotice] = useState('')

  const [simScores, setSimScores] = useState({})
  const [retakeIds, setRetakeIds] = useState([])
  const [activePendingIds, setActivePendingIds] = useState([])
  const [customCourses, setCustomCourses] = useState([])

  const [showCustomModal, setShowCustomModal] = useState(false)
  const [customForm, setCustomForm] = useState({ name: '', credit: 3.0, isRequired: true, score: 85 })

  const [statusFilter, setStatusFilter] = useState('ALL')
  const [propertyFilter, setPropertyFilter] = useState('ALL')
  const [searchKw, setSearchKw] = useState('')

  const fetchPlan = useCallback(async (silent = false, force = false) => {
    if (force) setRefreshing(true)
    else if (!silent) setLoading(true)
    setError('')
    try {
      const resp = await apiFetch(`/api/program/scheme${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取培养方案失败')
      setData(d)
      SCU_CACHE.set('studyPlan', d)
      setCacheNotice('')
      setSimScores((prev) => {
        const next = { ...prev }
        ;(d.inProgressCourses || []).forEach((c) => {
          if (next[c.id] === undefined) next[c.id] = c.score || 85
        })
        ;(d.pendingCourses || []).forEach((c) => {
          if (next[c.id] === undefined) next[c.id] = c.score || 85
        })
        return next
      })
    } catch (e) {
      const cached = SCU_CACHE.get('studyPlan')
      if (cached?.data) {
        setData(cached.data)
        setCacheNotice(`离线快照 · ${cached.updatedAt}`)
      } else {
        setError(e.message || '获取培养方案异常')
      }
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [onRequireLogin])

  useEffect(() => {
    const cached = SCU_CACHE.get('studyPlan')
    if (cached?.data) {
      setData(cached.data)
      setLoading(false)
      setCacheNotice(`缓存快照 · ${cached.updatedAt}`)
      fetchPlan(true, false)
    } else {
      fetchPlan(false, false)
    }
  }, [fetchPlan])

  const sim = useMemo(() => {
    if (!data) return { overallAvg: '0.00', reqAvg: '0.00', overallGpa: '0.00', reqGpa: '0.00', totalCredit: 0, reqCredit: 0 }
    let tCred = 0, tScore = 0, tGpa = 0, rCred = 0, rScore = 0, rGpa = 0

    const acc = (c, score) => {
      const gpa = scoreToGpa(score)
      tCred += c.credit
      tScore += score * c.credit
      tGpa += gpa * c.credit
      if (c.isRequired) {
        rCred += c.credit
        rScore += score * c.credit
        rGpa += gpa * c.credit
      }
    }

    ;(data.completedCourses || []).forEach((c) => {
      acc(c, retakeIds.includes(c.id) ? (simScores[c.id] ?? c.score) : c.score)
    })
    ;(data.inProgressCourses || []).forEach((c) => acc(c, simScores[c.id] ?? 85))
    ;(data.pendingCourses || []).forEach((c) => {
      if (activePendingIds.includes(c.id)) acc(c, simScores[c.id] ?? 85)
    })
    customCourses.forEach((c) => acc(c, c.score || 85))

    return {
      overallAvg: tCred > 0 ? (tScore / tCred).toFixed(2) : '0.00',
      reqAvg: rCred > 0 ? (rScore / rCred).toFixed(2) : '0.00',
      overallGpa: tCred > 0 ? (tGpa / tCred).toFixed(2) : '0.00',
      reqGpa: rCred > 0 ? (rGpa / rCred).toFixed(2) : '0.00',
      totalCredit: tCred.toFixed(1),
      reqCredit: rCred.toFixed(1),
    }
  }, [data, simScores, retakeIds, activePendingIds, customCourses])

  const base = data?.baseStats || {}
  const deltaGpa = (parseFloat(sim.overallGpa) - (base.overallGpa || 0)).toFixed(2)
  const deltaReqGpa = (parseFloat(sim.reqGpa) - (base.requiredGpa || 0)).toFixed(2)

  const displayCourses = useMemo(() => {
    if (!data) return []
    const list = [
      ...(data.inProgressCourses || []).map((c) => ({ ...c, currentSimScore: simScores[c.id] ?? 85 })),
      ...(data.pendingCourses || []).map((c) => ({ ...c, currentSimScore: simScores[c.id] ?? 85, isIncludedInSim: activePendingIds.includes(c.id) })),
      ...customCourses.map((c) => ({ ...c, currentSimScore: c.score, isCustom: true })),
      ...(data.completedCourses || []).map((c) => ({ ...c, currentSimScore: simScores[c.id] ?? c.score, isRetake: retakeIds.includes(c.id) })),
    ]
    const kw = searchKw.trim().toLowerCase()
    return list.filter((c) => {
      if (statusFilter !== 'ALL' && c.status !== statusFilter) return false
      if (propertyFilter === 'REQUIRED' && !c.isRequired) return false
      if (propertyFilter === 'ELECTIVE' && c.isRequired) return false
      if (kw && !c.name.toLowerCase().includes(kw)) return false
      return true
    })
  }, [data, simScores, activePendingIds, customCourses, retakeIds, statusFilter, propertyFilter, searchKw])

  const batchPreset = (val) => {
    setSimScores((prev) => {
      const next = { ...prev }
      ;(data?.inProgressCourses || []).forEach((c) => { next[c.id] = val })
      ;(data?.pendingCourses || []).forEach((c) => { if (activePendingIds.includes(c.id)) next[c.id] = val })
      return next
    })
  }

  const resetSim = () => {
    const next = {}
    ;(data?.inProgressCourses || []).forEach((c) => { next[c.id] = 85 })
    setSimScores(next)
    setRetakeIds([])
    setActivePendingIds([])
    setCustomCourses([])
  }

  const completedCredit = data?.completedCredits || 0
  const inProgressCredit = data?.inProgressCredits || 0
  const reqTotalCredit = data?.requiredTotalCredits || 165
  const progressPct = reqTotalCredit > 0 ? Math.min(100, Math.round(((completedCredit + inProgressCredit) / reqTotalCredit) * 100)) : 0

  if (loading && !data) return <SkeletonCards count={4} height={110} />

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <CompassIcon size={18} />
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 15, fontWeight: 650 }}>{data?.programName || '四川大学培养方案'}</span>
              {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
            </div>
            <div style={{ fontSize: 12, color: 'var(--scu-text-sub)' }} className="scu-num">
              毕业要求 {reqTotalCredit} 学分 · 已修 {completedCredit} · 在读 {inProgressCredit} ({progressPct}%)
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="scu-btn" onClick={() => setShowCustomModal(true)}>
            <PlusIcon size={13} /> 自选模拟课程
          </button>
          <button type="button" className="scu-btn" onClick={() => fetchPlan(false, true)} disabled={refreshing}>
            <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchPlan(false, true)} />

      {/* 模拟器 KPI */}
      <div className="scu-kpi-grid">
        <div className="scu-kpi-card">
          <div className="scu-kpi-label">
            <span>预测综合 GPA</span>
            <span className={`scu-badge ${parseFloat(deltaGpa) >= 0 ? 'scu-badge--green' : 'scu-badge--red'} scu-num`}>
              {parseFloat(deltaGpa) >= 0 ? `+${deltaGpa}` : deltaGpa}
            </span>
          </div>
          <div className="scu-kpi-value" style={{ color: 'var(--scu-accent)' }}>{sim.overallGpa}</div>
          <div className="scu-kpi-sub scu-num">加权均分 {sim.overallAvg} · {sim.totalCredit} 学分</div>
        </div>

        <div className="scu-kpi-card">
          <div className="scu-kpi-label">
            <span>预测必修 GPA (保研)</span>
            <span className={`scu-badge ${parseFloat(deltaReqGpa) >= 0 ? 'scu-badge--green' : 'scu-badge--red'} scu-num`}>
              {parseFloat(deltaReqGpa) >= 0 ? `+${deltaReqGpa}` : deltaReqGpa}
            </span>
          </div>
          <div className="scu-kpi-value" style={{ color: 'var(--scu-green)' }}>{sim.reqGpa}</div>
          <div className="scu-kpi-sub scu-num">必修均分 {sim.reqAvg} · {sim.reqCredit} 学分</div>
        </div>

        <div className="scu-kpi-card">
          <div className="scu-kpi-label">
            <span>学业修读进度</span>
            <span className="scu-badge scu-num">{progressPct}%</span>
          </div>
          <div style={{ height: 8, background: 'var(--scu-surface-sub)', borderRadius: 999, overflow: 'hidden', margin: '10px 0 8px' }}>
            <div style={{ width: `${progressPct}%`, height: '100%', background: 'var(--scu-accent)' }} />
          </div>
          <div className="scu-kpi-sub scu-num">已修 {completedCredit} + 在读 {inProgressCredit} / {reqTotalCredit} 学分</div>
        </div>
      </div>

      {/* 模拟器控制条 */}
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>预设分数:</span>
          {[95, 90, 85, 80].map((v) => (
            <button key={v} type="button" className="scu-btn" onClick={() => batchPreset(v)}>
              全 {v} 分
            </button>
          ))}
          <button type="button" className="scu-btn" onClick={resetSim}>重置模拟</button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="scu-seg">
            {[
              { k: 'ALL', l: '全部' },
              { k: 'IN_PROGRESS', l: '在读' },
              { k: 'PENDING', l: '待修' },
              { k: 'COMPLETED', l: '已修' },
            ].map((s) => (
              <button key={s.k} type="button" className={`scu-seg-btn ${statusFilter === s.k ? 'is-active' : ''}`} onClick={() => setStatusFilter(s.k)}>
                {s.l}
              </button>
            ))}
          </div>
          <div className="scu-seg">
            {[
              { k: 'ALL', l: '全部性质' },
              { k: 'REQUIRED', l: '必修' },
              { k: 'ELECTIVE', l: '选修' },
            ].map((p) => (
              <button key={p.k} type="button" className={`scu-seg-btn ${propertyFilter === p.k ? 'is-active' : ''}`} onClick={() => setPropertyFilter(p.k)}>
                {p.l}
              </button>
            ))}
          </div>
          <div style={{ position: 'relative', width: 150 }}>
            <SearchIcon size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }} />
            <input className="scu-input" style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5 }} placeholder="搜索课程..." value={searchKw} onChange={(e) => setSearchKw(e.target.value)} />
          </div>
        </div>
      </div>

      {/* 课程列表 */}
      <div className="scu-table-wrap">
        <table className="scu-table">
          <thead>
            <tr>
              <th>课程名称</th>
              <th>性质 / 学分</th>
              <th>状态</th>
              <th>模拟预测分数 (可调)</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {displayCourses.map((c) => {
              const editable = c.status === 'IN_PROGRESS' || c.isCustom || (c.status === 'PENDING' && c.isIncludedInSim) || (c.status === 'COMPLETED' && c.isRetake)
              return (
                <tr key={c.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{c.name}</div>
                  </td>
                  <td className="scu-num">
                    <span className={`scu-badge ${c.isRequired ? 'scu-badge--blue' : ''}`} style={{ marginRight: 6 }}>
                      {c.isRequired ? '必修' : '选修'}
                    </span>
                    {c.credit} 学分
                  </td>
                  <td>
                    <span className={`scu-badge ${c.status === 'COMPLETED' ? 'scu-badge--green' : c.status === 'IN_PROGRESS' ? 'scu-badge--amber' : ''}`}>
                      {c.status === 'COMPLETED' ? '已修' : c.status === 'IN_PROGRESS' ? '在读' : c.isCustom ? '自选模拟' : '待修'}
                    </span>
                  </td>
                  <td>
                    {editable ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <input
                          type="range"
                          min="50"
                          max="100"
                          step="1"
                          value={c.currentSimScore}
                          onChange={(e) => {
                            const val = Number(e.target.value)
                            if (c.isCustom) {
                              setCustomCourses((prev) => prev.map((x) => (x.id === c.id ? { ...x, score: val } : x)))
                            } else {
                              setSimScores((prev) => ({ ...prev, [c.id]: val }))
                            }
                          }}
                        />
                        <span className="scu-num" style={{ fontWeight: 700, width: 32 }}>{c.currentSimScore}</span>
                      </div>
                    ) : (
                      <span className="scu-num" style={{ fontWeight: 600 }}>{c.score ?? '--'}</span>
                    )}
                  </td>
                  <td>
                    {c.status === 'PENDING' && (
                      <button
                        type="button"
                        className="scu-btn"
                        onClick={() => setActivePendingIds((prev) => (prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]))}
                      >
                        {c.isIncludedInSim ? '移出模拟' : '纳入模拟'}
                      </button>
                    )}
                    {c.status === 'COMPLETED' && (
                      <button
                        type="button"
                        className="scu-btn"
                        onClick={() => setRetakeIds((prev) => (prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]))}
                      >
                        {c.isRetake ? '取消重修' : '模拟重修'}
                      </button>
                    )}
                    {c.isCustom && (
                      <button
                        type="button"
                        className="scu-btn scu-btn--danger"
                        onClick={() => setCustomCourses((prev) => prev.filter((x) => x.id !== c.id))}
                      >
                        删除
                      </button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <Modal open={showCustomModal} onClose={() => setShowCustomModal(false)} title="自选课程追加模拟">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>课程名称</label>
            <input className="scu-input" value={customForm.name} onChange={(e) => setCustomForm({ ...customForm, name: e.target.value })} placeholder="例如：高阶算法设计" />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>学分</label>
              <input type="number" step="0.5" className="scu-input" value={customForm.credit} onChange={(e) => setCustomForm({ ...customForm, credit: e.target.value })} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>预期成绩</label>
              <input type="number" min="0" max="100" className="scu-input" value={customForm.score} onChange={(e) => setCustomForm({ ...customForm, score: e.target.value })} />
            </div>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input type="checkbox" checked={customForm.isRequired} onChange={(e) => setCustomForm({ ...customForm, isRequired: e.target.checked })} />
            计入保研必修课口径
          </label>
          <button
            type="button"
            className="scu-btn scu-btn--primary"
            onClick={() => {
              if (!customForm.name.trim()) return
              setCustomCourses((prev) => [
                ...prev,
                {
                  id: `custom-${Date.now()}`,
                  name: customForm.name.trim(),
                  credit: Number(customForm.credit) || 2,
                  isRequired: customForm.isRequired,
                  score: Number(customForm.score) || 85,
                  status: 'CUSTOM_SIM',
                },
              ])
              setCustomForm({ name: '', credit: 3.0, isRequired: true, score: 85 })
              setShowCustomModal(false)
            }}
          >
            添加到模拟清单
          </button>
        </div>
      </Modal>
    </div>
  )
}
