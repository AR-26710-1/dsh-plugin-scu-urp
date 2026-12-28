import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { apiFetch, safeReadJson, SCU_CACHE } from '../api.js'
import { scoreToScuGpa, safeFixed, safeArray } from '../utils.js'
import {
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CompassIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
  XIcon,
} from '../icons.jsx'
import { Modal, SkeletonCards, ErrorBanner, EmptyState, useToast } from '../components/UiPrimitives.jsx'

const DISMISSED_STORAGE_KEY = 'scu_study_plan_dismissed_v1'

function clampScore(val) {
  const num = Number(val)
  if (Number.isNaN(num)) return 0
  return Math.max(0, Math.min(100, Math.round(num)))
}

function formatDelta(diff) {
  if (!Number.isFinite(diff) || Math.abs(diff) < 0.005) return '0.00'
  return diff > 0 ? `+${diff.toFixed(2)}` : diff.toFixed(2)
}

function getCourseDismissKey(course) {
  if (!course) return ''
  if (course.courseCode) return `code:${course.courseCode}`
  if (course.courseNumber) return `code:${course.courseNumber}`
  return `name:${course.name || ''}`
}

function loadDismissedKeys() {
  try {
    const raw = localStorage.getItem(DISMISSED_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x) : []
  } catch {
    return []
  }
}

export function StudyPlanView({ onRequireLogin }) {
  const { toast } = useToast()

  const cachedPlan = useMemo(() => SCU_CACHE.get('studyPlan'), [])
  const [loading, setLoading] = useState(!cachedPlan?.data)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [data, setData] = useState(() => cachedPlan?.data || null)
  const [cacheNotice, setCacheNotice] = useState(() =>
    cachedPlan?.data ? `缓存快照 · ${cachedPlan.updatedAt}` : ''
  )

  const [simScores, setSimScores] = useState({})
  const [activeInProgressIds, setActiveInProgressIds] = useState([])
  const [retakeIds, setRetakeIds] = useState([])
  const [activePendingIds, setActivePendingIds] = useState([])
  const [customCourses, setCustomCourses] = useState([])
  const [dismissedKeys, setDismissedKeys] = useState(() => loadDismissedKeys())

  const [showCustomModal, setShowCustomModal] = useState(false)
  const [customForm, setCustomForm] = useState({ name: '', credit: 3.0, isRequired: true, score: 85 })
  const [showGroupsPanel, setShowGroupsPanel] = useState(false)
  const [selectedGroupId, setSelectedGroupId] = useState('')

  const [statusFilter, setStatusFilter] = useState('ALL')
  const [propertyFilter, setPropertyFilter] = useState('ALL')
  const [searchKw, setSearchKw] = useState('')

  const initDefaultScores = useCallback((d) => {
    setSimScores((prev) => {
      const next = { ...prev }
      ;(d?.inProgressCourses || []).forEach((c) => {
        if (next[c.id] === undefined) next[c.id] = clampScore(c.score ?? 85)
      })
      ;(d?.pendingCourses || []).forEach((c) => {
        if (next[c.id] === undefined) next[c.id] = clampScore(c.score ?? 85)
      })
      ;(d?.satisfiedCourses || []).forEach((c) => {
        if (next[c.id] === undefined) next[c.id] = clampScore(c.score ?? 85)
      })
      return next
    })
  }, [])

  const fetchPlan = useCallback(
    async (silent = false, force = false) => {
      if (force) setRefreshing(true)
      else if (!silent) setLoading(true)
      setError('')
      try {
        const resp = await apiFetch(`/api/program/scheme${force ? '?refresh=true' : ''}`)
        const d = await safeReadJson(resp, {})
        if (resp.status === 401) {
          const cached = SCU_CACHE.get('studyPlan')
          if (silent && cached?.data) {
            setData(cached.data)
            initDefaultScores(cached.data)
            setCacheNotice(`会话待续期 · 离线快照 ${cached.updatedAt}`)
            return
          }
          return onRequireLogin()
        }
        if (!resp.ok) throw new Error(d.detail || '获取培养方案失败')
        setData(d)
        SCU_CACHE.set('studyPlan', d)
        setCacheNotice('')
        initDefaultScores(d)
        if (force) toast.success('培养方案与课组达标状态已刷新')
      } catch (e) {
        const cached = SCU_CACHE.get('studyPlan')
        if (cached?.data) {
          setData(cached.data)
          initDefaultScores(cached.data)
          setCacheNotice(`离线快照 · ${cached.updatedAt}`)
          if (force) toast.warning('网络同步失败，已保留本地缓存快照')
        } else {
          setError(e.message || '获取培养方案异常')
        }
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [onRequireLogin, initDefaultScores, toast]
  )

  useEffect(() => {
    if (cachedPlan?.data) {
      initDefaultScores(cachedPlan.data)
      fetchPlan(true, false)
    } else {
      fetchPlan(false, false)
    }
  }, [fetchPlan, cachedPlan, initDefaultScores])

  // 拆分基准统计计算：仅依赖 data，滑块拖动时绝不重复遍历历史成绩
  const baseline = useMemo(() => {
    if (!data) {
      return { overallGpa: 0, requiredGpa: 0, overallAvg: 0, requiredAvg: 0, bCred: 0, bScore: 0, bGpa: 0, brCred: 0, brScore: 0, brGpa: 0 }
    }
    let bCred = 0, bScore = 0, bGpa = 0
    let brCred = 0, brScore = 0, brGpa = 0
    ;(data.completedCourses || []).forEach((c) => {
      const cred = Number(c.credit) || 0
      const rawScore = Number(c.score) || 0
      const rawGpa =
        c.gpa !== undefined && c.gpa !== null && !Number.isNaN(Number(c.gpa))
          ? Number(c.gpa)
          : scoreToScuGpa(rawScore)
      bCred += cred
      bScore += rawScore * cred
      bGpa += rawGpa * cred
      if (c.isRequired) {
        brCred += cred
        brScore += rawScore * cred
        brGpa += rawGpa * cred
      }
    })
    const computedBaseOverallGpa = bCred > 0 ? Number((bGpa / bCred).toFixed(2)) : 0
    const computedBaseReqGpa = brCred > 0 ? Number((brGpa / brCred).toFixed(2)) : 0
    return {
      overallGpa: data.baseStats?.overallGpa ?? computedBaseOverallGpa,
      requiredGpa: data.baseStats?.requiredGpa ?? computedBaseReqGpa,
      overallAvg: bCred > 0 ? Number((bScore / bCred).toFixed(2)) : (data.baseStats?.overallAvg ?? 0),
      requiredAvg: brCred > 0 ? Number((brScore / brCred).toFixed(2)) : (data.baseStats?.requiredAvg ?? 0),
      bCred, bScore, bGpa, brCred, brScore, brGpa,
    }
  }, [data])

  const retakeSet = useMemo(() => new Set(retakeIds), [retakeIds])
  const activeInProgressSet = useMemo(() => new Set(activeInProgressIds), [activeInProgressIds])
  const activePendingSet = useMemo(() => new Set(activePendingIds), [activePendingIds])
  const dismissedKeySet = useMemo(() => new Set(dismissedKeys), [dismissedKeys])

  const { activePendingCourses, satisfiedCourses } = useMemo(() => {
    const rawPending = data?.pendingCourses || []
    const backendSatisfied = data?.satisfiedCourses || []
    const activePend = []
    const userDismissed = []

    rawPending.forEach((c) => {
      const key = getCourseDismissKey(c)
      if (dismissedKeySet.has(key)) {
        userDismissed.push({
          ...c,
          status: 'SATISFIED',
          isUserDismissed: true,
          satisfiedBy: 'USER',
          satisfiedReason: '已手动标记为无需修读 / 已满足要求',
        })
      } else {
        activePend.push(c)
      }
    })

    return {
      activePendingCourses: activePend,
      satisfiedCourses: [...backendSatisfied, ...userDismissed],
    }
  }, [data, dismissedKeySet])

  // 当已满足列表被全部恢复清空时，自动离开 SATISFIED 分栏
  useEffect(() => {
    if (statusFilter === 'SATISFIED' && satisfiedCourses.length === 0) {
      setStatusFilter('ALL')
    }
  }, [statusFilter, satisfiedCourses.length])

  // 计算实时预测统计（O(1) Set 查找，滑块高频拖动 60fps 零卡顿）
  const { sim, activeSimCount, simSatisfiedGroupIds } = useMemo(() => {
    if (!data) {
      return {
        sim: { overallAvg: '0.00', reqAvg: '0.00', overallGpa: '0.00', reqGpa: '0.00', totalCredit: '0.0', reqCredit: '0.0' },
        activeSimCount: 0,
        simSatisfiedGroupIds: new Set(),
      }
    }

    let tCred = baseline.bCred, tScore = baseline.bScore, tGpa = baseline.bGpa
    let rCred = baseline.brCred, rScore = baseline.brScore, rGpa = baseline.brGpa

    const acc = (c, score, explicitGpa = null) => {
      const cred = Number(c.credit) || 0
      const gpa =
        explicitGpa !== null && explicitGpa !== undefined && !Number.isNaN(Number(explicitGpa))
          ? Number(explicitGpa)
          : scoreToScuGpa(score)
      tCred += cred
      tScore += score * cred
      tGpa += gpa * cred
      if (c.isRequired) {
        rCred += cred
        rScore += score * cred
        rGpa += gpa * cred
      }
    }

    if (retakeSet.size > 0) {
      ;(data.completedCourses || []).forEach((c) => {
        if (!retakeSet.has(c.id)) return
        const cred = Number(c.credit) || 0
        const oldScore = Number(c.score) || 0
        const oldGpa =
          c.gpa !== undefined && c.gpa !== null && !Number.isNaN(Number(c.gpa))
            ? Number(c.gpa)
            : scoreToScuGpa(oldScore)
        const newScore = clampScore(simScores[c.id] ?? c.score ?? 85)
        const newGpa = scoreToScuGpa(newScore)
        tScore += (newScore - oldScore) * cred
        tGpa += (newGpa - oldGpa) * cred
        if (c.isRequired) {
          rScore += (newScore - oldScore) * cred
          rGpa += (newGpa - oldGpa) * cred
        }
      })
    }

    if (activeInProgressSet.size > 0) {
      ;(data.inProgressCourses || []).forEach((c) => {
        if (activeInProgressSet.has(c.id)) {
          acc(c, clampScore(simScores[c.id] ?? c.score ?? 85), null)
        }
      })
    }

    const simGroupAdded = {}
    if (activePendingSet.size > 0) {
      ;(data.pendingCourses || []).forEach((c) => {
        if (!activePendingSet.has(c.id)) return
        acc(c, clampScore(simScores[c.id] ?? c.score ?? 85), null)
        if (c.groupId && c.isChoiceGroup) {
          const g = simGroupAdded[c.groupId] || {
            credits: Number(c.groupEarnedCredits) || 0,
            count: Number(c.groupEarnedCount) || 0,
            minCred: Number(c.groupMinCredits) || 0,
            minCnt: Number(c.groupMinCount) || 0,
          }
          g.credits += Number(c.credit) || 0
          g.count += 1
          simGroupAdded[c.groupId] = g
        }
      })
      ;(data.satisfiedCourses || []).forEach((c) => {
        if (activePendingSet.has(c.id)) {
          acc(c, clampScore(simScores[c.id] ?? c.score ?? 85), null)
        }
      })
    }

    const satGrpIds = new Set()
    Object.entries(simGroupAdded).forEach(([gid, st]) => {
      if ((st.minCred > 0 && st.credits >= st.minCred - 1e-6) || (st.minCnt > 0 && st.count >= st.minCnt)) {
        satGrpIds.add(gid)
      }
    })

    customCourses.forEach((c) => {
      acc(c, clampScore(c.score ?? 85), null)
    })

    const count =
      activeInProgressSet.size + retakeSet.size + activePendingSet.size + customCourses.length

    return {
      sim: {
        overallAvg: tCred > 0 ? (tScore / tCred).toFixed(2) : '0.00',
        reqAvg: rCred > 0 ? (rScore / rCred).toFixed(2) : '0.00',
        overallGpa: tCred > 0 ? (tGpa / tCred).toFixed(2) : '0.00',
        reqGpa: rCred > 0 ? (rGpa / rCred).toFixed(2) : '0.00',
        totalCredit: tCred.toFixed(1),
        reqCredit: rCred.toFixed(1),
      },
      activeSimCount: count,
      simSatisfiedGroupIds: satGrpIds,
    }
  }, [data, baseline, simScores, activeInProgressSet, retakeSet, activePendingSet, customCourses])

  const deltaGpaNum = activeSimCount === 0 ? 0 : parseFloat(sim.overallGpa) - (baseline.overallGpa || 0)
  const deltaReqGpaNum = activeSimCount === 0 ? 0 : parseFloat(sim.reqGpa) - (baseline.requiredGpa || 0)
  const deltaGpaStr = formatDelta(deltaGpaNum)
  const deltaReqGpaStr = formatDelta(deltaReqGpaNum)

  const counts = useMemo(() => {
    const inProg = data?.inProgressCourses?.length || 0
    const pending = activePendingCourses.length
    const satisfied = satisfiedCourses.length
    const completed = data?.completedCourses?.length || 0
    const custom = customCourses.length
    return {
      all: inProg + pending + completed + custom,
      inProgress: inProg,
      pending,
      satisfied,
      completed,
      custom,
    }
  }, [data, activePendingCourses.length, satisfiedCourses.length, customCourses.length])

  const courseGroups = useMemo(() => safeArray(data?.courseGroups), [data])
  const selectedGroup = useMemo(
    () => courseGroups.find((g) => g.id === selectedGroupId) || null,
    [courseGroups, selectedGroupId]
  )
  const satisfiedGroupCount = useMemo(
    () => courseGroups.filter((g) => g.isSatisfied).length,
    [courseGroups]
  )

  const displayCourses = useMemo(() => {
    if (!data) return []
    const inProgMapped = (data.inProgressCourses || []).map((c) => ({
      ...c,
      currentSimScore: clampScore(simScores[c.id] ?? c.score ?? 85),
      isIncludedInSim: activeInProgressSet.has(c.id),
    }))
    const pendingMapped = activePendingCourses.map((c) => ({
      ...c,
      currentSimScore: clampScore(simScores[c.id] ?? c.score ?? 85),
      isIncludedInSim: activePendingSet.has(c.id),
      isSimGroupSatisfied: Boolean(c.groupId && !activePendingSet.has(c.id) && simSatisfiedGroupIds.has(c.groupId)),
    }))
    const satisfiedMapped = satisfiedCourses.map((c) => ({
      ...c,
      currentSimScore: clampScore(simScores[c.id] ?? c.score ?? 85),
      isIncludedInSim: activePendingSet.has(c.id),
    }))
    const customMapped = customCourses.map((c) => ({
      ...c,
      currentSimScore: clampScore(c.score ?? 85),
      isCustom: true,
      isIncludedInSim: true,
    }))
    const completedMapped = (data.completedCourses || []).map((c) => ({
      ...c,
      currentSimScore: clampScore(simScores[c.id] ?? c.score ?? 85),
      isRetake: retakeSet.has(c.id),
    }))

    // 默认在「全部/待修」中彻底剔除已满足课程；仅在切换到「已满足」或点选特定课组卡片时展示已满足课程
    const includeSatisfiedInAll = Boolean(selectedGroupId)
    const list =
      statusFilter === 'SATISFIED'
        ? satisfiedMapped
        : [
            ...inProgMapped,
            ...pendingMapped,
            ...(includeSatisfiedInAll ? satisfiedMapped : []),
            ...customMapped,
            ...completedMapped,
          ]

    const kw = searchKw.trim().toLowerCase()
    return list.filter((c) => {
      if (selectedGroupId && c.groupId !== selectedGroupId) return false
      if (statusFilter !== 'ALL' && statusFilter !== 'SATISFIED') {
        if (statusFilter === 'CUSTOM_SIM' && !c.isCustom) return false
        if (statusFilter === 'COMPLETED' && c.status !== 'COMPLETED' && c.status !== 'FAILED') return false
        if (statusFilter !== 'CUSTOM_SIM' && statusFilter !== 'COMPLETED' && c.status !== statusFilter) return false
      }
      if (propertyFilter === 'REQUIRED' && !c.isRequired) return false
      if (propertyFilter === 'ELECTIVE' && c.isRequired) return false
      if (kw) {
        const hay = `${c.name || ''} ${c.groupDisplayName || c.groupName || ''} ${c.satisfiedReason || ''}`.toLowerCase()
        if (!hay.includes(kw)) return false
      }
      return true
    })
  }, [
    data,
    simScores,
    activeInProgressSet,
    activePendingSet,
    simSatisfiedGroupIds,
    activePendingCourses,
    satisfiedCourses,
    customCourses,
    retakeSet,
    selectedGroupId,
    statusFilter,
    propertyFilter,
    searchKw,
  ])

  const handleScoreChange = (course, rawVal) => {
    const val = clampScore(rawVal)
    if (course.isCustom) {
      setCustomCourses((prev) => prev.map((x) => (x.id === course.id ? { ...x, score: val } : x)))
      return
    }
    setSimScores((prev) => ({ ...prev, [course.id]: val }))
    if (course.status === 'IN_PROGRESS' && !activeInProgressIds.includes(course.id)) {
      setActiveInProgressIds((prev) => [...prev, course.id])
    }
  }

  const toggleDismissCourse = (course) => {
    const key = getCourseDismissKey(course)
    if (!key) return
    const exists = dismissedKeySet.has(key)
    const next = exists ? dismissedKeys.filter((k) => k !== key) : [...dismissedKeys, key]
    setDismissedKeys(next)
    try {
      localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // ignore storage quota errors
    }
    if (!exists) {
      setActivePendingIds((prev) => prev.filter((id) => id !== course.id))
      toast.success(`已将《${course.name}》标记为无需修读，移入「免修」列表`)
    } else {
      toast.info(`已将《${course.name}》恢复至待修清单`)
    }
  }

  const batchPreset = (val) => {
    const inProgIds = (data?.inProgressCourses || []).map((c) => c.id)
    if (inProgIds.length === 0 && activePendingIds.length === 0 && retakeIds.length === 0) {
      toast.info('当前暂无在读或已纳入模拟的课程，可先在下方纳入待修课或添加自选课')
      return
    }
    setActiveInProgressIds((prev) => Array.from(new Set([...prev, ...inProgIds])))
    setSimScores((prev) => {
      const next = { ...prev }
      inProgIds.forEach((id) => {
        next[id] = val
      })
      activePendingIds.forEach((id) => {
        next[id] = val
      })
      retakeIds.forEach((id) => {
        next[id] = val
      })
      return next
    })
    toast.success(`已将全部在读及模拟课程统一设为 ${val} 分 (GPA ${scoreToScuGpa(val).toFixed(1)})`)
  }

  const resetSim = () => {
    const next = {}
    ;(data?.inProgressCourses || []).forEach((c) => {
      next[c.id] = clampScore(c.score ?? 85)
    })
    ;(data?.pendingCourses || []).forEach((c) => {
      next[c.id] = clampScore(c.score ?? 85)
    })
    ;(data?.satisfiedCourses || []).forEach((c) => {
      next[c.id] = clampScore(c.score ?? 85)
    })
    setSimScores(next)
    setActiveInProgressIds([])
    setRetakeIds([])
    setActivePendingIds([])
    setCustomCourses([])
    toast.info('已重置全部模拟项，恢复至教务基准成绩')
  }

  const handleAddCustomCourse = () => {
    if (!customForm.name.trim()) {
      toast.warning('请填写模拟课程名称')
      return
    }
    const safeScore = clampScore(customForm.score)
    const safeCredit = Math.max(0.5, Number(customForm.credit) || 2)
    const newItem = {
      id: `custom-${Date.now()}`,
      name: customForm.name.trim(),
      credit: safeCredit,
      isRequired: customForm.isRequired,
      score: safeScore,
      status: 'CUSTOM_SIM',
    }
    setCustomCourses((prev) => [newItem, ...prev])
    setCustomForm({ name: '', credit: 3.0, isRequired: true, score: 85 })
    setShowCustomModal(false)
    toast.success(`已添加模拟课程《${newItem.name}》(${safeCredit} 学分 · ${safeScore} 分)`)
  }

  const completedCredit = data?.completedCredits || 0
  const inProgressCredit = data?.inProgressCredits || 0
  const reqTotalCredit = data?.requiredTotalCredits || 165
  const progressPct =
    reqTotalCredit > 0 ? Math.min(100, Math.round(((completedCredit + inProgressCredit) / reqTotalCredit) * 100)) : 0

  if (loading && !data) return <SkeletonCards count={4} height={110} />

  const deltaBadgeClass = (diff) => {
    if (Math.abs(diff) < 0.005) return 'scu-badge'
    return diff > 0 ? 'scu-badge scu-badge--green' : 'scu-badge scu-badge--red'
  }

  return (
    <div className="scu-fade-in">
      {/* 顶部方案概览条 */}
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ gap: 10 }}>
          <CompassIcon size={17} style={{ color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))' }} />
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 14, fontWeight: 650 }}>{data?.programName || '四川大学培养方案'}</span>
              {activeSimCount > 0 && (
                <span className="scu-badge scu-badge--blue scu-num">已纳入 {activeSimCount} 门测算</span>
              )}
              {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
            </div>
            <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginTop: 2 }} className="scu-num">
              毕业要求 {reqTotalCredit} 学分 · 已修 {completedCredit} · 在读 {inProgressCredit} ({progressPct}%)
            </div>
          </div>
        </div>

        <div className="scu-toolbar-group" style={{ gap: 8 }}>
          <button type="button" className="scu-btn scu-btn--sm" onClick={() => setShowCustomModal(true)}>
            <PlusIcon size={13} /> 自选模拟课
          </button>
          <button type="button" className="scu-btn scu-btn--sm" onClick={() => fetchPlan(false, true)} disabled={refreshing}>
            <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchPlan(false, true)} />

      {/* 模拟器核心 KPI */}
      <div className="scu-kpi-grid">
        <div className="scu-kpi-card">
          <div className="scu-kpi-label">
            <span>预测综合 GPA</span>
            <span className={`${deltaBadgeClass(deltaGpaNum)} scu-num`}>{deltaGpaStr}</span>
          </div>
          <div className="scu-kpi-value" style={{ color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))' }}>
            {sim.overallGpa}
          </div>
          <div className="scu-kpi-sub scu-num">
            加权均分 {sim.overallAvg} · {sim.totalCredit} 学分 · 基准 {Number(baseline.overallGpa || 0).toFixed(2)}
          </div>
        </div>

        <div className="scu-kpi-card">
          <div className="scu-kpi-label">
            <span>预测必修 GPA (保研)</span>
            <span className={`${deltaBadgeClass(deltaReqGpaNum)} scu-num`}>{deltaReqGpaStr}</span>
          </div>
          <div className="scu-kpi-value" style={{ color: 'var(--dsw-alias-state-success-primary, var(--scu-green))' }}>
            {sim.reqGpa}
          </div>
          <div className="scu-kpi-sub scu-num">
            必修均分 {sim.reqAvg} · {sim.reqCredit} 学分 · 基准 {Number(baseline.requiredGpa || 0).toFixed(2)}
          </div>
        </div>

        <div className="scu-kpi-card">
          <div className="scu-kpi-label">
            <span>学业修读进度</span>
            <span className="scu-badge scu-num">{progressPct}%</span>
          </div>
          <div
            style={{
              height: 8,
              background: 'var(--scu-surface-sub)',
              borderRadius: 999,
              cornerShape: 'round',
              overflow: 'hidden',
              margin: '10px 0 8px',
            }}
          >
            <div
              style={{
                width: `${progressPct}%`,
                height: '100%',
                borderRadius: 999,
                cornerShape: 'round',
                background: 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
                transition: 'width 0.35s ease',
              }}
            />
          </div>
          <div className="scu-kpi-sub scu-num">
            已修 {completedCredit} + 在读 {inProgressCredit} / {reqTotalCredit} 学分
          </div>
        </div>
      </div>

      {/* 课组达标与 N选1 自动剔除摘要条 */}
      {(courseGroups.length > 0 || satisfiedCourses.length > 0) && (
        <div
          style={{
            background: 'var(--scu-surface)',
            border: '1px solid var(--scu-border-card)',
            borderRadius: 'var(--scu-radius-lg)',
            padding: '10px 14px',
            marginBottom: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <CheckCircleIcon size={15} style={{ color: 'var(--scu-green)' }} />
              {courseGroups.length > 0 && (
                <span style={{ fontSize: 12.5, fontWeight: 600 }} className="scu-num">
                  课组达标 {satisfiedGroupCount} / {courseGroups.length}
                </span>
              )}
              {satisfiedCourses.length > 0 && (
                <button
                  type="button"
                  className={`scu-badge scu-num ${statusFilter === 'SATISFIED' ? 'scu-badge--blue' : 'scu-badge--green'}`}
                  style={{ cursor: 'pointer', border: 'none' }}
                  onClick={() => {
                    setSelectedGroupId('')
                    setStatusFilter((prev) => (prev === 'SATISFIED' ? 'ALL' : 'SATISFIED'))
                  }}
                  title="点击切换查看已自动剔除或手动标记为无需修读的课程"
                >
                  已自动剔除 {satisfiedCourses.length} 门免修课
                </button>
              )}
              {selectedGroup && (
                <button
                  type="button"
                  className="scu-chip is-active"
                  style={{ padding: '2px 9px', fontSize: 11.5 }}
                  onClick={() => setSelectedGroupId('')}
                >
                  <span>课组筛选: {selectedGroup.fullName || selectedGroup.name}</span>
                  <XIcon size={11} />
                </button>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {satisfiedCourses.length > 0 && (
                <button
                  type="button"
                  className="scu-btn scu-btn--ghost scu-btn--sm"
                  onClick={() => {
                    setSelectedGroupId('')
                    setStatusFilter((prev) => (prev === 'SATISFIED' ? 'ALL' : 'SATISFIED'))
                  }}
                >
                  {statusFilter === 'SATISFIED' ? '返回待修清单' : `查看免修 (${satisfiedCourses.length})`}
                </button>
              )}
              {courseGroups.length > 0 && (
                <button
                  type="button"
                  className="scu-btn scu-btn--sm"
                  onClick={() => setShowGroupsPanel((prev) => !prev)}
                >
                  <span>{showGroupsPanel ? '收起课组进度' : '课组进度'}</span>
                  {showGroupsPanel ? <ChevronUpIcon size={13} /> : <ChevronDownIcon size={13} />}
                </button>
              )}
            </div>
          </div>

          {showGroupsPanel && courseGroups.length > 0 && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(235px, 1fr))',
                gap: 8,
                marginTop: 12,
                paddingTop: 10,
                borderTop: '1px solid var(--scu-border-subtle)',
              }}
            >
              {courseGroups.map((g) => {
                const isSelected = selectedGroupId === g.id
                const minCred = Number(g.minCredits) || 0
                const effCred = Number(g.effectiveCredits) || 0
                const minCnt = Number(g.minCount) || 0
                const passedCnt = Number(g.passedCount) || 0
                const inProgCnt = Number(g.inProgressCount) || 0
                const totalCnt = Number(g.totalCourses) || 0
                const hasMinCred = minCred > 0
                const pct = hasMinCred
                  ? Math.min(100, Math.round((effCred / minCred) * 100))
                  : minCnt > 0
                    ? Math.min(100, Math.round(((passedCnt + inProgCnt) / minCnt) * 100))
                    : totalCnt > 0
                      ? Math.min(100, Math.round(((passedCnt + inProgCnt) / totalCnt) * 100))
                      : g.isSatisfied
                        ? 100
                        : 0

                const badgeCls = g.isSatisfied
                  ? g.satisfiedBy === 'IN_PROGRESS'
                    ? 'scu-badge scu-badge--amber'
                    : 'scu-badge scu-badge--green'
                  : g.isChoiceGroup
                    ? 'scu-badge scu-badge--blue'
                    : 'scu-badge'
                const badgeText = g.isSatisfied
                  ? g.satisfiedBy === 'IN_PROGRESS'
                    ? '在读达标'
                    : '已满足'
                  : g.isChoiceGroup
                    ? '多选待修'
                    : '进行中'

                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      setSelectedGroupId((prev) => (prev === g.id ? '' : g.id))
                      if (statusFilter === 'SATISFIED') setStatusFilter('ALL')
                    }}
                    style={{
                      textAlign: 'left',
                      background: isSelected ? 'var(--scu-accent-soft)' : 'var(--scu-surface-elevated)',
                      border: `1px solid ${isSelected ? 'var(--scu-accent-border)' : 'var(--scu-border)'}`,
                      borderRadius: 'var(--scu-radius-md)',
                      padding: '9px 11px',
                      cursor: 'pointer',
                      color: 'inherit',
                      fontFamily: 'inherit',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={g.fullName || g.name}
                      >
                        {g.fullName || g.name}
                      </span>
                      <span className={badgeCls} style={{ flexShrink: 0 }}>{badgeText}</span>
                    </div>

                    <div
                      style={{
                        height: 5,
                        background: 'var(--scu-surface-sub)',
                        borderRadius: 999,
                        overflow: 'hidden',
                        margin: '7px 0 6px',
                      }}
                    >
                      <div
                        style={{
                          width: `${pct}%`,
                          height: '100%',
                          background: g.isSatisfied
                            ? g.satisfiedBy === 'IN_PROGRESS'
                              ? 'var(--scu-amber)'
                              : 'var(--scu-green)'
                            : 'var(--scu-accent)',
                        }}
                      />
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 6,
                        fontSize: 11,
                        color: 'var(--scu-text-sub)',
                      }}
                      className="scu-num"
                    >
                      <span>
                        {hasMinCred
                          ? `${safeFixed(effCred, 1, '0.0')} / ${safeFixed(minCred, 1, '0.0')} 学分`
                          : minCnt > 0
                            ? `${passedCnt + inProgCnt} / ${minCnt} 门`
                            : `${passedCnt + inProgCnt} / ${totalCnt} 门`}
                      </span>
                      {g.omittedCount > 0 && (
                        <span style={{ color: 'var(--scu-green)', fontWeight: 600 }}>
                          已剔除 {g.omittedCount} 门
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* 模拟控制与分组筛选条 */}
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>在读一键测算:</span>
          {[95, 90, 85, 80].map((v) => (
            <button key={v} type="button" className="scu-chip scu-num" onClick={() => batchPreset(v)}>
              全 {v} 分
            </button>
          ))}
          {activeSimCount > 0 && (
            <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={resetSim}>
              重置模拟
            </button>
          )}
        </div>

        <div className="scu-toolbar-group" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="scu-seg">
            {[
              { k: 'ALL', l: '全部', count: counts.all },
              { k: 'IN_PROGRESS', l: '在读', count: counts.inProgress },
              { k: 'PENDING', l: '待修', count: counts.pending },
              ...(counts.satisfied > 0 ? [{ k: 'SATISFIED', l: '免修', count: counts.satisfied }] : []),
              { k: 'COMPLETED', l: '已修', count: counts.completed },
              ...(counts.custom > 0 ? [{ k: 'CUSTOM_SIM', l: '自选', count: counts.custom }] : []),
            ].map((s) => (
              <button
                key={s.k}
                type="button"
                className={`scu-seg-btn ${statusFilter === s.k ? 'is-active' : ''}`}
                onClick={() => setStatusFilter(s.k)}
              >
                {s.l} <span className="scu-num" style={{ opacity: 0.72, marginLeft: 2 }}>{s.count}</span>
              </button>
            ))}
          </div>

          <div className="scu-seg">
            {[
              { k: 'ALL', l: '全部' },
              { k: 'REQUIRED', l: '必修' },
              { k: 'ELECTIVE', l: '选修' },
            ].map((p) => (
              <button
                key={p.k}
                type="button"
                className={`scu-seg-btn ${propertyFilter === p.k ? 'is-active' : ''}`}
                onClick={() => setPropertyFilter(p.k)}
              >
                {p.l}
              </button>
            ))}
          </div>

          <div style={{ position: 'relative', width: 152 }}>
            <SearchIcon
              size={13}
              style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }}
            />
            <input
              className="scu-input"
              style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5, fontSize: 12 }}
              placeholder="搜索课程..."
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
            />
          </div>
        </div>
      </div>

      {/* 课程列表 */}
      {displayCourses.length === 0 ? (
        <EmptyState
          icon={<CompassIcon size={26} />}
          title="当前筛选下暂无课程"
          subtitle="请尝试切换状态分组、课程性质、清除课组筛选或清空搜索关键词"
        />
      ) : (
        <div className="scu-table-wrap">
          <table className="scu-table">
            <thead>
              <tr>
                <th>课程名称</th>
                <th>性质 / 学分</th>
                <th>状态</th>
                <th style={{ minWidth: 250 }}>分数 / 模拟测算 (川大 4.0)</th>
                <th style={{ textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {displayCourses.map((c) => {
                const isInProg = c.status === 'IN_PROGRESS'
                const isSatisfied = c.status === 'SATISFIED'
                const isCompletedOrFailed = c.status === 'COMPLETED' || c.status === 'FAILED'
                const editable =
                  isInProg ||
                  c.isCustom ||
                  ((c.status === 'PENDING' || isSatisfied) && c.isIncludedInSim) ||
                  (isCompletedOrFailed && c.isRetake)

                const displayGpa = editable
                  ? scoreToScuGpa(c.currentSimScore)
                  : c.gpa !== undefined && c.gpa !== null
                    ? Number(c.gpa)
                    : scoreToScuGpa(Number(c.score) || 0)

                const groupBadgeText = c.groupNote || c.groupDisplayName || ''

                return (
                  <tr key={c.id} style={isSatisfied ? { opacity: 0.9 } : undefined}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600, fontSize: 13 }}>{c.name}</span>
                        {groupBadgeText && (
                          <span className="scu-badge scu-badge--blue" style={{ fontSize: 10.5 }}>
                            {groupBadgeText}
                          </span>
                        )}
                        {c.isSimGroupSatisfied && (
                          <span className="scu-badge scu-badge--green" style={{ fontSize: 10.5 }}>
                            模拟已满足组要求
                          </span>
                        )}
                      </div>
                      {c.satisfiedReason && (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: c.satisfiedBy === 'IN_PROGRESS' ? 'var(--scu-amber-label)' : 'var(--scu-green)',
                            marginTop: 2,
                          }}
                        >
                          {c.satisfiedReason}
                        </div>
                      )}
                      {c.term && (
                        <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)' }} className="scu-num">
                          {c.term}
                        </div>
                      )}
                    </td>
                    <td className="scu-num" style={{ whiteSpace: 'nowrap' }}>
                      <span className={`scu-badge ${c.isRequired ? 'scu-badge--blue' : ''}`} style={{ marginRight: 6 }}>
                        {c.isRequired ? '必修' : '选修'}
                      </span>
                      <span style={{ fontSize: 12.5 }}>{c.credit} 学分</span>
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          className={`scu-badge ${
                            c.status === 'COMPLETED'
                              ? 'scu-badge--green'
                              : c.status === 'FAILED'
                                ? 'scu-badge--red'
                                : isInProg
                                  ? 'scu-badge--amber'
                                  : isSatisfied
                                    ? c.satisfiedBy === 'IN_PROGRESS'
                                      ? 'scu-badge--amber'
                                      : c.isUserDismissed
                                        ? ''
                                        : 'scu-badge--green'
                                    : c.isCustom
                                      ? 'scu-badge--blue'
                                      : ''
                          }`}
                        >
                          {c.status === 'COMPLETED'
                            ? '已修'
                            : c.status === 'FAILED'
                              ? '未通过'
                              : isInProg
                                ? '在读'
                                : isSatisfied
                                  ? c.satisfiedBy === 'IN_PROGRESS'
                                    ? '在读达标'
                                    : c.isUserDismissed
                                      ? '手动忽略'
                                      : '已满足要求'
                                  : c.isCustom
                                    ? '自选模拟'
                                    : '待修'}
                        </span>
                        {isInProg && !c.isIncludedInSim && (
                          <span style={{ fontSize: 11, color: 'var(--scu-text-sub)' }}>调分即计入</span>
                        )}
                        {(isInProg || isSatisfied) && c.isIncludedInSim && (
                          <span className="scu-badge scu-badge--blue">测算中</span>
                        )}
                        {c.isRetake && <span className="scu-badge scu-badge--amber">重修测算</span>}
                      </div>
                    </td>
                    <td>
                      {editable ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <input
                            type="range"
                            className="scu-range"
                            min="0"
                            max="100"
                            step="1"
                            style={{ flex: 1, minWidth: 110 }}
                            value={c.currentSimScore}
                            onChange={(e) => handleScoreChange(c, e.target.value)}
                            aria-label={`${c.name} 预测分数滑块`}
                          />
                          <input
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            className="scu-input scu-num"
                            style={{ width: 62, padding: '4px 6px', textAlign: 'center', fontWeight: 600, fontSize: 12.5 }}
                            value={c.currentSimScore}
                            onChange={(e) => handleScoreChange(c, e.target.value)}
                            aria-label={`${c.name} 预测分数输入`}
                          />
                          <span
                            className="scu-num"
                            style={{
                              width: 44,
                              fontSize: 12,
                              fontWeight: 600,
                              textAlign: 'right',
                              color:
                                isInProg && !c.isIncludedInSim
                                  ? 'var(--scu-text-sub)'
                                  : 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
                            }}
                            title="川大标准 4.0 对应绩点"
                          >
                            {displayGpa.toFixed(1)}
                          </span>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }} className="scu-num">
                          <span style={{ fontWeight: 600, fontSize: 13 }}>
                            {isSatisfied ? '免修' : (c.score ?? '--')}
                          </span>
                          {isCompletedOrFailed && (
                            <span style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>
                              GPA {displayGpa.toFixed(1)}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        {isInProg && (
                          <button
                            type="button"
                            className={`scu-btn scu-btn--sm ${c.isIncludedInSim ? '' : 'scu-btn--ghost'}`}
                            onClick={() =>
                              setActiveInProgressIds((prev) =>
                                prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                              )
                            }
                          >
                            {c.isIncludedInSim ? '移出测算' : '纳入测算'}
                          </button>
                        )}
                        {c.status === 'PENDING' && (
                          <>
                            <button
                              type="button"
                              className={`scu-btn scu-btn--sm ${c.isIncludedInSim ? '' : 'scu-btn--ghost'}`}
                              onClick={() =>
                                setActivePendingIds((prev) =>
                                  prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                                )
                              }
                            >
                              {c.isIncludedInSim ? '移出测算' : '纳入测算'}
                            </button>
                            <button
                              type="button"
                              className="scu-btn scu-btn--ghost scu-btn--sm"
                              onClick={() => toggleDismissCourse(c)}
                              title="标记为已满足要求或无需修读，从待修列表移出"
                            >
                              无需修读
                            </button>
                          </>
                        )}
                        {isSatisfied && (
                          c.isUserDismissed ? (
                            <button
                              type="button"
                              className="scu-btn scu-btn--ghost scu-btn--sm"
                              onClick={() => toggleDismissCourse(c)}
                            >
                              恢复待修
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={`scu-btn scu-btn--sm ${c.isIncludedInSim ? '' : 'scu-btn--ghost'}`}
                              onClick={() =>
                                setActivePendingIds((prev) =>
                                  prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                                )
                              }
                              title="若计划额外修读此课，可纳入 GPA 预测"
                            >
                              {c.isIncludedInSim ? '移出测算' : '额外测算'}
                            </button>
                          )
                        )}
                        {isCompletedOrFailed && (
                          <button
                            type="button"
                            className={`scu-btn scu-btn--sm ${c.isRetake ? '' : 'scu-btn--ghost'}`}
                            onClick={() =>
                              setRetakeIds((prev) =>
                                prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                              )
                            }
                          >
                            {c.isRetake ? '取消重修' : '模拟重修'}
                          </button>
                        )}
                        {c.isCustom && (
                          <button
                            type="button"
                            className="scu-btn scu-btn--danger scu-btn--sm"
                            onClick={() => {
                              setCustomCourses((prev) => prev.filter((x) => x.id !== c.id))
                              toast.info(`已移除模拟课程《${c.name}》`)
                            }}
                          >
                            <TrashIcon size={12} /> 删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={showCustomModal} onClose={() => setShowCustomModal(false)} title="自选课程追加模拟">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>课程名称</label>
            <input
              className="scu-input"
              value={customForm.name}
              onChange={(e) => setCustomForm({ ...customForm, name: e.target.value })}
              placeholder="例如：高阶算法设计"
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>学分</label>
              <input
                type="number"
                min="0.5"
                step="0.5"
                className="scu-input scu-num"
                value={customForm.credit}
                onChange={(e) => setCustomForm({ ...customForm, credit: e.target.value })}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>
                预期成绩 (对应 GPA {scoreToScuGpa(clampScore(customForm.score)).toFixed(1)})
              </label>
              <input
                type="number"
                min="0"
                max="100"
                className="scu-input scu-num"
                value={customForm.score}
                onChange={(e) => setCustomForm({ ...customForm, score: e.target.value })}
              />
            </div>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={customForm.isRequired}
              onChange={(e) => setCustomForm({ ...customForm, isRequired: e.target.checked })}
            />
            <span>计入保研必修课口径</span>
          </label>
          <button type="button" className="scu-btn scu-btn--primary" onClick={handleAddCustomCourse} style={{ marginTop: 2 }}>
            添加到模拟清单
          </button>
        </div>
      </Modal>
    </div>
  )
}
