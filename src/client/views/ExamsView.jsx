import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { apiFetch, SCU_CACHE } from '../api.js'
import { ClockIcon, MapPinIcon, RefreshIcon, FileTextIcon, CalendarIcon } from '../icons.jsx'
import { SkeletonCards, ErrorBanner, EmptyState, useToast } from '../components/UiPrimitives.jsx'

function parseExamDateInfo(examTime) {
  if (!examTime || typeof examTime !== 'string') {
    return { parsed: false, diffDays: null, timestamp: Number.MAX_SAFE_INTEGER, isPast: false }
  }
  const dm = examTime.match(/(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/)
  if (!dm) {
    return { parsed: false, diffDays: null, timestamp: Number.MAX_SAFE_INTEGER, isPast: false }
  }
  const year = Number(dm[1])
  const month = Number(dm[2]) - 1
  const day = Number(dm[3])
  const tm = examTime.match(/(\d{1,2}):(\d{2})/)
  const hour = tm ? Number(tm[1]) : 9
  const minute = tm ? Number(tm[2]) : 0

  const examDateOnly = new Date(year, month, day)
  const examDateTime = new Date(year, month, day, hour, minute)
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const diffDays = Math.round((examDateOnly.getTime() - today.getTime()) / (24 * 3600 * 1000))

  return {
    parsed: true,
    diffDays,
    timestamp: examDateTime.getTime(),
    isPast: diffDays < 0,
  }
}

function getCountdownBadge(info) {
  if (!info.parsed || info.diffDays === null) return { text: '时间待定', cls: 'scu-badge', accent: 'var(--scu-text-sub)' }
  const { diffDays } = info
  if (diffDays < 0) {
    return {
      text: '已结束',
      cls: 'scu-badge',
      accent: 'var(--dsw-alias-state-idle-primary, var(--scu-text-sub))',
    }
  }
  if (diffDays === 0) {
    return {
      text: '今天考试',
      cls: 'scu-badge scu-badge--red',
      accent: 'var(--dsw-alias-state-error-primary, var(--scu-red))',
    }
  }
  if (diffDays === 1) {
    return {
      text: '明天考试',
      cls: 'scu-badge scu-badge--amber',
      accent: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))',
    }
  }
  if (diffDays <= 7) {
    return {
      text: `${diffDays} 天后`,
      cls: 'scu-badge scu-badge--amber',
      accent: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))',
    }
  }
  return {
    text: `${diffDays} 天后`,
    cls: 'scu-badge scu-badge--blue',
    accent: 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
  }
}

export function ExamsView({ onRequireLogin }) {
  const { toast } = useToast()

  const cachedExams = useMemo(() => SCU_CACHE.get('exams'), [])
  const [loading, setLoading] = useState(!cachedExams?.data?.exams)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [exams, setExams] = useState(() => cachedExams?.data?.exams || [])
  const [cacheNotice, setCacheNotice] = useState(() =>
    cachedExams?.data?.exams ? `缓存快照 · ${cachedExams.updatedAt}` : ''
  )

  const fetchExams = useCallback(
    async (silent = false, force = false) => {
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
        if (force) toast.success('考试日程已同步最新数据')
      } catch (e) {
        const cached = SCU_CACHE.get('exams')
        if (cached?.data?.exams) {
          setExams(cached.data.exams)
          setCacheNotice(`离线快照 · ${cached.updatedAt}`)
          if (force) toast.warning('网络同步失败，已保留本地缓存快照')
        } else {
          setError(e.message || '获取考试安排异常')
        }
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [onRequireLogin, toast]
  )

  useEffect(() => {
    if (cachedExams?.data?.exams) {
      fetchExams(true, false)
    } else {
      fetchExams(false, false)
    }
  }, [fetchExams, cachedExams])

  // 按考试时间分组排序：未结束升序在前，时间待定其次，已结束降序在后
  const { upcomingExams, pastExams, nextExam } = useMemo(() => {
    const enriched = exams.map((ex, idx) => {
      const info = parseExamDateInfo(ex.examTime)
      return {
        ...ex,
        _idx: idx,
        _info: info,
        _badge: getCountdownBadge(info),
      }
    })

    const upcoming = enriched
      .filter((e) => !e._info.isPast)
      .sort((a, b) => a._info.timestamp - b._info.timestamp || a._idx - b._idx)

    const past = enriched
      .filter((e) => e._info.isPast)
      .sort((a, b) => b._info.timestamp - a._info.timestamp || a._idx - b._idx)

    const nearest = upcoming.find((e) => e._info.parsed) || upcoming[0] || null
    return { upcomingExams: upcoming, pastExams: past, nextExam: nearest }
  }, [exams])

  const renderExamCard = (ex, isPast = false) => (
    <div
      key={`${ex.courseName || ''}_${ex.examTime || ''}_${ex._idx}`}
      className={isPast ? 'scu-card--flat' : 'scu-card'}
      style={{
        padding: '15px 16px',
        borderRadius: 'var(--scu-radius-lg)',
        opacity: isPast ? 0.62 : 1,
        filter: isPast ? 'saturate(0.45)' : 'none',
        border: isPast ? '1px solid var(--dsw-alias-border-l1, var(--scu-border))' : undefined,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, marginBottom: 10 }}>
        <div style={{ fontSize: 14.5, fontWeight: 650, lineHeight: 1.35 }}>{ex.courseName || '未命名课程'}</div>
        <span className={`${ex._badge.cls} scu-num`}>{ex._badge.text}</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 7, fontSize: 12.5, color: 'var(--scu-text-sub)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: isPast ? 'var(--scu-text-sub)' : 'var(--scu-text)' }}>
          <ClockIcon size={13} style={{ color: 'var(--scu-text-sub)' }} />
          <span className="scu-num">{ex.examTime || '时间待定'}</span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <MapPinIcon size={13} />
            <span>{ex.location || '考场待公布'}</span>
          </span>
          <span className="scu-badge scu-num">座位 {ex.seatNumber || '现场公布'}</span>
        </div>
      </div>
    </div>
  )

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 14, fontWeight: 650 }}>考试日程安排</span>
          <span className="scu-badge scu-num">共 {exams.length} 门</span>
          {upcomingExams.length > 0 && (
            <span className="scu-badge scu-badge--blue scu-num">待考 {upcomingExams.length} 门</span>
          )}
          {pastExams.length > 0 && <span className="scu-badge scu-num">已结束 {pastExams.length} 门</span>}
          {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
        </div>
        <button
          type="button"
          className="scu-btn scu-btn--sm"
          disabled={refreshing}
          onClick={() => fetchExams(false, true)}
        >
          <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} />
          {refreshing ? '同步中...' : '刷新'}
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          {/* 最临近考试克制聚焦提示条 */}
          {nextExam && (
            <div
              className="scu-card--flat"
              style={{
                padding: '13px 16px',
                borderRadius: 'var(--scu-radius-lg)',
                borderLeft: `3px solid ${nextExam._badge.accent}`,
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 12,
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--scu-text-sub)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <CalendarIcon size={12} /> 下一场考试
                  </span>
                  <span className={`${nextExam._badge.cls} scu-num`}>{nextExam._badge.text}</span>
                </div>
                <div style={{ fontSize: 15, fontWeight: 650 }}>{nextExam.courseName}</div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 14,
                  flexWrap: 'wrap',
                  fontSize: 12.5,
                  color: 'var(--scu-text-sub)',
                }}
                className="scu-num"
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--scu-text)' }}>
                  <ClockIcon size={13} style={{ color: 'var(--scu-text-sub)' }} />
                  {nextExam.examTime || '时间待定'}
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <MapPinIcon size={13} />
                  {nextExam.location || '考场待公布'}
                </span>
                <span className="scu-badge">座位 {nextExam.seatNumber || '现场公布'}</span>
              </div>
            </div>
          )}

          {/* 即将进行的考试 */}
          {upcomingExams.length > 0 && (
            <div>
              {pastExams.length > 0 && (
                <div className="scu-section-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>即将进行</span>
                  <span className="scu-num" style={{ fontSize: 12, fontWeight: 500, color: 'var(--scu-text-sub)' }}>
                    {upcomingExams.length} 门
                  </span>
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 12 }}>
                {upcomingExams.map((ex) => renderExamCard(ex, false))}
              </div>
            </div>
          )}

          {/* 已结束的考试（柔和降饱和置灰） */}
          {pastExams.length > 0 && (
            <div>
              <div className="scu-section-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>已结束考试</span>
                <span className="scu-num" style={{ fontSize: 12, fontWeight: 500, color: 'var(--scu-text-sub)' }}>
                  {pastExams.length} 门
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 12 }}>
                {pastExams.map((ex) => renderExamCard(ex, true))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
