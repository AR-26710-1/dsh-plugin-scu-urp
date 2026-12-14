import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { apiFetch, formatApiError, SCU_CACHE } from '../api.js'
import {
  ClockIcon,
  MapPinIcon,
  RefreshIcon,
  FileTextIcon,
  CalendarIcon,
  QrCodeIcon,
  ZapIcon,
  ShieldIcon,
  BookOpenIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
} from '../icons.jsx'
import { SkeletonCards, ErrorBanner, EmptyState, useToast } from '../components/UiPrimitives.jsx'
import { CalendarSyncModal } from '../components/CalendarSyncModal.jsx'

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

  const cachedExams = useMemo(() => {
    const entry = SCU_CACHE.get('exams')
    return entry?.data && !entry.data.quizRequired ? entry : null
  }, [])
  const [loading, setLoading] = useState(!cachedExams?.data?.exams)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  const [exams, setExams] = useState(() => cachedExams?.data?.exams || [])
  const [cacheNotice, setCacheNotice] = useState(() =>
    cachedExams?.data?.exams ? `缓存快照 · ${cachedExams.updatedAt}` : ''
  )
  const [quizRequired, setQuizRequired] = useState(false)
  const [quiz, setQuiz] = useState(null)
  const [quizAnswers, setQuizAnswers] = useState({})
  const [expandedTips, setExpandedTips] = useState({})
  const [quizSubmitting, setQuizSubmitting] = useState(false)
  const [quizRefreshing, setQuizRefreshing] = useState(false)
  const [quizError, setQuizError] = useState('')
  const [showSyncModal, setShowSyncModal] = useState(false)

  const applyQuizPayload = useCallback((quizObj) => {
    setQuizRequired(true)
    setQuiz(quizObj || null)
    setQuizAnswers({})
    setExpandedTips({})
    setQuizError('')
  }, [])

  const fetchExams = useCallback(
    async (silent = false, force = false) => {
      if (force) setRefreshing(true)
      else if (!silent) setLoading(true)
      setError('')
      try {
        const resp = await apiFetch(`/api/exams${force ? '?refresh=true' : ''}`)
        if (resp.status === 401) return onRequireLogin()
        const d = await resp.json().catch(() => ({}))
        if (!resp.ok) throw new Error(formatApiError(d, '获取考试安排失败'))

        if (d.quizRequired) {
          applyQuizPayload(d.quiz)
          setExams([])
          setCacheNotice('')
          return
        }

        setQuizRequired(false)
        setQuiz(null)
        setQuizError('')
        setExams(d.exams || [])
        SCU_CACHE.set('exams', d)
        setCacheNotice('')
        if (force) toast.success('考试日程已同步最新数据')
      } catch (e) {
        const cached = SCU_CACHE.get('exams')
        if (cached?.data && !cached.data.quizRequired && cached.data.exams) {
          setQuizRequired(false)
          setExams(cached.data.exams)
          setCacheNotice(`离线快照 · ${cached.updatedAt}`)
          if (force) toast.warning(`同步失败（${e.message || '网络异常'}），已保留本地缓存快照`)
        } else {
          setError(e.message || '获取考试安排异常')
        }
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [onRequireLogin, toast, applyQuizPayload]
  )

  const handleSelectOption = (q, optVal) => {
    setQuizError('')
    setQuizAnswers((prev) => {
      const current = Array.isArray(prev[q.id]) ? prev[q.id] : []
      if (q.type === 'single') {
        return { ...prev, [q.id]: [optVal] }
      }
      const nextSet = new Set(current)
      if (nextSet.has(optVal)) nextSet.delete(optVal)
      else nextSet.add(optVal)
      const ordered = (q.options || []).map((o) => o.value).filter((v) => nextSet.has(v))
      return { ...prev, [q.id]: ordered }
    })
  }

  const handleToggleTip = (qid) => {
    setExpandedTips((prev) => ({ ...prev, [qid]: !prev[qid] }))
  }

  const handleSmartFill = () => {
    const questions = quiz?.questions || []
    if (questions.length === 0) return
    const nextAnswers = {}
    const nextExpanded = {}
    let missingCount = 0
    for (const q of questions) {
      nextExpanded[q.id] = true
      const rec = Array.isArray(q.recommendedAnswers) ? q.recommendedAnswers : []
      if (rec.length > 0) {
        nextAnswers[q.id] = [...rec]
      } else {
        missingCount += 1
      }
    }
    setQuizAnswers((prev) => ({ ...prev, ...nextAnswers }))
    setExpandedTips(nextExpanded)
    setQuizError('')
    if (missingCount === 0) {
      toast.success('已智能勾选推荐答案并展开考务规定，请核对后提交')
    } else {
      toast.warning(`已自动填入 ${questions.length - missingCount} 题，剩余 ${missingCount} 题请结合规章原文手动勾选`)
    }
  }

  const handleRefreshQuiz = async () => {
    setQuizRefreshing(true)
    setQuizError('')
    try {
      const resp = await apiFetch('/api/exams/discipline-quiz/refresh', { method: 'POST' })
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(formatApiError(d, '刷新题目失败'))
      if (!d.quizRequired) {
        setQuizRequired(false)
        setQuiz(null)
        setExams(d.exams || [])
        SCU_CACHE.set('exams', d)
        toast.success('当前账号已通过考风考纪测试')
      } else {
        applyQuizPayload(d.quiz)
        toast.success('已抽取一组新的考风考纪测试题')
      }
    } catch (e) {
      setQuizError(e.message || '刷新题目失败')
    } finally {
      setQuizRefreshing(false)
    }
  }

  const handleSubmitQuiz = async (autoFill = false) => {
    const questions = quiz?.questions || []
    if (!autoFill) {
      const firstUnanswered = questions.find((q) => !Array.isArray(quizAnswers[q.id]) || quizAnswers[q.id].length === 0)
      if (firstUnanswered) {
        const msg = `第 ${firstUnanswered.index + 1} 题尚未作答，请先勾选或点击「智能填入答案」`
        setQuizError(msg)
        toast.warning(msg)
        return
      }
    }

    setQuizSubmitting(true)
    setQuizError('')
    try {
      const resp = await apiFetch('/api/exams/discipline-quiz/submit', {
        method: 'POST',
        body: {
          answers: quizAnswers,
          tokenValue: quiz?.tokenValue || '',
          autoFill,
        },
      })
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(formatApiError(d, '提交考风考纪测试失败'))

      if (d.passed) {
        setQuizRequired(false)
        setQuiz(null)
        setQuizAnswers({})
        setExpandedTips({})
        setExams(d.exams || [])
        SCU_CACHE.set('exams', {
          quizRequired: false,
          quiz: null,
          totalExams: d.totalExams || 0,
          exams: d.exams || [],
          message: d.message || '获取成功',
        })
        setCacheNotice('')
        toast.success('考风考纪测试已通过，考试安排已解锁')
        return
      }

      if (d.expired && d.quiz) {
        applyQuizPayload(d.quiz)
        setQuizError(d.message || '答题页面已过期，已自动刷新题目，请重新提交')
        toast.warning('页面已刷新，请重新核对提交')
        return
      }

      if (d.tokenValue && quiz) {
        setQuiz((prev) => (prev ? { ...prev, tokenValue: d.tokenValue } : prev))
      }
      const errMsg = formatApiError(d, '答题未通过，请结合考务规定原文核对后重试')
      setQuizError(errMsg)
      toast.error(errMsg)
    } catch (e) {
      const msg = e.message || '提交考风考纪测试异常'
      setQuizError(msg)
      toast.error(msg)
    } finally {
      setQuizSubmitting(false)
    }
  }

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
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14.5, fontWeight: 650, lineHeight: 1.35 }}>{ex.courseName || '未命名课程'}</div>
          {(ex.courseCode || ex.examName) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, flexWrap: 'wrap' }}>
              {ex.examName && <span className="scu-badge" style={{ fontSize: 11 }}>{ex.examName}</span>}
              {ex.courseCode && (
                <span className="scu-num" style={{ fontSize: 11.5, color: 'var(--scu-text-tertiary)' }}>
                  {ex.courseCode}{ex.unitNumber ? `-${ex.unitNumber}` : ''}
                </span>
              )}
            </div>
          )}
        </div>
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
        {ex.examTip && (
          <div
            style={{
              marginTop: 2,
              padding: '5px 8px',
              borderRadius: 'var(--scu-radius-sm)',
              background: 'var(--scu-amber-soft)',
              color: 'var(--scu-amber-label)',
              fontSize: 11.5,
              lineHeight: 1.45,
            }}
          >
            提示：{ex.examTip}
          </div>
        )}
      </div>
    </div>
  )

  const quizQuestions = quiz?.questions || []
  const answeredCount = quizQuestions.filter((q) => (quizAnswers[q.id] || []).length > 0).length

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 14, fontWeight: 650 }}>考试日程安排</span>
          {quizRequired ? (
            <span className="scu-badge scu-badge--amber">需先完成考风考纪测试</span>
          ) : (
            <>
              <span className="scu-badge scu-num">共 {exams.length} 门</span>
              {upcomingExams.length > 0 && (
                <span className="scu-badge scu-badge--blue scu-num">待考 {upcomingExams.length} 门</span>
              )}
              {pastExams.length > 0 && <span className="scu-badge scu-num">已结束 {pastExams.length} 门</span>}
              {cacheNotice && <span className="scu-badge">{cacheNotice}</span>}
            </>
          )}
        </div>
        <div className="scu-toolbar-group" style={{ gap: 8 }}>
          {!quizRequired && exams.length > 0 && (
            <button
              type="button"
              className="scu-btn scu-btn--primary scu-btn--sm"
              onClick={() => setShowSyncModal(true)}
            >
              <QrCodeIcon size={13} /> 同步手机日历
            </button>
          )}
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
      </div>

      <ErrorBanner message={error} onRetry={() => fetchExams(false, true)} />

      {loading && exams.length === 0 && !quizRequired ? (
        <SkeletonCards count={4} height={110} />
      ) : quizRequired && quiz ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* 考前纪律核验引导条 */}
          <div
            className="scu-card"
            style={{
              padding: '14px 16px',
              borderRadius: 'var(--scu-radius-lg)',
              borderLeft: '3px solid var(--scu-amber)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldIcon size={17} style={{ color: 'var(--scu-amber)' }} />
                <div>
                  <div style={{ fontSize: 14, fontWeight: 650 }}>考前纪律核验 · 同步川大教务处题库</div>
                  <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginTop: 2 }}>
                    首次查看学期考表需通过考风考纪测试（{quiz.totalQuestions} 题）。你可以阅读原文自测，或智能填入答案核对后提交。
                  </div>
                </div>
              </div>
              <span className="scu-badge scu-badge--blue scu-num">
                已作答 {answeredCount} / {quizQuestions.length}
              </span>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="scu-btn scu-btn--accent scu-btn--sm"
                onClick={handleSmartFill}
                disabled={quizSubmitting || quizRefreshing}
              >
                <ZapIcon size={13} /> 智能填入答案并显示规章
              </button>
              <button
                type="button"
                className="scu-btn scu-btn--primary scu-btn--sm"
                onClick={() => handleSubmitQuiz(false)}
                disabled={quizSubmitting || quizRefreshing}
              >
                <CheckCircleIcon size={13} /> {quizSubmitting ? '正在提交...' : '提交并解锁考试安排'}
              </button>
              <button
                type="button"
                className="scu-btn scu-btn--sm"
                onClick={() => handleSubmitQuiz(true)}
                disabled={quizSubmitting || quizRefreshing}
                title="自动匹配推荐答案并直接提交教务处验证"
              >
                一键自动通过
              </button>
              <button
                type="button"
                className="scu-btn scu-btn--ghost scu-btn--sm"
                onClick={handleRefreshQuiz}
                disabled={quizSubmitting || quizRefreshing}
              >
                <RefreshIcon size={12} className={quizRefreshing ? 'scu-spin' : ''} /> 换一组题
              </button>
            </div>
          </div>

          {quizError && <ErrorBanner message={quizError} />}

          {/* 题目卡片列表 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {quizQuestions.map((q) => {
              const selectedVals = Array.isArray(quizAnswers[q.id]) ? quizAnswers[q.id] : []
              const tipOpen = Boolean(expandedTips[q.id])
              return (
                <div
                  key={q.id}
                  className="scu-card"
                  style={{ padding: '14px 16px', borderRadius: 'var(--scu-radius-lg)', display: 'flex', flexDirection: 'column', gap: 10 }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, lineHeight: 1.5 }}>
                      <span className="scu-num" style={{ color: 'var(--scu-accent)', marginRight: 6 }}>
                        Q{q.index + 1}.
                      </span>
                      <span
                        className={`scu-badge ${q.type === 'multiple' ? 'scu-badge--amber' : 'scu-badge--blue'}`}
                        style={{ marginRight: 7, fontSize: 11 }}
                      >
                        {q.typeLabel}
                      </span>
                      <span>{q.stem}</span>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {(q.options || []).map((opt) => {
                      const isChecked = selectedVals.includes(opt.value)
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => handleSelectOption(q, opt.value)}
                          style={{
                            textAlign: 'left',
                            padding: '9px 12px',
                            borderRadius: 'var(--scu-radius-md)',
                            border: isChecked
                              ? '1px solid var(--scu-accent)'
                              : '1px solid var(--scu-border)',
                            background: isChecked ? 'var(--scu-accent-soft)' : 'var(--scu-surface-layer)',
                            color: 'var(--scu-text)',
                            fontSize: 13,
                            lineHeight: 1.45,
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 10,
                            transition: 'all 120ms ease',
                          }}
                        >
                          <span
                            className="scu-num"
                            style={{
                              width: 22,
                              height: 22,
                              borderRadius: q.type === 'single' ? '999px' : '5px',
                              border: isChecked ? '1px solid var(--scu-accent)' : '1px solid var(--scu-border-strong)',
                              background: isChecked ? 'var(--scu-accent)' : 'transparent',
                              color: isChecked ? 'var(--scu-text-on-primary)' : 'var(--scu-text-sub)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontSize: 11.5,
                              fontWeight: 650,
                              flexShrink: 0,
                            }}
                          >
                            {opt.value}
                          </span>
                          <span style={{ flex: 1 }}>{opt.label}</span>
                        </button>
                      )
                    })}
                  </div>

                  {q.tip && (
                    <div>
                      <button
                        type="button"
                        className="scu-btn scu-btn--ghost scu-btn--sm"
                        style={{ padding: '4px 8px', fontSize: 12 }}
                        onClick={() => handleToggleTip(q.id)}
                      >
                        <BookOpenIcon size={12} />
                        <span>{tipOpen ? '收起川大考务规定原文' : '查看川大考务规定原文'}</span>
                        {tipOpen ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
                      </button>
                      {tipOpen && (
                        <div
                          className="scu-card--flat"
                          style={{
                            marginTop: 6,
                            padding: '10px 12px',
                            borderRadius: 'var(--scu-radius-md)',
                            borderLeft: '2px solid var(--scu-green)',
                            fontSize: 12,
                            color: 'var(--scu-text-sub)',
                            lineHeight: 1.65,
                            whiteSpace: 'pre-line',
                          }}
                        >
                          {q.tip}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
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

      <CalendarSyncModal
        open={showSyncModal}
        onClose={() => setShowSyncModal(false)}
        mode="exams"
        examCount={exams.length}
      />
    </div>
  )
}
