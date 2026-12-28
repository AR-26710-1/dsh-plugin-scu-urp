import React, { useState, useEffect, useCallback, useMemo, useId } from 'react'
import { apiFetch, downloadWithAuth, safeReadJson, SCU_CACHE } from '../api.js'
import { safeArray } from '../utils.js'
import { ChartIcon, DownloadIcon, RefreshIcon, SearchIcon, ChevronUpIcon, ChevronDownIcon } from '../icons.jsx'
import { SkeletonCards, ErrorBanner, EmptyState, useToast } from '../components/UiPrimitives.jsx'

const PASS_LEVEL_BUCKETS = {
  'A+': 0,
  A: 0,
  'A-': 0,
  优秀: 0,
  优: 0,
  'B+': 1,
  B: 1,
  'B-': 1,
  良好: 1,
  良: 1,
  'C+': 2,
  C: 2,
  'C-': 2,
  中等: 2,
  中: 2,
  'D+': 3,
  D: 3,
  'D-': 3,
  及格: 3,
  合格: 3,
  通过: 3,
  P: 3,
  PASS: 3,
}

const FAIL_LEVELS = new Set(['F', '不及格', '不合格', '未通过', '缺考', '旷考', '缓考', '取消资格', 'NP', 'FAIL'])

const LEVEL_SORT_SCORE = {
  'A+': 98,
  A: 95,
  'A-': 90,
  优秀: 95,
  优: 95,
  'B+': 85,
  B: 82,
  'B-': 78,
  良好: 84,
  良: 84,
  'C+': 75,
  C: 72,
  'C-': 68,
  中等: 74,
  中: 74,
  'D+': 64,
  D: 60,
  'D-': 60,
  及格: 62,
  合格: 65,
  通过: 65,
  P: 65,
  PASS: 65,
  F: 0,
  不及格: 0,
  不合格: 0,
  未通过: 0,
}

function getNormalizedLevel(g) {
  const raw = String(g?.gradeLevel || g?.score || '').trim().toUpperCase()
  return raw
}

function isGradePassed(g) {
  if (!g) return true
  const num = parseFloat(g.score)
  if (!Number.isNaN(num)) return num >= 60
  const lvl = getNormalizedLevel(g)
  if (lvl in PASS_LEVEL_BUCKETS) return true
  if (FAIL_LEVELS.has(lvl)) return false
  const rawNum = parseFloat(g.rawScore)
  if (!Number.isNaN(rawNum)) return rawNum >= 60
  return (parseFloat(g.gpa) || 0) > 0
}

function getGradeBucketIndex(g) {
  const num = parseFloat(g?.score)
  if (!Number.isNaN(num)) {
    if (num >= 90) return 0
    if (num >= 80) return 1
    if (num >= 70) return 2
    if (num >= 60) return 3
    return 4
  }
  const lvl = getNormalizedLevel(g)
  if (lvl in PASS_LEVEL_BUCKETS) return PASS_LEVEL_BUCKETS[lvl]
  if (FAIL_LEVELS.has(lvl)) return 4
  const rawNum = parseFloat(g?.rawScore)
  if (!Number.isNaN(rawNum)) {
    if (rawNum >= 90) return 0
    if (rawNum >= 80) return 1
    if (rawNum >= 70) return 2
    if (rawNum >= 60) return 3
    return 4
  }
  return (parseFloat(g?.gpa) || 0) > 0 ? 3 : 4
}

function getSortableScore(g) {
  const num = parseFloat(g?.score)
  if (!Number.isNaN(num)) return num
  const rawNum = parseFloat(g?.rawScore)
  if (!Number.isNaN(rawNum)) return rawNum
  const lvl = getNormalizedLevel(g)
  if (lvl in LEVEL_SORT_SCORE) return LEVEL_SORT_SCORE[lvl]
  return -1
}

function formatGpaValue(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return '--'
  return Number(val).toFixed(2)
}

function GpaRing({ gpa, score, title, baselineNote }) {
  const numGpa = parseFloat(gpa) || 0
  const pct = Math.min(1, Math.max(0, numGpa / 4.0))
  const r = 40
  const circ = 2 * Math.PI * r
  const offset = circ * (1 - pct)
  const color = 'var(--dsw-alias-state-business-primary, var(--scu-accent))'

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
      <svg width="102" height="102" viewBox="0 0 102 102" style={{ flexShrink: 0 }}>
        <circle cx="51" cy="51" r={r} fill="none" stroke="var(--dsw-alias-border-l2, var(--scu-border))" strokeWidth="7.5" />
        <circle
          cx="51"
          cy="51"
          r={r}
          fill="none"
          stroke={color}
          strokeWidth="7.5"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          transform="rotate(-90 51 51)"
          style={{ transition: 'stroke-dashoffset 0.45s cubic-bezier(0.16, 1, 0.3, 1)' }}
        />
        <text x="51" y="48" textAnchor="middle" fontSize="18" fontWeight="700" fill="currentColor" className="scu-num">
          {gpa ?? '--'}
        </text>
        <text x="51" y="65" textAnchor="middle" fontSize="11" fill="var(--scu-text-sub)">
          GPA / 4.0
        </text>
      </svg>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>{title}</div>
        <div className="scu-num" style={{ fontSize: 26, fontWeight: 700, lineHeight: 1.15, letterSpacing: '-0.02em' }}>
          {score ?? '--'}
          <span style={{ fontSize: 13, fontWeight: 500, marginLeft: 4, color: 'var(--scu-text-sub)' }}>分</span>
        </div>
        {baselineNote && (
          <div className="scu-num" style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', marginTop: 5 }}>
            {baselineNote}
          </div>
        )}
      </div>
    </div>
  )
}

function TermTrendChart({ termStats, selectedTerm, onSelectTerm }) {
  const [hoveredIdx, setHoveredIdx] = useState(null)
  const rawGradId = useId()
  const areaGradId = `scuGpaAreaGrad_${rawGradId.replace(/[^a-zA-Z0-9_-]/g, '')}`
  if (!termStats?.length) return null

  const width = 640
  const height = 166
  const padL = 42
  const padR = 24
  const padT = 20
  const padB = 30
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  const gpas = termStats.map((t) => parseFloat(t.gpa) || 0)
  const rawMin = Math.min(...gpas)
  const rawMax = Math.max(...gpas)

  // 动态 Y 轴上下界，生成 4 条均匀且不重叠、不溢出的刻度线
  let yMin = Math.max(0, Math.floor((rawMin - 0.15) * 5) / 5)
  let yMax = rawMax >= 3.85 ? 4.0 : Math.min(4.0, Math.ceil((rawMax + 0.1) * 5) / 5)
  if (yMax - yMin < 0.6) {
    yMin = Math.max(0, Number((yMax - 0.6).toFixed(2)))
    if (yMax - yMin < 0.6) yMax = Math.min(4.0, Number((yMin + 0.6).toFixed(2)))
  }
  const tickCount = 4
  const yTicks = Array.from({ length: tickCount }, (_, i) =>
    Number((yMin + ((yMax - yMin) * i) / (tickCount - 1)).toFixed(2))
  )

  const getX = (idx) => (termStats.length <= 1 ? padL + plotW / 2 : padL + (idx / (termStats.length - 1)) * plotW)
  const getY = (val) => {
    const ratio = (val - yMin) / (yMax - yMin || 1)
    return padT + plotH * (1 - Math.min(1, Math.max(0, ratio)))
  }

  const points = termStats.map((t, idx) => ({
    x: getX(idx),
    y: getY(parseFloat(t.gpa) || 0),
    data: t,
  }))
  const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
  const areaPath =
    points.length > 1
      ? `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${padT + plotH} L ${points[0].x.toFixed(1)} ${padT + plotH} Z`
      : ''

  const hovered = hoveredIdx !== null ? points[hoveredIdx] : null
  const tooltipLeftPct = hovered ? (hovered.x / width) * 100 : 50
  const tooltipAlign =
    tooltipLeftPct < 20 ? 'translateX(0%)' : tooltipLeftPct > 80 ? 'translateX(-100%)' : 'translateX(-50%)'

  const accentVar = 'var(--dsw-alias-state-business-primary, var(--scu-accent))'
  const surfaceVar = 'var(--dsw-alias-bg-layer-1, var(--scu-surface))'

  return (
    <div className="scu-card" style={{ position: 'relative' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600 }}>
          <ChartIcon size={14} style={{ color: accentVar }} />
          <span>历学期绩点走势</span>
        </div>
        <span style={{ fontSize: 11.5, color: 'var(--scu-text-sub)' }}>
          点击节点可快速筛选对应学期
        </span>
      </div>

      <div style={{ position: 'relative' }}>
        {hovered && (
          <div
            className="scu-tooltip scu-num"
            style={{
              position: 'absolute',
              left: `${tooltipLeftPct}%`,
              top: Math.max(4, hovered.y - 6),
              transform: `${tooltipAlign} translateY(-100%)`,
              pointerEvents: 'none',
              zIndex: 10,
              minWidth: 162,
            }}
          >
            <div style={{ fontWeight: 650, marginBottom: 4, fontSize: 12 }}>{hovered.data.term}</div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, fontSize: 11.5 }}>
              <span style={{ opacity: 0.78 }}>学期绩点</span>
              <strong>{formatGpaValue(hovered.data.gpa)}</strong>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, fontSize: 11.5 }}>
              <span style={{ opacity: 0.78 }}>加权均分</span>
              <span>{hovered.data.avgScore ?? '--'} 分</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, fontSize: 11.5 }}>
              <span style={{ opacity: 0.78 }}>修读学分</span>
              <span>
                {hovered.data.credits ?? '--'} 学分{hovered.data.courses ? ` · ${hovered.data.courses}门` : ''}
              </span>
            </div>
          </div>
        )}

        <svg viewBox={`0 0 ${width} ${height}`} style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}>
          <defs>
            <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--dsw-alias-state-business-primary, var(--scu-accent))" stopOpacity="0.2" />
              <stop offset="100%" stopColor="var(--dsw-alias-state-business-primary, var(--scu-accent))" stopOpacity="0" />
            </linearGradient>
          </defs>

          {yTicks.map((v) => {
            const y = getY(v)
            return (
              <g key={v}>
                <line
                  x1={padL}
                  y1={y}
                  x2={width - padR}
                  y2={y}
                  stroke="var(--dsw-alias-border-l1, var(--scu-border))"
                  strokeDasharray="3 3"
                />
                <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="11" fill="var(--scu-text-sub)" className="scu-num">
                  {v.toFixed(1)}
                </text>
              </g>
            )
          })}

          {hovered && (
            <line
              x1={hovered.x}
              y1={padT}
              x2={hovered.x}
              y2={padT + plotH}
              stroke="var(--dsw-alias-border-l3, var(--scu-border-strong))"
              strokeDasharray="3 3"
            />
          )}

          {areaPath && <path d={areaPath} fill={`url(#${areaGradId})`} />}
          {points.length > 1 && (
            <path d={linePath} fill="none" stroke={accentVar} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          )}

          {points.map((p, idx) => {
            const isHovered = hoveredIdx === idx
            const isSelected = selectedTerm === p.data.term
            const active = isHovered || isSelected
            return (
              <g
                key={p.data.term || idx}
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
                onClick={() => onSelectTerm?.(isSelected ? 'ALL' : p.data.term)}
              >
                <circle cx={p.x} cy={p.y} r="14" fill="transparent" />
                {active && (
                  <circle
                    cx={p.x}
                    cy={p.y}
                    r="9"
                    fill={accentVar}
                    fillOpacity="0.14"
                  />
                )}
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={active ? 5.2 : 3.8}
                  fill={accentVar}
                  stroke={surfaceVar}
                  strokeWidth="2"
                />
                <text
                  x={p.x}
                  y={height - 8}
                  textAnchor="middle"
                  fontSize="11"
                  fill={active ? accentVar : 'var(--scu-text-sub)'}
                  fontWeight={active ? 600 : 400}
                  className="scu-num"
                >
                  {String(p.data?.term || '').replace(/20(\d{2})-20(\d{2})/, '$1-$2')}
                </text>
              </g>
            )
          })}
        </svg>
      </div>
    </div>
  )
}

export function GradesView({ onRequireLogin }) {
  const { toast } = useToast()

  const cachedGrades = useMemo(() => SCU_CACHE.get('grades'), [])
  const [loading, setLoading] = useState(!cachedGrades?.data?.grades)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState(() => cachedGrades?.data || { grades: [], terms: [], termStats: [] })
  const [selectedTerm, setSelectedTerm] = useState('ALL')
  const [scope, setScope] = useState('ALL')
  const [searchKw, setSearchKw] = useState('')
  const [sortConfig, setSortConfig] = useState({ key: null, dir: 'desc' })
  const [cacheNotice, setCacheNotice] = useState(() =>
    cachedGrades?.data?.grades ? `缓存快照 · ${cachedGrades.updatedAt}` : ''
  )
  const [exporting, setExporting] = useState(false)

  const fetchGrades = useCallback(
    async (silent = false, force = false) => {
      if (force) setRefreshing(true)
      else if (!silent) setLoading(true)
      setError('')
      try {
        const resp = await apiFetch(`/api/grades${force ? '?refresh=true' : ''}`)
        const d = await safeReadJson(resp, {})
        if (resp.status === 401) {
          const cached = SCU_CACHE.get('grades')
          if (silent && cached?.data?.grades) {
            setData(cached.data)
            setCacheNotice(`会话待续期 · 离线快照 ${cached.updatedAt}`)
            return
          }
          return onRequireLogin()
        }
        if (!resp.ok) throw new Error(d.detail || '获取成绩失败')
        setData({ ...d, grades: safeArray(d.grades), terms: safeArray(d.terms), termStats: safeArray(d.termStats) })
        SCU_CACHE.set('grades', d)
        setCacheNotice('')
        if (force) toast.success('成绩数据已同步更新')
      } catch (e) {
        const cached = SCU_CACHE.get('grades')
        if (cached?.data?.grades) {
          setData(cached.data)
          setCacheNotice(`离线快照 · ${cached.updatedAt}`)
          if (force) toast.warning('网络同步失败，已展示本地缓存快照')
        } else {
          setError(e.message || '获取成绩异常')
        }
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [onRequireLogin, toast]
  )

  useEffect(() => {
    if (cachedGrades?.data?.grades) {
      fetchGrades(true, false)
    } else {
      fetchGrades(false, false)
    }
  }, [fetchGrades, cachedGrades])

  const allGrades = safeArray(data?.grades)
  const filtered = useMemo(() => {
    const kw = searchKw.trim().toLowerCase()
    return allGrades.filter((g) => {
      if (scope === 'REQUIRED' && !g.isRequired) return false
      if (selectedTerm !== 'ALL' && g.term !== selectedTerm) return false
      if (kw && !`${g.name} ${g.code}`.toLowerCase().includes(kw)) return false
      return true
    })
  }, [allGrades, scope, selectedTerm, searchKw])

  const sortedGrades = useMemo(() => {
    if (!sortConfig.key) return filtered
    const factor = sortConfig.dir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      switch (sortConfig.key) {
        case 'term':
          return String(a.term || '').localeCompare(String(b.term || '')) * factor
        case 'credit':
          return ((parseFloat(a.credit) || 0) - (parseFloat(b.credit) || 0)) * factor
        case 'score':
          return (getSortableScore(a) - getSortableScore(b)) * factor
        case 'gpa':
          return ((parseFloat(a.gpa) || 0) - (parseFloat(b.gpa) || 0)) * factor
        default:
          return 0
      }
    })
  }, [filtered, sortConfig])

  const toggleSort = (key) => {
    setSortConfig((prev) => {
      if (prev.key !== key) return { key, dir: 'desc' }
      if (prev.dir === 'desc') return { key, dir: 'asc' }
      return { key: null, dir: 'desc' }
    })
  }

  const isReq = scope === 'REQUIRED'
  const isSubFiltered = selectedTerm !== 'ALL' || Boolean(searchKw.trim())

  // 顶部 KPI 实时联动当前筛选范围，同时保留全期基准对比
  const kpiStats = useMemo(() => {
    const baseGpa = isReq ? data.requiredGpa : data.overallGpa
    const baseScore = isReq ? data.requiredAvgScore : data.overallAvgScore
    const baseCredit = isReq ? data.requiredCredit : data.totalCredit
    const baseCount = isReq ? data.requiredCourses : data.totalCourses

    if (!isSubFiltered) {
      return {
        gpa: formatGpaValue(baseGpa),
        score: baseScore ?? '--',
        credit: baseCredit ?? '--',
        count: baseCount ?? filtered.length,
        title: isReq ? '保研 / 评优必修课加权' : '全科综合加权均分',
        baselineNote: isReq && data.overallGpa != null ? `全科综合基准 GPA ${formatGpaValue(data.overallGpa)}` : '',
      }
    }

    let creditSum = 0
    let gpaWeighted = 0
    let scoreCreditSum = 0
    let scoreWeighted = 0

    // 全期搜索跳过已被重修覆盖的历史挂科记录；单学期筛选按课程去重择优
    const effectiveList = []
    if (selectedTerm === 'ALL') {
      filtered.forEach((g) => {
        if (!g.isRetakeReplaced) effectiveList.push(g)
      })
    } else {
      const byCourse = new Map()
      filtered.forEach((g) => {
        const key = g.courseNumber || g.name || g.code
        const prev = byCourse.get(key)
        if (!prev) {
          byCourse.set(key, g)
          return
        }
        const prevPass = isGradePassed(prev) ? 1 : 0
        const curPass = isGradePassed(g) ? 1 : 0
        const prevGpa = parseFloat(prev.gpa) || 0
        const curGpa = parseFloat(g.gpa) || 0
        if (curPass > prevPass || (curPass === prevPass && (curGpa > prevGpa || (curGpa === prevGpa && getSortableScore(g) > getSortableScore(prev))))) {
          byCourse.set(key, g)
        }
      })
      byCourse.forEach((v) => effectiveList.push(v))
    }

    effectiveList.forEach((g) => {
      const cred = parseFloat(g.credit) || 0
      const gpaVal = parseFloat(g.gpa)
      if (cred > 0) {
        creditSum += cred
        if (!Number.isNaN(gpaVal)) gpaWeighted += gpaVal * cred
        const rawScoreNum = parseFloat(g.rawScore ?? g.score)
        if (!Number.isNaN(rawScoreNum)) {
          scoreCreditSum += cred
          scoreWeighted += rawScoreNum * cred
        }
      }
    })

    const curGpaNum = creditSum > 0 ? gpaWeighted / creditSum : null
    const curScoreStr = scoreCreditSum > 0 ? (scoreWeighted / scoreCreditSum).toFixed(2) : '--'
    const baseGpaNum = parseFloat(baseGpa)
    let deltaText = ''
    if (curGpaNum !== null && !Number.isNaN(baseGpaNum)) {
      const diff = curGpaNum - baseGpaNum
      const sign = diff > 0.004 ? '+' : ''
      deltaText = `全期基准 ${baseGpaNum.toFixed(2)} (${Math.abs(diff) < 0.005 ? '持平' : `${sign}${diff.toFixed(2)}`})`
    }

    const scopeLabel = isReq ? '必修课' : '全科'
    const termLabel = selectedTerm !== 'ALL' ? selectedTerm : '搜索筛选'

    return {
      gpa: curGpaNum !== null ? curGpaNum.toFixed(2) : '--',
      score: curScoreStr,
      credit: creditSum.toFixed(1),
      count: effectiveList.length,
      title: `${termLabel} · ${scopeLabel}加权`,
      baselineNote: deltaText,
    }
  }, [isReq, isSubFiltered, data, filtered, selectedTerm])

  const dist = useMemo(() => {
    const buckets = [
      { label: '90-100 / A', color: 'var(--dsw-alias-state-success-primary, var(--scu-green))', count: 0 },
      { label: '80-89 / B', color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))', count: 0 },
      { label: '70-79 / C', color: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--scu-accent)) 62%, var(--dsw-alias-state-success-primary, var(--scu-green)))', count: 0 },
      { label: '60-69 / D', color: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))', count: 0 },
      { label: '<60 / F', color: 'var(--dsw-alias-state-error-primary, var(--scu-red))', count: 0 },
    ]
    filtered.forEach((g) => {
      const idx = getGradeBucketIndex(g)
      buckets[idx].count += 1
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
      toast.success(isReq ? '保研必修成绩单 CSV 已开始下载' : '全量成绩单 CSV 已开始下载')
    } catch (e) {
      const msg = e.message || '导出成绩 CSV 失败'
      toast.error(msg)
      setError(msg)
    } finally {
      setExporting(false)
    }
  }

  const renderSortIcon = (key) => {
    const active = sortConfig.key === key
    return (
      <span style={{ display: 'inline-flex', verticalAlign: 'middle', marginLeft: 4, opacity: active ? 1 : 0.4 }}>
        {active && sortConfig.dir === 'asc' ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
      </span>
    )
  }

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ gap: 8, flexWrap: 'wrap' }}>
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
            style={{ width: 170, padding: '5px 10px', fontSize: 12 }}
            value={selectedTerm}
            onChange={(e) => setSelectedTerm(e.target.value)}
            aria-label="选择学期"
          >
            <option value="ALL">全部学期</option>
            {(data.terms || []).map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          {selectedTerm !== 'ALL' && (
            <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={() => setSelectedTerm('ALL')}>
              查看全期
            </button>
          )}
          {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
        </div>

        <div className="scu-toolbar-group" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', width: 168 }}>
            <SearchIcon
              size={13}
              style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }}
            />
            <input
              className="scu-input"
              style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5, fontSize: 12 }}
              placeholder="搜课程名 / 代码..."
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="scu-btn scu-btn--sm"
            onClick={handleExportCsv}
            disabled={exporting || allGrades.length === 0}
          >
            <DownloadIcon size={13} /> {exporting ? '导出中...' : '导出 CSV'}
          </button>
          <button type="button" className="scu-btn scu-btn--sm" onClick={() => fetchGrades(false, true)} disabled={refreshing}>
            <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchGrades(false, true)} />

      {loading && allGrades.length === 0 ? (
        <SkeletonCards count={3} height={110} />
      ) : allGrades.length === 0 ? (
        <EmptyState icon={<ChartIcon size={28} />} title="暂无成绩记录" subtitle="教务系统暂未返回已发布课程成绩" />
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 14, marginBottom: 16 }}>
            <div className="scu-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
              <GpaRing
                gpa={kpiStats.gpa}
                score={kpiStats.score}
                title={kpiStats.title}
                baselineNote={kpiStats.baselineNote}
              />
              <div style={{ textAlign: 'right', fontSize: 12, color: 'var(--scu-text-sub)', flexShrink: 0 }}>
                <div>{isSubFiltered ? '筛选学分' : '已修学分'}</div>
                <div className="scu-num" style={{ fontSize: 18, fontWeight: 700, color: 'var(--scu-text)', marginBottom: 8 }}>
                  {kpiStats.credit}
                </div>
                <div>课程门数</div>
                <div className="scu-num" style={{ fontSize: 15, fontWeight: 600, color: 'var(--scu-text)' }}>
                  {kpiStats.count} 门
                </div>
              </div>
            </div>

            <div className="scu-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>成绩分段分布</span>
                <span className="scu-num" style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>
                  当前 {filtered.length} 门
                </span>
              </div>
              <div
                style={{
                  display: 'flex',
                  height: 10,
                  borderRadius: 999,
                  cornerShape: 'round',
                  overflow: 'hidden',
                  background: 'var(--scu-surface-sub)',
                  gap: 1,
                }}
              >
                {dist.map((b) =>
                  b.count > 0 ? (
                    <div
                      key={b.label}
                      style={{
                        width: `${(b.count / filtered.length) * 100}%`,
                        background: b.color,
                        transition: 'width 0.3s ease',
                      }}
                      title={`${b.label}: ${b.count} 门`}
                    />
                  ) : null
                )}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, fontSize: 11.5 }}>
                {dist.map((b) => (
                  <span key={b.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--scu-text-sub)' }} className="scu-num">
                    <span
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        cornerShape: 'round',
                        background: b.color,
                      }}
                    />
                    <span>{b.label}</span>
                    <strong style={{ color: 'var(--scu-text)' }}>{b.count}</strong>
                  </span>
                ))}
              </div>
            </div>
          </div>

          {data.termStats?.length > 0 && (
            <div style={{ marginBottom: 16 }}>
              <TermTrendChart
                termStats={data.termStats}
                selectedTerm={selectedTerm}
                onSelectTerm={(term) => setSelectedTerm(term)}
              />
            </div>
          )}

          {sortedGrades.length === 0 ? (
            <EmptyState
              icon={<SearchIcon size={26} />}
              title="没有匹配的成绩记录"
              subtitle="请尝试清空关键词或切换学期 / 课程性质筛选"
              action={
                <button
                  type="button"
                  className="scu-btn"
                  onClick={() => {
                    setSelectedTerm('ALL')
                    setScope('ALL')
                    setSearchKw('')
                  }}
                >
                  重置筛选条件
                </button>
              }
            />
          ) : (
            <div className="scu-table-wrap">
              <table className="scu-table">
                <thead>
                  <tr>
                    <th>课程名称</th>
                    <th className={`scu-th-sortable ${sortConfig.key === 'term' ? 'is-sorted' : ''}`} onClick={() => toggleSort('term')}>
                      学期{renderSortIcon('term')}
                    </th>
                    <th>性质</th>
                    <th className={`scu-th-sortable ${sortConfig.key === 'credit' ? 'is-sorted' : ''}`} onClick={() => toggleSort('credit')}>
                      学分{renderSortIcon('credit')}
                    </th>
                    <th className={`scu-th-sortable ${sortConfig.key === 'score' ? 'is-sorted' : ''}`} onClick={() => toggleSort('score')}>
                      成绩{renderSortIcon('score')}
                    </th>
                    <th className={`scu-th-sortable ${sortConfig.key === 'gpa' ? 'is-sorted' : ''}`} onClick={() => toggleSort('gpa')}>
                      绩点{renderSortIcon('gpa')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sortedGrades.map((g, i) => {
                    const pass = isGradePassed(g)
                    const replaced = Boolean(g.isRetakeReplaced)
                    const showLevelSuffix = g.gradeLevel && String(g.gradeLevel).trim() !== String(g.score).trim()
                    return (
                      <tr key={`${g.code || i}_${g.term || ''}_${i}`} style={replaced ? { opacity: 0.65 } : undefined}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 600, fontSize: 13 }}>{g.name}</span>
                            {replaced && (
                              <span
                                className="scu-badge"
                                style={{ fontSize: 10.5 }}
                                title="同课程已有更高有效成绩，本条历史记录不重复计入 GPA 与总学分"
                              >
                                已重修覆盖
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)' }} className="scu-num">
                            {g.code}
                          </div>
                        </td>
                        <td style={{ fontSize: 12, color: 'var(--scu-text-sub)' }} className="scu-num">
                          {g.term}
                        </td>
                        <td>
                          <span className={`scu-badge ${g.isRequired ? 'scu-badge--blue' : ''}`}>
                            {g.property || (g.isRequired ? '必修' : '选修')}
                          </span>
                        </td>
                        <td className="scu-num">{g.credit}</td>
                        <td
                          className="scu-num"
                          style={{
                            fontWeight: 650,
                            color: pass ? 'var(--scu-text)' : 'var(--dsw-alias-state-error-primary, var(--scu-red))',
                          }}
                        >
                          {g.score}
                          {showLevelSuffix ? (
                            <span style={{ fontWeight: 500, fontSize: 12, color: pass ? 'var(--scu-text-sub)' : 'inherit', marginLeft: 4 }}>
                              ({g.gradeLevel})
                            </span>
                          ) : null}
                        </td>
                        <td
                          className="scu-num"
                          style={{
                            fontWeight: 600,
                            color: pass
                              ? 'var(--dsw-alias-state-business-primary, var(--scu-accent))'
                              : 'var(--dsw-alias-state-error-primary, var(--scu-red))',
                          }}
                        >
                          {formatGpaValue(g.gpa)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  )
}
