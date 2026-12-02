import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { apiFetch, downloadWithAuth, SCU_CACHE } from '../api.js'
import { ChartIcon, DownloadIcon, RefreshIcon, SearchIcon } from '../icons.jsx'
import { SkeletonCards, ErrorBanner } from '../components/UiPrimitives.jsx'

function GpaRing({ gpa, score, isRequired }) {
  const numGpa = parseFloat(gpa) || 0
  const pct = Math.min(1, Math.max(0, numGpa / 4.0))
  const r = 40
  const circ = 2 * Math.PI * r
  const offset = circ * (1 - pct)
  const color = isRequired ? 'var(--scu-accent)' : 'var(--scu-green)'

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
      <svg width="102" height="102" viewBox="0 0 102 102" style={{ flexShrink: 0 }}>
        <circle cx="51" cy="51" r={r} fill="none" stroke="var(--scu-border)" strokeWidth="8" />
        <circle
          cx="51"
          cy="51"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          transform="rotate(-90 51 51)"
          style={{ transition: 'stroke-dashoffset 0.5s ease' }}
        />
        <text x="51" y="48" textAnchor="middle" fontSize="18" fontWeight="700" fill="currentColor" className="scu-num">
          {gpa ?? '--'}
        </text>
        <text x="51" y="65" textAnchor="middle" fontSize="10" fill="var(--scu-text-sub)">
          GPA / 4.0
        </text>
      </svg>
      <div>
        <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>
          {isRequired ? '保研 / 评优必修课加权' : '全科综合加权均分'}
        </div>
        <div className="scu-num" style={{ fontSize: 28, fontWeight: 700, lineHeight: 1.1 }}>
          {score ?? '--'}
          <span style={{ fontSize: 13, fontWeight: 500, marginLeft: 4, color: 'var(--scu-text-sub)' }}>分</span>
        </div>
      </div>
    </div>
  )
}

function TermTrendChart({ termStats }) {
  const [hoveredIdx, setHoveredIdx] = useState(null)
  if (!termStats?.length) return null

  const width = 620
  const height = 148
  const padL = 40
  const padR = 24
  const padT = 22
  const padB = 28
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const gpas = termStats.map((t) => parseFloat(t.gpa) || 0)
  const minGpa = Math.max(0, Math.min(...gpas) - 0.25)
  const maxGpa = 4.0

  const getX = (idx) => (termStats.length <= 1 ? padL + plotW / 2 : padL + (idx / (termStats.length - 1)) * plotW)
  const getY = (val) => padT + plotH * (1 - Math.min(1, Math.max(0, (val - minGpa) / (maxGpa - minGpa || 1))))

  const points = termStats.map((t, idx) => ({ x: getX(idx), y: getY(parseFloat(t.gpa) || 0), data: t }))
  const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
  const areaPath = `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${padT + plotH} L ${points[0].x.toFixed(1)} ${padT + plotH} Z`
  const hovered = hoveredIdx !== null ? points[hoveredIdx] : null

  return (
    <div className="scu-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600 }}>
          <ChartIcon size={14} /> 历学期绩点走势
        </div>
        {hovered && (
          <span className="scu-badge scu-badge--blue scu-num">
            {hovered.data.term}: GPA {hovered.data.gpa} · {hovered.data.credits}学分 · {hovered.data.avgScore}分
          </span>
        )}
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}>
        <defs>
          <linearGradient id="scuGpaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#3b82f6" stopOpacity="0.22" />
            <stop offset="100%" stopColor="#3b82f6" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[3.0, 3.5, 4.0].map((v) => {
          const y = getY(v)
          return (
            <g key={v}>
              <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="var(--scu-border)" strokeDasharray="3 3" />
              <text x={padL - 8} y={y + 3} textAnchor="end" fontSize="9" fill="var(--scu-text-sub)">
                {v.toFixed(1)}
              </text>
            </g>
          )
        })}
        <path d={areaPath} fill="url(#scuGpaGrad)" />
        <path d={linePath} fill="none" stroke="#3b82f6" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        {points.map((p, idx) => (
          <g
            key={idx}
            style={{ cursor: 'pointer' }}
            onMouseEnter={() => setHoveredIdx(idx)}
            onMouseLeave={() => setHoveredIdx(null)}
          >
            <circle cx={p.x} cy={p.y} r="12" fill="transparent" />
            <circle
              cx={p.x}
              cy={p.y}
              r={hoveredIdx === idx ? 5.5 : 3.8}
              fill={hoveredIdx === idx ? '#2563eb' : '#3b82f6'}
              stroke="var(--dsw-alias-bg, #ffffff)"
              strokeWidth="2"
            />
            <text
              x={p.x}
              y={height - 8}
              textAnchor="middle"
              fontSize="10"
              fill={hoveredIdx === idx ? '#2563eb' : 'var(--scu-text-sub)'}
              fontWeight={hoveredIdx === idx ? 600 : 400}
            >
              {p.data.term.replace(/20(\d{2})-20(\d{2})/, '$1-$2')}
            </text>
          </g>
        ))}
      </svg>
    </div>
  )
}

export function GradesView({ onRequireLogin }) {
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState({ grades: [], terms: [], termStats: [] })
  const [selectedTerm, setSelectedTerm] = useState('ALL')
  const [scope, setScope] = useState('ALL')
  const [searchKw, setSearchKw] = useState('')
  const [cacheNotice, setCacheNotice] = useState('')
  const [exporting, setExporting] = useState(false)

  const fetchGrades = useCallback(async (silent = false, force = false) => {
    if (force) setRefreshing(true)
    else if (!silent) setLoading(true)
    setError('')
    try {
      const resp = await apiFetch(`/api/grades${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取成绩失败')
      setData(d)
      SCU_CACHE.set('grades', d)
      setCacheNotice('')
    } catch (e) {
      const cached = SCU_CACHE.get('grades')
      if (cached?.data?.grades) {
        setData(cached.data)
        setCacheNotice(`离线快照 · ${cached.updatedAt}`)
      } else {
        setError(e.message || '获取成绩异常')
      }
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [onRequireLogin])

  useEffect(() => {
    const cached = SCU_CACHE.get('grades')
    if (cached?.data?.grades) {
      setData(cached.data)
      setLoading(false)
      setCacheNotice(`缓存快照 · ${cached.updatedAt}`)
      fetchGrades(true, false)
    } else {
      fetchGrades(false, false)
    }
  }, [fetchGrades])

  const allGrades = data.grades || []
  const filtered = useMemo(() => {
    const kw = searchKw.trim().toLowerCase()
    return allGrades.filter((g) => {
      if (scope === 'REQUIRED' && !g.isRequired) return false
      if (selectedTerm !== 'ALL' && g.term !== selectedTerm) return false
      if (kw && !`${g.name} ${g.code}`.toLowerCase().includes(kw)) return false
      return true
    })
  }, [allGrades, scope, selectedTerm, searchKw])

  const isReq = scope === 'REQUIRED'
  const curGpa = isReq ? data.requiredGpa : data.overallGpa
  const curScore = isReq ? data.requiredAvgScore : data.overallAvgScore
  const curCredit = isReq ? data.requiredCredit : data.totalCredit
  const curCount = isReq ? data.requiredCourses : data.totalCourses

  const dist = useMemo(() => {
    const buckets = [
      { label: '90-100', color: '#10b981', count: 0 },
      { label: '80-89', color: '#3b82f6', count: 0 },
      { label: '70-79', color: '#8b5cf6', count: 0 },
      { label: '60-69', color: '#f59e0b', count: 0 },
      { label: '<60', color: '#ef4444', count: 0 },
    ]
    filtered.forEach((g) => {
      const n = parseFloat(g.score)
      if (!isNaN(n)) {
        if (n >= 90) buckets[0].count++
        else if (n >= 80) buckets[1].count++
        else if (n >= 70) buckets[2].count++
        else if (n >= 60) buckets[3].count++
        else buckets[4].count++
      } else {
        const lvl = g.gradeLevel || ''
        if (lvl === 'A' || lvl === '优秀') buckets[0].count++
        else if (lvl === 'B' || lvl === '良好') buckets[1].count++
        else if (lvl === 'C' || lvl === '中等') buckets[2].count++
        else if (['D', '及格', '合格', '通过'].includes(lvl)) buckets[3].count++
        else buckets[4].count++
      }
    })
    return buckets
  }, [filtered])

  const handleExportCsv = async () => {
    setExporting(true)
    try {
      await downloadWithAuth(
        `/api/grades/export-csv?onlyRequired=${isReq ? 'true' : 'false'}&download=true`,
        isReq ? 'scu_grades_required.csv' : 'scu_grades_all.csv'
      )
    } catch (e) {
      setError(e.message)
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div className="scu-seg">
            <button type="button" className={`scu-seg-btn ${scope === 'ALL' ? 'is-active' : ''}`} onClick={() => setScope('ALL')}>
              全部修读 ({allGrades.length})
            </button>
            <button type="button" className={`scu-seg-btn ${scope === 'REQUIRED' ? 'is-active' : ''}`} onClick={() => setScope('REQUIRED')}>
              保研必修 ({data.requiredCourses ?? '--'})
            </button>
          </div>
          <select
            className="scu-select"
            style={{ width: 170, padding: '5px 10px' }}
            value={selectedTerm}
            onChange={(e) => setSelectedTerm(e.target.value)}
          >
            <option value="ALL">全部学期</option>
            {(data.terms || []).map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
          {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', width: 160 }}>
            <SearchIcon size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }} />
            <input
              className="scu-input"
              style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5 }}
              placeholder="搜课程名/代码..."
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
            />
          </div>
          <button type="button" className="scu-btn" onClick={handleExportCsv} disabled={exporting || allGrades.length === 0}>
            <DownloadIcon size={13} /> {exporting ? '导出中...' : '导出 CSV'}
          </button>
          <button type="button" className="scu-btn" onClick={() => fetchGrades(false, true)} disabled={refreshing}>
            <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchGrades(false, true)} />

      {loading && allGrades.length === 0 ? (
        <SkeletonCards count={3} height={110} />
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14, marginBottom: 18 }}>
            <div className="scu-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
              <GpaRing gpa={curGpa} score={curScore} isRequired={isReq} />
              <div style={{ textAlign: 'right', fontSize: 12, color: 'var(--scu-text-sub)' }}>
                <div>已修学分</div>
                <div className="scu-num" style={{ fontSize: 18, fontWeight: 700, color: 'var(--scu-text)', marginBottom: 8 }}>
                  {curCredit ?? '--'}
                </div>
                <div>课程总数</div>
                <div className="scu-num" style={{ fontSize: 15, fontWeight: 600, color: 'var(--scu-text)' }}>
                  {curCount ?? '--'} 门
                </div>
              </div>
            </div>

            <div className="scu-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>成绩分段分布（当前筛选 {filtered.length} 门）</div>
              <div style={{ display: 'flex', height: 10, borderRadius: 999, overflow: 'hidden', background: 'var(--scu-surface-sub)', marginBottom: 12 }}>
                {dist.map((b) => (
                  <div
                    key={b.label}
                    style={{
                      width: `${filtered.length ? (b.count / filtered.length) * 100 : 0}%`,
                      background: b.color,
                      transition: 'width 0.3s ease',
                    }}
                    title={`${b.label}: ${b.count} 门`}
                  />
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, fontSize: 11 }}>
                {dist.map((b) => (
                  <span key={b.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }} className="scu-num">
                    <span style={{ width: 7, height: 7, borderRadius: '50%', background: b.color }} />
                    {b.label}: <strong>{b.count}</strong>
                  </span>
                ))}
              </div>
            </div>
          </div>

          {data.termStats?.length > 0 && (
            <div style={{ marginBottom: 18 }}>
              <TermTrendChart termStats={data.termStats} />
            </div>
          )}

          <div className="scu-table-wrap">
            <table className="scu-table">
              <thead>
                <tr>
                  <th>课程名称</th>
                  <th>学期</th>
                  <th>性质</th>
                  <th>学分</th>
                  <th>成绩</th>
                  <th>绩点</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((g, i) => {
                  const num = parseFloat(g.score)
                  const pass = !isNaN(num) ? num >= 60 : ['A', 'B', 'C', 'D', '优秀', '良好', '中等', '及格', '合格', '通过'].includes(g.gradeLevel)
                  return (
                    <tr key={`${g.code || i}_${i}`}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{g.name}</div>
                        <div style={{ fontSize: 11, color: 'var(--scu-text-sub)' }} className="scu-num">{g.code}</div>
                      </td>
                      <td style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>{g.term}</td>
                      <td>
                        <span className={`scu-badge ${g.isRequired ? 'scu-badge--blue' : ''}`}>
                          {g.property || (g.isRequired ? '必修' : '选修')}
                        </span>
                      </td>
                      <td className="scu-num">{g.credit}</td>
                      <td className="scu-num" style={{ fontWeight: 700, color: pass ? 'var(--scu-text)' : 'var(--scu-red)' }}>
                        {g.score} {g.gradeLevel && g.gradeLevel !== String(g.score) ? `(${g.gradeLevel})` : ''}
                      </td>
                      <td className="scu-num" style={{ fontWeight: 600, color: 'var(--scu-accent)' }}>{g.gpa}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}
