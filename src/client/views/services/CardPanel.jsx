import React, { useState, useEffect, useCallback } from 'react'
import { apiFetch } from '../../api.js'
import { ArrowLeftIcon, RefreshIcon, CreditCardIcon, EditIcon } from '../../icons.jsx'
import { Modal, ErrorBanner, SkeletonCards } from '../../components/UiPrimitives.jsx'

export function CardPanel({ onBack, cardData, loading, refreshing, lastUpdated, errorMsg, onRefresh }) {
  const [bookData, setBookData] = useState(null)
  const [bookLoading, setBookLoading] = useState(true)
  const [activeDate, setActiveDate] = useState('all')
  const [noteItem, setNoteItem] = useState(null)
  const [noteInput, setNoteInput] = useState('')
  const [saving, setSaving] = useState(false)

  const fetchBookkeeping = useCallback(async (force = false) => {
    setBookLoading(true)
    try {
      const resp = await apiFetch(`/api/wfw/card/bookkeeping${force ? '?refresh=true' : ''}`)
      if (resp.ok) setBookData(await resp.json())
    } catch {}
    finally {
      setBookLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchBookkeeping(false)
  }, [fetchBookkeeping])

  const saveNote = async () => {
    if (!noteItem) return
    setSaving(true)
    try {
      const resp = await apiFetch('/api/wfw/card/note', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recordId: noteItem.id, note: noteInput.trim() }),
      })
      if (resp.ok && bookData) {
        const nextDays = (bookData.dailyExpenseList || []).map((d) => ({
          ...d,
          records: d.records.map((r) => (r.id === noteItem.id ? { ...r, userNote: noteInput.trim() } : r)),
        }))
        setBookData({ ...bookData, dailyExpenseList: nextDays })
        setNoteItem(null)
      }
    } catch {}
    finally {
      setSaving(false)
    }
  }

  const summary = bookData?.summary || {}
  const dailyTrend = bookData?.dailyTrend || []
  const dayList = bookData?.dailyExpenseList || []
  const shownDays = activeDate === 'all' ? dayList : dayList.filter((d) => d.date === activeDate)
  const maxTrend = Math.max(...dailyTrend.map((d) => d.amount || 0), 1)

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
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

      <ErrorBanner message={errorMsg} onRetry={() => fetchBookkeeping(true)} />

      {bookLoading && !bookData ? (
        <SkeletonCards count={4} height={95} />
      ) : (
        <>
          <div className="scu-kpi-grid">
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>物理卡余额</span><CreditCardIcon size={14} /></div>
              <div className="scu-kpi-value" style={{ color: 'var(--scu-green)' }}>
                ¥ {bookData?.balance ?? cardData?.balance ?? (loading ? '...' : '--')}
              </div>
              <div className="scu-kpi-sub">卡片状态: {bookData?.cardStatus || '正常'}</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>今日支出</span></div>
              <div className="scu-kpi-value">¥ {(summary.todaySpent ?? 0).toFixed(2)}</div>
              <div className="scu-kpi-sub scu-num">日均 ¥ {summary.avgDailySpent ?? '--'}</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>本周支出</span></div>
              <div className="scu-kpi-value">¥ {(summary.weekSpent ?? 0).toFixed(2)}</div>
              <div className="scu-kpi-sub">周一至今在校消费</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>本月累计</span></div>
              <div className="scu-kpi-value">¥ {(summary.monthSpent ?? 0).toFixed(2)}</div>
              <div className="scu-kpi-sub scu-num">共 {summary.totalRecords || 0} 笔近30天记录</div>
            </div>
          </div>

          {dailyTrend.length > 0 && (
            <div className="scu-card" style={{ marginBottom: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>近 14 天每日消费分布（点击柱条筛选单日流水）</span>
                {activeDate !== 'all' && (
                  <button type="button" className="scu-btn" onClick={() => setActiveDate('all')}>查看全部日期</button>
                )}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: `repeat(${dailyTrend.length}, 1fr)`, gap: 6, alignItems: 'end', height: 110 }}>
                {dailyTrend.map((d) => {
                  const pct = Math.max(4, Math.round((d.amount / maxTrend) * 80))
                  const isSel = activeDate === d.date
                  return (
                    <div
                      key={d.date}
                      style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, cursor: 'pointer' }}
                      onClick={() => setActiveDate(isSel ? 'all' : d.date)}
                      title={`${d.date} (${d.weekday}): ¥${d.amount.toFixed(2)}`}
                    >
                      <span className="scu-num" style={{ fontSize: 9, color: 'var(--scu-text-sub)' }}>
                        {d.amount > 0 ? d.amount.toFixed(0) : ''}
                      </span>
                      <div
                        style={{
                          width: '100%',
                          maxWidth: 26,
                          height: pct,
                          borderRadius: 4,
                          background: isSel ? 'var(--scu-accent)' : 'rgba(59, 130, 246, 0.35)',
                        }}
                      />
                      <span className="scu-num" style={{ fontSize: 9, color: isSel ? 'var(--scu-accent)' : 'var(--scu-text-sub)' }}>
                        {d.shortDate}
                      </span>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {shownDays.map((day) => (
              <div key={day.date} className="scu-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, paddingBottom: 8, borderBottom: '1px solid var(--scu-border)' }}>
                  <span style={{ fontWeight: 600, fontSize: 13 }} className="scu-num">
                    {day.date} · {day.weekday}
                  </span>
                  <span className="scu-badge scu-num">
                    支出 ¥{day.totalSpent.toFixed(2)} ({day.count} 笔)
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {day.records.map((r) => (
                    <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, fontSize: 13 }}>
                      <div>
                        <div style={{ fontWeight: 500 }}>{r.merchant || r.type}</div>
                        <div style={{ fontSize: 11, color: 'var(--scu-text-sub)' }} className="scu-num">
                          {r.time} {r.userNote ? `· 备注: ${r.userNote}` : ''}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span
                          className="scu-num"
                          style={{
                            fontWeight: 650,
                            color: r.isRecharge ? 'var(--scu-green)' : 'var(--scu-text)',
                          }}
                        >
                          {r.isRecharge ? `+${r.amount.toFixed(2)}` : `-${r.amount.toFixed(2)}`}
                        </span>
                        <button
                          type="button"
                          className="scu-btn"
                          style={{ padding: '3px 7px' }}
                          onClick={() => { setNoteItem(r); setNoteInput(r.userNote || '') }}
                          title="添加/编辑备注"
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
        </>
      )}

      <Modal open={Boolean(noteItem)} onClose={() => setNoteItem(null)} title="编辑消费备注">
        {noteItem && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 13, color: 'var(--scu-text-sub)' }}>
              {noteItem.merchant} · ¥{noteItem.amount}
            </div>
            <input
              className="scu-input"
              placeholder="输入记账备注（如：聚餐、教材）"
              value={noteInput}
              onChange={(e) => setNoteInput(e.target.value)}
            />
            <button type="button" className="scu-btn scu-btn--primary" onClick={saveNote} disabled={saving}>
              {saving ? '保存中...' : '保存备注'}
            </button>
          </div>
        )}
      </Modal>
    </div>
  )
}
