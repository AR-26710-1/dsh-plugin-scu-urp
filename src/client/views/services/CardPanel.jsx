import React, { useState, useEffect, useCallback, useMemo } from 'react'
import { apiFetch, safeReadJson, SCU_CACHE } from '../../api.js'
import { ArrowLeftIcon, RefreshIcon, CreditCardIcon, EditIcon, XIcon } from '../../icons.jsx'
import { Modal, ErrorBanner, SkeletonCards, EmptyState, useToast } from '../../components/UiPrimitives.jsx'

export function CardPanel({ onBack, cardData, loading, refreshing, lastUpdated, errorMsg, onRefresh }) {
  const { toast } = useToast()
  const cachedBook = useMemo(() => SCU_CACHE.get('wfw_card_book'), [])
  const [bookData, setBookData] = useState(() => cachedBook?.data || null)
  const [bookLoading, setBookLoading] = useState(!cachedBook?.data)
  const [bookErr, setBookErr] = useState('')
  const [activeDate, setActiveDate] = useState('all')
  const [hoveredIdx, setHoveredIdx] = useState(null)
  const [noteItem, setNoteItem] = useState(null)
  const [noteInput, setNoteInput] = useState('')
  const [saving, setSaving] = useState(false)

  const fetchBookkeeping = useCallback(async (force = false) => {
    setBookLoading(true)
    setBookErr('')
    try {
      const resp = await apiFetch(`/api/wfw/card/bookkeeping${force ? '?refresh=true' : ''}`)
      const d = await safeReadJson(resp, {})
      if (!resp.ok) throw new Error(d.detail || d.message || '获取一卡通账单失败')
      setBookData(d)
      SCU_CACHE.set('wfw_card_book', d)
    } catch (e) {
      if (!SCU_CACHE.get('wfw_card_book')?.data) {
        setBookErr(e.message)
      } else if (force) {
        toast.warning('账单刷新失败，已保留本地缓存快照')
      }
    } finally {
      setBookLoading(false)
    }
  }, [toast])

  useEffect(() => {
    fetchBookkeeping(false)
  }, [fetchBookkeeping])

  const saveNote = async () => {
    if (!noteItem) return
    setSaving(true)
    try {
      const cleanNote = noteInput.trim()
      const resp = await apiFetch('/api/wfw/card/note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recordId: noteItem.id, note: cleanNote }),
      })
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok || d.success === false) {
        throw new Error(d.detail || d.message || '保存备注失败')
      }
      if (bookData) {
        const nextDays = (bookData.dailyExpenseList || []).map((day) => ({
          ...day,
          records: (day.records || []).map((r) => (r.id === noteItem.id ? { ...r, userNote: cleanNote } : r)),
        }))
        const nextBook = { ...bookData, dailyExpenseList: nextDays }
        setBookData(nextBook)
        SCU_CACHE.set('wfw_card_book', nextBook)
      }
      setNoteItem(null)
      toast.success('消费备注已保存')
    } catch (e) {
      toast.error(e.message || '保存消费备注失败')
    } finally {
      setSaving(false)
    }
  }

  const summary = bookData?.summary || {}
  const dailyTrend = Array.isArray(bookData?.dailyTrend) ? bookData.dailyTrend : []
  const dayList = Array.isArray(bookData?.dailyExpenseList) ? bookData.dailyExpenseList : []
  const shownDays = activeDate === 'all' ? dayList : dayList.filter((d) => d.date === activeDate)
  const shownRecordCount = shownDays.reduce((acc, day) => acc + (day.records?.length || 0), 0)

  // 计算日均参考值（优先使用后端统计，若缺失按近 14 天消费日计算）
  const avgDailyValue = (() => {
    const raw = Number(summary.avgDailySpent)
    if (!Number.isNaN(raw) && raw > 0) return raw
    const activeTrend = dailyTrend.filter((d) => Number(d.amount || 0) > 0)
    if (!activeTrend.length) return 0
    return activeTrend.reduce((sum, d) => sum + Number(d.amount || 0), 0) / activeTrend.length
  })()

  const renderTrendChart = () => {
    if (!dailyTrend.length) return null

    const w = 640
    const h = 168
    const padL = 44
    const padR = 16
    const padT = 22
    const padB = 28
    const chartW = w - padL - padR
    const chartH = h - padT - padB

    const rawMax = Math.max(...dailyTrend.map((d) => Number(d.amount || 0)), avgDailyValue, 10)
    const maxV = Math.ceil((rawMax * 1.12) / 5) * 5
    const yTicks = [0, maxV / 2, maxV]
    const getY = (v) => padT + chartH * (1 - Math.max(0, Number(v || 0)) / maxV)

    const colW = chartW / dailyTrend.length
    const barW = Math.min(24, Math.max(10, colW * 0.56))
    const getColCenterX = (i) => padL + colW * i + colW / 2

    const activeIdx = hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < dailyTrend.length ? hoveredIdx : null
    const hovered = activeIdx !== null ? dailyTrend[activeIdx] : null
    const hoveredX = activeIdx !== null ? getColCenterX(activeIdx) : 0
    const flipLeft = hoveredX / w > 0.56

    const avgY = avgDailyValue > 0 ? getY(avgDailyValue) : null
    const tickStep = dailyTrend.length <= 7 ? 1 : 2

    return (
      <div style={{ position: 'relative' }} onMouseLeave={() => setHoveredIdx(null)}>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}>
          {/* 水平参考网格线 */}
          {yTicks.map((v, idx) => {
            const y = getY(v)
            return (
              <g key={idx}>
                <line
                  x1={padL}
                  y1={y}
                  x2={w - padR}
                  y2={y}
                  stroke="var(--dsw-alias-border-l2, var(--scu-border))"
                  strokeDasharray={idx === 0 ? undefined : '3 3'}
                />
                <text
                  x={padL - 8}
                  y={y + 4}
                  textAnchor="end"
                  fontSize="11"
                  fill="var(--dsw-alias-label-secondary, var(--scu-text-sub))"
                >
                  {v.toFixed(0)}
                </text>
              </g>
            )
          })}

          {/* 悬停整列柔光高亮 */}
          {activeIdx !== null && (
            <rect
              x={padL + colW * activeIdx + 2}
              y={padT}
              width={Math.max(4, colW - 4)}
              height={chartH}
              rx="6"
              fill="var(--dsw-alias-interactive-bg-hover, var(--scu-surface-hover))"
              opacity="0.65"
            />
          )}

          {/* 每日柱条 */}
          {dailyTrend.map((d, i) => {
            const amt = Number(d.amount || 0)
            const cx = getColCenterX(i)
            const barTop = amt > 0 ? Math.min(padT + chartH - 3, getY(amt)) : padT + chartH - 2
            const barH = Math.max(amt > 0 ? 3 : 2, padT + chartH - barTop)
            const isSel = activeDate === d.date
            const isHov = i === activeIdx
            const showLabel = i === 0 || i === dailyTrend.length - 1 || i % tickStep === 0 || isSel || isHov

            let barFill = 'var(--dsw-alias-state-business-primary, var(--scu-accent))'
            let barOpacity = 0.42
            if (amt <= 0) {
              barFill = 'var(--dsw-alias-border-l3, var(--scu-border-strong))'
              barOpacity = isHov || isSel ? 0.65 : 0.35
            } else if (isSel) {
              barOpacity = 1
            } else if (isHov) {
              barOpacity = 0.85
            }

            return (
              <g key={d.date || i}>
                <rect
                  x={cx - barW / 2}
                  y={barTop}
                  width={barW}
                  height={barH}
                  rx={amt > 0 ? 4 : 1}
                  fill={barFill}
                  opacity={barOpacity}
                  style={{ transition: 'opacity 0.14s ease' }}
                />
                {showLabel && (
                  <text
                    x={cx}
                    y={h - 8}
                    textAnchor="middle"
                    fontSize="11"
                    fill={
                      isSel || isHov
                        ? 'var(--dsw-alias-state-business-primary, var(--scu-accent))'
                        : 'var(--dsw-alias-label-secondary, var(--scu-text-sub))'
                    }
                    fontWeight={isSel || isHov ? 600 : 400}
                  >
                    {d.shortDate}
                  </text>
                )}
              </g>
            )
          })}

          {/* 均值参考虚线 */}
          {avgY !== null && (
            <g pointerEvents="none">
              <line
                x1={padL}
                y1={avgY}
                x2={w - padR}
                y2={avgY}
                stroke="var(--dsw-alias-state-warn-primary, var(--scu-amber))"
                strokeWidth="1.4"
                strokeDasharray="4 3"
              />
              <text
                x={w - padR}
                y={Math.max(padT + 10, avgY - 5)}
                textAnchor="end"
                fontSize="11"
                fontWeight="500"
                fill="var(--dsw-alias-state-warn-primary, var(--scu-amber))"
              >
                日均 ¥{avgDailyValue.toFixed(1)}
              </text>
            </g>
          )}

          {/* 整列透明交互热区 */}
          {dailyTrend.map((d, i) => {
            const isSel = activeDate === d.date
            return (
              <rect
                key={`hit-${d.date || i}`}
                x={padL + colW * i}
                y={0}
                width={colW}
                height={h}
                fill="transparent"
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => setHoveredIdx(i)}
                onClick={() => d?.date && setActiveDate(isSel ? 'all' : d.date)}
              />
            )
          })}
        </svg>

        {/* 悬浮明细 Tooltip */}
        {hovered && (
          <div
            className="scu-tooltip scu-num"
            style={{
              position: 'absolute',
              top: 6,
              ...(flipLeft
                ? { right: `${((w - hoveredX) / w) * 100}%`, marginRight: 10 }
                : { left: `${(hoveredX / w) * 100}%`, marginLeft: 10 }),
              pointerEvents: 'none',
              zIndex: 10,
              minWidth: 184,
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 10,
                fontWeight: 600,
                marginBottom: 5,
                paddingBottom: 5,
                borderBottom: '1px solid var(--dsw-alias-border-l2, var(--scu-border))',
              }}
            >
              <span>{hovered.date}</span>
              <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                {hovered.weekday || ''}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 3 }}>
              <span style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>当日支出</span>
              <span style={{ fontWeight: 650 }}>¥ {Number(hovered.amount || 0).toFixed(2)}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 4 }}>
              <span style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>消费笔数</span>
              <span>{Number(hovered.count || 0)} 笔</span>
            </div>
            {avgDailyValue > 0 && Number(hovered.amount || 0) > 0 && (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: 12,
                  paddingTop: 4,
                  marginTop: 4,
                  borderTop: '1px solid var(--dsw-alias-border-l2, var(--scu-border))',
                  fontSize: 11,
                }}
              >
                <span style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>较日均</span>
                <span
                  style={{
                    fontWeight: 600,
                    color:
                      Number(hovered.amount) > avgDailyValue
                        ? 'var(--dsw-alias-state-warn-primary, var(--scu-amber))'
                        : 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                  }}
                >
                  {Number(hovered.amount) >= avgDailyValue
                    ? `+¥${(Number(hovered.amount) - avgDailyValue).toFixed(2)}`
                    : `-¥${(avgDailyValue - Number(hovered.amount)).toFixed(2)}`}
                </span>
              </div>
            )}
            <div style={{ marginTop: 4, fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))' }}>
              {activeDate === hovered.date ? '再次点击取消筛选' : '点击柱条筛选当日流水'}
            </div>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园一卡通流水与记账</span>
          {lastUpdated && <span className="scu-badge scu-num">同步 {lastUpdated}</span>}
        </div>
        <button
          type="button"
          className="scu-btn"
          disabled={refreshing || bookLoading}
          onClick={() => {
            onRefresh?.()
            fetchBookkeeping(true)
          }}
        >
          <RefreshIcon size={13} className={refreshing || bookLoading ? 'scu-spin' : ''} /> 刷新账单
        </button>
      </div>

      <ErrorBanner message={errorMsg || bookErr} onRetry={() => fetchBookkeeping(true)} />

      {bookLoading && !bookData ? (
        <SkeletonCards count={4} height={95} />
      ) : (
        <>
          <div className="scu-kpi-grid">
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>物理卡余额</span><CreditCardIcon size={14} /></div>
              <div className="scu-kpi-value scu-num" style={{ color: 'var(--dsw-alias-state-success-primary, var(--scu-green))' }}>
                ¥ {bookData?.balance ?? cardData?.balance ?? (loading ? '...' : '--')}
              </div>
              <div className="scu-kpi-sub">卡片状态：{bookData?.cardStatus || '正常'}</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>今日支出</span></div>
              <div className="scu-kpi-value scu-num">¥ {Number(summary.todaySpent ?? 0).toFixed(2)}</div>
              <div className="scu-kpi-sub scu-num">日均 ¥ {summary.avgDailySpent ?? '--'}</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>本周支出</span></div>
              <div className="scu-kpi-value scu-num">¥ {Number(summary.weekSpent ?? 0).toFixed(2)}</div>
              <div className="scu-kpi-sub">周一至今在校消费</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>本月累计</span></div>
              <div className="scu-kpi-value scu-num">¥ {Number(summary.monthSpent ?? 0).toFixed(2)}</div>
              <div className="scu-kpi-sub scu-num">共 {summary.totalRecords || 0} 笔近 30 天记录</div>
            </div>
          </div>

          {dailyTrend.length > 0 && (
            <div className="scu-card" style={{ marginBottom: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
                  <span className="scu-section-title" style={{ margin: 0 }}>近 14 天每日消费分布</span>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 12, fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: 2,
                          background: 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
                          opacity: 0.75,
                        }}
                      />
                      每日支出
                    </span>
                    {avgDailyValue > 0 && (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }} className="scu-num">
                        <span
                          style={{
                            width: 12,
                            height: 0,
                            borderTop: '1.5px dashed var(--dsw-alias-state-warn-primary, var(--scu-amber))',
                          }}
                        />
                        日均 ¥{avgDailyValue.toFixed(2)}
                      </span>
                    )}
                  </div>
                </div>
                {activeDate !== 'all' && (
                  <button type="button" className="scu-btn scu-btn--sm" onClick={() => setActiveDate('all')}>
                    <XIcon size={12} /> 取消筛选 ({String(activeDate || '').slice(5)})
                  </button>
                )}
              </div>
              {renderTrendChart()}
            </div>
          )}

          {/* 按天消费流水列表（单一卡片容器 + 分节头 + 轻量分割行，消灭多重框嵌套） */}
          {shownDays.length === 0 ? (
            <EmptyState
              icon={<CreditCardIcon size={28} />}
              title={activeDate !== 'all' ? `${activeDate} 暂无消费记录` : '暂无一卡通流水记录'}
              subtitle={activeDate !== 'all' ? '点击下方按钮恢复查看近 30 天全部账单' : '近期有刷卡消费后将在此自动汇总'}
              action={
                activeDate !== 'all' && (
                  <button type="button" className="scu-btn" onClick={() => setActiveDate('all')}>
                    查看全部日期
                  </button>
                )
              }
            />
          ) : (
            <div className="scu-card" style={{ padding: 0, overflow: 'hidden' }}>
              <div
                style={{
                  padding: '12px 18px',
                  borderBottom: '1px solid var(--dsw-alias-border-l2, var(--scu-border))',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="scu-section-title" style={{ margin: 0 }}>
                    {activeDate === 'all' ? '近期消费流水明细' : `${activeDate} 当日流水`}
                  </span>
                  <span className="scu-badge scu-num">{shownRecordCount} 笔</span>
                </div>
                {activeDate !== 'all' && (
                  <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={() => setActiveDate('all')}>
                    查看全部日期
                  </button>
                )}
              </div>

              <div>
                {shownDays.map((day, dayIdx) => (
                  <div
                    key={day.date}
                    style={{
                      borderTop: dayIdx === 0 ? 'none' : '1px solid var(--dsw-alias-border-l2, var(--scu-border))',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 10,
                        padding: '8px 18px',
                        background: 'var(--dsw-alias-bg-module-platform, var(--scu-surface-sub))',
                        borderBottom: '1px solid var(--dsw-alias-border-l1, var(--scu-border))',
                        fontSize: 12,
                      }}
                    >
                      <span className="scu-num" style={{ fontWeight: 600, color: 'var(--dsw-alias-label-primary, var(--scu-text))' }}>
                        {day.date} · {day.weekday}
                      </span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        {Number(day.rechargeAmt || 0) > 0 && (
                          <span className="scu-badge scu-badge--green scu-num">
                            充值 +¥{Number(day.rechargeAmt).toFixed(2)}
                          </span>
                        )}
                        <span className="scu-num" style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                          支出 <strong style={{ color: 'var(--dsw-alias-label-primary, var(--scu-text))' }}>¥{Number(day.totalSpent || 0).toFixed(2)}</strong> · {day.count} 笔
                        </span>
                      </div>
                    </div>

                    <div className="scu-list">
                      {(day.records || []).map((r) => (
                        <div
                          key={r.id}
                          className="scu-list-row"
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 12,
                            padding: '11px 18px',
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span style={{ fontWeight: 500, fontSize: 13 }}>{r.merchant || r.type || '校园交易'}</span>
                              {r.userNote && (
                                <span className="scu-badge scu-badge--blue" style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                  {r.userNote}
                                </span>
                              )}
                            </div>
                            <div
                              className="scu-num"
                              style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', marginTop: 3 }}
                            >
                              {r.time || '--'}{r.balance ? ` · 交易后余额 ¥${r.balance}` : ''}
                            </div>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                            <span
                              className="scu-num"
                              style={{
                                fontSize: 14,
                                fontWeight: 650,
                                color: r.isRecharge
                                  ? 'var(--dsw-alias-state-success-primary, var(--scu-green))'
                                  : 'var(--dsw-alias-label-primary, var(--scu-text))',
                              }}
                            >
                              {r.isRecharge ? `+¥${Number(r.amount || 0).toFixed(2)}` : `-¥${Number(r.amount || 0).toFixed(2)}`}
                            </span>
                            <button
                              type="button"
                              className="scu-btn scu-btn--ghost scu-btn--sm"
                              onClick={() => {
                                setNoteItem(r)
                                setNoteInput(r.userNote || '')
                              }}
                              aria-label="编辑消费备注"
                            >
                              <EditIcon size={12} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      <Modal open={Boolean(noteItem)} onClose={() => setNoteItem(null)} title="编辑消费备注">
        {noteItem && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div
              className="scu-card--flat scu-num"
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--scu-radius-md)',
                fontSize: 12,
                color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <span>{noteItem.merchant || noteItem.type}</span>
              <strong style={{ color: 'var(--dsw-alias-label-primary, var(--scu-text))' }}>
                ¥{Number(noteItem.amount || 0).toFixed(2)}
              </strong>
            </div>
            <input
              className="scu-input"
              placeholder="输入记账备注（留空保存可清除备注，如：聚餐、教材）"
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !saving) saveNote()
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="scu-btn scu-btn--ghost" onClick={() => setNoteItem(null)} disabled={saving}>
                取消
              </button>
              <button type="button" className="scu-btn scu-btn--primary" onClick={saveNote} disabled={saving}>
                {saving ? '保存中...' : '保存备注'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  )
}
