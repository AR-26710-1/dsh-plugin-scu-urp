import React, { useState, useEffect, useCallback } from 'react'
import { apiFetch, SCU_CACHE } from '../api.js'
import { ClockIcon, MapPinIcon, RefreshIcon, FileTextIcon } from '../icons.jsx'
import { SkeletonCards, ErrorBanner, EmptyState } from '../components/UiPrimitives.jsx'

function getCountdownBadge(examTime) {
  if (!examTime) return null
  const m = examTime.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/)
  if (!m) return null
  const examDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const diffDays = Math.round((examDate.getTime() - today.getTime()) / (24 * 3600 * 1000))
  if (diffDays < 0) return { text: '已结束', cls: 'scu-badge' }
  if (diffDays === 0) return { text: '今天考试', cls: 'scu-badge scu-badge--red' }
  if (diffDays === 1) return { text: '明天考试', cls: 'scu-badge scu-badge--amber' }
  if (diffDays <= 7) return { text: `${diffDays} 天后`, cls: 'scu-badge scu-badge--amber' }
  return { text: `${diffDays} 天后`, cls: 'scu-badge scu-badge--blue' }
}

export function ExamsView({ onRequireLogin }) {
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [exams, setExams] = useState([])
  const [cacheNotice, setCacheNotice] = useState('')

  const fetchExams = useCallback(async (silent = false, force = false) => {
    if (force) setRefreshing(true)
    else if (!silent) setLoading(true)
    setError('')
    try {
      const resp = await apiFetch(`/api/exams${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取考试安排失败')
      setExams(d.exams || [])
      SCU_CACHE.set('exams', d)
      setCacheNotice('')
    } catch (e) {
      const cached = SCU_CACHE.get('exams')
      if (cached?.data?.exams) {
        setExams(cached.data.exams)
        setCacheNotice(`离线快照 · ${cached.updatedAt}`)
      } else {
        setError(e.message || '获取考试安排异常')
      }
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [onRequireLogin])

  useEffect(() => {
    const cached = SCU_CACHE.get('exams')
    if (cached?.data?.exams) {
      setExams(cached.data.exams)
      setLoading(false)
      setCacheNotice(`缓存快照 · ${cached.updatedAt}`)
      fetchExams(true, false)
    } else {
      fetchExams(false, false)
    }
  }, [fetchExams])

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 14, fontWeight: 600 }}>考试日程安排</span>
          <span className="scu-badge scu-num">{exams.length} 门</span>
          {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
        </div>
        <button
          type="button"
          className="scu-btn"
          disabled={refreshing}
          onClick={() => fetchExams(false, true)}
        >
          <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} />
          {refreshing ? '同步中...' : '刷新考试日程'}
        </button>
      </div>

      <ErrorBanner message={error} onRetry={() => fetchExams(false, true)} />

      {loading && exams.length === 0 ? (
        <SkeletonCards count={4} height={110} />
      ) : exams.length === 0 ? (
        <EmptyState
          icon={<FileTextIcon size={28} />}
          title="近期暂无已排定的考试安排"
          subtitle="教务处发布考场与座位信息后将在此自动汇总倒计时"
        />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))', gap: 14 }}>
          {exams.map((ex, i) => {
            const badge = getCountdownBadge(ex.examTime)
            return (
              <div key={i} className="scu-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, marginBottom: 10 }}>
                  <div style={{ fontSize: 15, fontWeight: 600, lineHeight: 1.35 }}>{ex.courseName}</div>
                  {badge && <span className={badge.cls}>{badge.text}</span>}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--scu-text-sub)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--scu-text)' }}>
                    <ClockIcon size={13} />
                    <span className="scu-num">{ex.examTime || '时间待定'}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <MapPinIcon size={13} />
                      <span>{ex.location || '考场待公布'}</span>
                    </span>
                    <span className="scu-badge scu-num">座位: {ex.seatNumber || '现场公布'}</span>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
