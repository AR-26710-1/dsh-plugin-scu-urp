import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch, getAuthToken, SERVICE_URL } from '../../api.js'
import { ArrowLeftIcon, RefreshIcon, ZapIcon, MapPinIcon, SnowflakeIcon } from '../../icons.jsx'
import { Modal, ErrorBanner } from '../../components/UiPrimitives.jsx'

export function ElectricityPanel({ onBack, eleData, loading, refreshing, lastUpdated, errorMsg, onRefresh }) {
  const [trendDays, setTrendDays] = useState(14)
  const [trendData, setTrendData] = useState(null)
  const [trendLoading, setTrendLoading] = useState(false)
  const [hoveredIdx, setHoveredIdx] = useState(null)

  // 换房弹窗
  const [showSwitchModal, setShowSwitchModal] = useState(false)
  const [campuses, setCampuses] = useState([])
  const [buildings, setBuildings] = useState([])
  const [units, setUnits] = useState([])
  const [selCampus, setSelCampus] = useState('')
  const [selBuilding, setSelBuilding] = useState('')
  const [selUnit, setSelUnit] = useState('')
  const [inputRoom, setInputRoom] = useState('')
  const [switchLoading, setSwitchLoading] = useState(false)
  const [switchMsg, setSwitchMsg] = useState('')

  // 充值弹窗
  const [showRechargeModal, setShowRechargeModal] = useState(false)
  const [rechargeStep, setRechargeStep] = useState('select')
  const [rechargeType, setRechargeType] = useState(1)
  const [rechargeAmt, setRechargeAmt] = useState(50)
  const [customAmt, setCustomAmt] = useState('')
  const [rechargeLoading, setRechargeLoading] = useState(false)
  const [rechargeErr, setRechargeErr] = useState('')
  const [orderInfo, setOrderInfo] = useState(null)
  const [pollStatusText, setPollStatusText] = useState('')
  const pollRef = useRef(null)

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  useEffect(() => stopPolling, [])

  const fetchTrend = useCallback(async (days) => {
    setTrendLoading(true)
    try {
      const resp = await apiFetch(`/api/electricity/history?days=${days}`)
      if (resp.ok) setTrendData(await resp.json())
    } catch {}
    finally {
      setTrendLoading(false)
    }
  }, [])

  const prevLastUpdatedRef = useRef(lastUpdated)
  useEffect(() => {
    setHoveredIdx(null)
    fetchTrend(trendDays)
  }, [trendDays, fetchTrend])

  useEffect(() => {
    if (prevLastUpdatedRef.current !== lastUpdated) {
      prevLastUpdatedRef.current = lastUpdated
      if (lastUpdated) fetchTrend(trendDays)
    }
  }, [lastUpdated, trendDays, fetchTrend])

  const openSwitchModal = async () => {
    setShowSwitchModal(true)
    setSwitchMsg('')
    if (campuses.length === 0) {
      try {
        const resp = await apiFetch('/api/electricity/campuses')
        if (resp.ok) {
          const d = await resp.json()
          setCampuses(d.campuses || [])
        }
      } catch {}
    }
  }

  const handleCampusChange = async (code) => {
    setSelCampus(code)
    setSelBuilding('')
    setSelUnit('')
    setBuildings([])
    setUnits([])
    if (!code) return
    const resp = await apiFetch(`/api/electricity/buildings?schoolCode=${encodeURIComponent(code)}`)
    if (resp.ok) setBuildings((await resp.json()).buildings || [])
  }

  const handleBuildingChange = async (code) => {
    setSelBuilding(code)
    setSelUnit('')
    setUnits([])
    if (!code || !selCampus) return
    const resp = await apiFetch(`/api/electricity/units?schoolCode=${encodeURIComponent(selCampus)}&regCode=${encodeURIComponent(code)}`)
    if (resp.ok) setUnits((await resp.json()).units || [])
  }

  const handleVerifyRoom = async () => {
    if (!selCampus || !selBuilding || !inputRoom.trim()) {
      return setSwitchMsg('请完整选择校区、楼栋并填写房间号')
    }
    setSwitchLoading(true)
    setSwitchMsg('')
    try {
      const resp = await apiFetch('/api/electricity/verify-room', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ schoolCode: selCampus, regCode: selBuilding, unitCode: selUnit, roomNo: inputRoom.trim() }),
      })
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '绑定宿舍失败')
      setShowSwitchModal(false)
      onRefresh?.()
    } catch (e) {
      setSwitchMsg(e.message)
    } finally {
      setSwitchLoading(false)
    }
  }

  const handleCreateOrder = async () => {
    const amt = customAmt ? parseFloat(customAmt) : rechargeAmt
    if (isNaN(amt) || amt < 1 || amt > 500) {
      return setRechargeErr('单次充值金额须在 1 ~ 500 元之间')
    }
    const payWin = window.open('about:blank', '_blank')
    setRechargeLoading(true)
    setRechargeErr('')
    try {
      const resp = await apiFetch('/api/electricity/recharge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: rechargeType, amount: amt }),
      })
      const d = await resp.json()
      if (!resp.ok || !d.success) {
        if (payWin && !payWin.closed) payWin.close()
        throw new Error(d.message || d.detail || '创建订单失败')
      }
      setOrderInfo(d)
      setRechargeStep('paying')
      const tk = await getAuthToken()
      const gatewayUrl = d.gatewayUrl || `${SERVICE_URL}/api/electricity/pay_gateway?orderNo=${encodeURIComponent(d.orderNo || '')}${tk ? `&token=${encodeURIComponent(tk)}` : ''}`
      if (payWin) payWin.location.href = gatewayUrl
      else window.open(gatewayUrl, '_blank')

      const initialBal = (rechargeType === 1 ? eleData?.light?.balance : eleData?.air?.balance) ?? null
      let count = 0
      stopPolling()
      setPollStatusText('已拉起官方支付收银台，正在检测入账...')
      pollRef.current = setInterval(async () => {
        count += 1
        if (count > 12) {
          stopPolling()
          setPollStatusText('系统通常 1~5 分钟内入账，可稍后手动刷新查看。')
          return
        }
        try {
          const r = await apiFetch('/api/electricity/status?refresh=true')
          if (r.ok) {
            const res = await r.json()
            const curBal = (rechargeType === 1 ? res?.light?.balance : res?.air?.balance) ?? null
            if (curBal !== null && initialBal !== null && curBal > initialBal) {
              stopPolling()
              setRechargeStep('success')
              onRefresh?.()
            } else {
              setPollStatusText(`正在检测入账状态 (${count * 5}s)...`)
            }
          }
        } catch {}
      }, 5000)
    } catch (e) {
      setRechargeErr(e.message)
    } finally {
      setRechargeLoading(false)
    }
  }

  const renderFeeCard = (title, icon, data, feeType) => {
    const bal = data?.balance ?? null
    const price = data?.price || 0.5464
    const isLow = bal !== null && bal < 10
    return (
      <div className="scu-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 170 }}>
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 15, fontWeight: 600 }}>
              {icon} {title}
            </span>
            {bal !== null && (
              <span className={`scu-badge ${isLow ? 'scu-badge--red' : 'scu-badge--green'}`}>
                {isLow ? '电量偏低' : '电量充足'}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
            <span className="scu-num" style={{ fontSize: 34, fontWeight: 700, letterSpacing: '-0.02em' }}>
              {bal !== null ? bal.toFixed(2) : loading ? '...' : '--'}
            </span>
            <span style={{ fontSize: 13, color: 'var(--scu-text-sub)' }}>度</span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginTop: 4 }} className="scu-num">
            预估余额 ¥ {bal !== null ? (bal * price).toFixed(2) : '--'} · 单价 {price.toFixed(4)} 元/度
          </div>
        </div>
        <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--scu-border)', display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="scu-btn scu-btn--accent"
            onClick={() => {
              setRechargeType(feeType)
              setRechargeStep('select')
              setRechargeErr('')
              setShowRechargeModal(true)
            }}
          >
            <ZapIcon size={12} /> 在线购电
          </button>
        </div>
      </div>
    )
  }

  const timeline = trendData?.timeline || []
  const dailyUsageMap = {}
  ;(trendData?.dailyUsage || []).forEach((u) => {
    if (u?.date) dailyUsageMap[u.date] = u
  })

  const renderTrendChart = () => {
    if (trendLoading && !trendData) return <div className="scu-skeleton" style={{ height: 150 }} />
    if (timeline.length < 2) {
      return (
        <div style={{ textAlign: 'center', padding: '28px 12px', fontSize: 12, color: 'var(--scu-text-sub)' }}>
          本地已记录 {timeline.length} 条真实抄表快照，积累 2 条以上后自动绘制耗电走势折线图。
        </div>
      )
    }
    const w = 620, h = 160, padL = 40, padR = 20, padT = 18, padB = 26
    const maxV = Math.max(...timeline.map((p) => p.total || 0), 10)
    const getX = (i) => padL + (i / (timeline.length - 1)) * (w - padL - padR)
    const getY = (v) => padT + (h - padT - padB) * (1 - (v || 0) / maxV)
    const totalPath = timeline.map((p, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getY(p.total).toFixed(1)}`).join(' ')
    const airPath = timeline.map((p, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getY(p.air).toFixed(1)}`).join(' ')
    const lightPath = timeline.map((p, i) => `${i === 0 ? 'M' : 'L'} ${getX(i).toFixed(1)} ${getY(p.light).toFixed(1)}`).join(' ')

    const activeIdx = hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < timeline.length ? hoveredIdx : null
    const hovered = activeIdx !== null ? timeline[activeIdx] : null
    const hoveredX = activeIdx !== null ? getX(activeIdx) : 0
    const hoveredUsage = hovered?.date ? dailyUsageMap[hovered.date] : null
    const tickStep = timeline.length <= 7 ? 1 : Math.ceil((timeline.length - 1) / 5)
    const yTicks = [0, maxV / 2, maxV]
    const flipLeft = hoveredX / w > 0.55

    return (
      <div style={{ position: 'relative' }} onMouseLeave={() => setHoveredIdx(null)}>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}>
          {yTicks.map((v, idx) => {
            const y = getY(v)
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="var(--scu-border)" strokeDasharray="3 3" />
                <text x={padL - 6} y={y + 3} textAnchor="end" fontSize="9" fill="var(--scu-text-sub)">
                  {v.toFixed(0)}
                </text>
              </g>
            )
          })}
          <path d={totalPath} fill="none" stroke="var(--scu-accent)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <path d={airPath} fill="none" stroke="#10b981" strokeWidth="1.6" strokeDasharray="4 3" strokeLinecap="round" />
          <path d={lightPath} fill="none" stroke="#f59e0b" strokeWidth="1.6" strokeDasharray="2 2" strokeLinecap="round" />

          {hovered && (
            <line
              x1={hoveredX}
              y1={padT}
              x2={hoveredX}
              y2={h - padB}
              stroke="var(--scu-border-strong)"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
          )}

          {timeline.map((p, i) => {
            const cx = getX(i)
            const isActive = i === activeIdx
            const showLabel = i === 0 || i === timeline.length - 1 || i % tickStep === 0
            return (
              <g key={i}>
                <circle
                  cx={cx}
                  cy={getY(p.total)}
                  r={isActive ? 4.8 : 2.8}
                  fill="var(--scu-accent)"
                  stroke={isActive ? 'var(--dsw-alias-bg, #ffffff)' : 'none'}
                  strokeWidth={isActive ? 1.8 : 0}
                />
                {isActive && (
                  <>
                    <circle
                      cx={cx}
                      cy={getY(p.air)}
                      r="4"
                      fill="#10b981"
                      stroke="var(--dsw-alias-bg, #ffffff)"
                      strokeWidth="1.6"
                    />
                    <circle
                      cx={cx}
                      cy={getY(p.light)}
                      r="4"
                      fill="#f59e0b"
                      stroke="var(--dsw-alias-bg, #ffffff)"
                      strokeWidth="1.6"
                    />
                  </>
                )}
                {showLabel && (
                  <text
                    x={cx}
                    y={h - 6}
                    textAnchor="middle"
                    fontSize="9"
                    fill={isActive ? 'var(--scu-accent)' : 'var(--scu-text-sub)'}
                    fontWeight={isActive ? 600 : 400}
                  >
                    {p.shortDate}
                  </text>
                )}
              </g>
            )
          })}

          {/* 透明垂直热区，确保鼠标在折线任意横向位置都能流畅触发预览 */}
          {timeline.map((p, i) => {
            const cx = getX(i)
            const leftEdge = i === 0 ? 0 : (getX(i - 1) + cx) / 2
            const rightEdge = i === timeline.length - 1 ? w : (cx + getX(i + 1)) / 2
            return (
              <rect
                key={`hit-${i}`}
                x={leftEdge}
                y={0}
                width={Math.max(1, rightEdge - leftEdge)}
                height={h}
                fill="transparent"
                style={{ cursor: 'crosshair' }}
                onMouseEnter={() => setHoveredIdx(i)}
                onClick={() => setHoveredIdx((cur) => (cur === i ? null : i))}
              />
            )
          })}
        </svg>

        {hovered && (
          <div
            className="scu-num"
            style={{
              position: 'absolute',
              top: 6,
              ...(flipLeft
                ? { right: `${((w - hoveredX) / w) * 100}%`, marginRight: 10 }
                : { left: `${(hoveredX / w) * 100}%`, marginLeft: 10 }),
              pointerEvents: 'none',
              zIndex: 10,
              minWidth: 176,
              padding: '8px 10px',
              borderRadius: 'var(--scu-radius-md)',
              background: 'var(--dsw-alias-bg-panel, var(--scu-surface-elevated))',
              border: '1px solid var(--scu-border-strong)',
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
              backdropFilter: 'blur(8px)',
              color: 'var(--scu-text)',
              fontSize: 11,
              lineHeight: 1.55,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, fontWeight: 600, marginBottom: 4, paddingBottom: 4, borderBottom: '1px solid var(--scu-border)' }}>
              <span>{hovered.date || hovered.shortDate}</span>
              {hovered.time && (
                <span style={{ fontSize: 10, fontWeight: 400, color: 'var(--scu-text-sub)' }}>
                  {hovered.time.slice(0, 5)}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--scu-text-sub)' }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--scu-accent)' }} />
                总余电
              </span>
              <span style={{ fontWeight: 600 }}>
                {Number(hovered.total ?? 0).toFixed(2)} 度 · ¥{Number(hovered.cost ?? 0).toFixed(2)}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--scu-text-sub)' }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#10b981' }} />
                空调
              </span>
              <span>
                {Number(hovered.air ?? 0).toFixed(2)} 度 · ¥{Number(hovered.airCost ?? 0).toFixed(2)}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--scu-text-sub)' }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#f59e0b' }} />
                照明
              </span>
              <span>
                {Number(hovered.light ?? 0).toFixed(2)} 度 · ¥{Number(hovered.lightCost ?? 0).toFixed(2)}
              </span>
            </div>
            {hoveredUsage && (
              <div style={{ marginTop: 4, paddingTop: 4, borderTop: '1px solid var(--scu-border)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--scu-text-sub)' }}>
                    {hoveredUsage.elapsedHours ? `折合日均(${hoveredUsage.elapsedHours}h)` : '折合日均'}
                  </span>
                  <span style={{ fontWeight: 600, color: 'var(--scu-accent)' }}>
                    {hoveredUsage.isRecharged && Number(hoveredUsage.periodUsedDegrees ?? 0) === 0
                      ? '期间含充值'
                      : `${Number(hoveredUsage.usedDegrees ?? 0).toFixed(2)} 度/天 · ¥${Number(hoveredUsage.cost ?? 0).toFixed(2)}`}
                  </span>
                </div>
                {Number(hoveredUsage.periodUsedDegrees ?? 0) > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 10, color: 'var(--scu-text-sub)' }}>
                    <span>{hoveredUsage.prevDate?.slice(5)} 至今实测</span>
                    <span>{Number(hoveredUsage.periodUsedDegrees).toFixed(2)} 度 · ¥{Number(hoveredUsage.periodCost ?? 0).toFixed(2)}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>宿舍电费监控</span>
          <span className="scu-badge">
            <MapPinIcon size={11} /> {eleData?.roomDisplay || '未绑定宿舍'}
          </span>
          {lastUpdated && <span className="scu-badge scu-num">抄表 {lastUpdated}</span>}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="scu-btn" onClick={openSwitchModal}>更换宿舍</button>
          <button type="button" className="scu-btn" onClick={onRefresh} disabled={refreshing || loading}>
            <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新电量
          </button>
        </div>
      </div>

      <ErrorBanner message={errorMsg} onRetry={onRefresh} />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14, marginBottom: 16 }}>
        {renderFeeCard('宿舍照明电费', <ZapIcon size={16} />, eleData?.light, 1)}
        {renderFeeCard('空调动力电费', <SnowflakeIcon size={16} />, eleData?.air, 2)}
      </div>

      <div className="scu-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 14, fontWeight: 600 }}>历史耗电趋势</span>
            <span className="scu-badge scu-badge--blue">总电量</span>
            <span className="scu-badge scu-badge--green">空调</span>
            <span className="scu-badge scu-badge--amber">照明</span>
            {trendData?.summary?.avgDailyUsage > 0 && (
              <span
                className="scu-badge scu-num"
                title={trendData.summary.periodSpanDays ? `基于近 ${trendData.summary.periodSpanDays} 天实际跨度计算（日均约 ¥${trendData.summary.avgDailyCost ?? '--'}）` : undefined}
              >
                日均约 {trendData.summary.avgDailyUsage} 度 · 预计可用 {trendData.summary.estimatedDaysLeft} 天
              </span>
            )}
          </div>
          <div className="scu-seg">
            {[7, 14, 30].map((d) => (
              <button key={d} type="button" className={`scu-seg-btn ${trendDays === d ? 'is-active' : ''}`} onClick={() => setTrendDays(d)}>
                近 {d} 天
              </button>
            ))}
          </div>
        </div>
        {renderTrendChart()}
      </div>

      {/* 换房向导弹窗 */}
      <Modal open={showSwitchModal} onClose={() => setShowSwitchModal(false)} title="绑定 / 更换宿舍房间">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {switchMsg && <div className="scu-alert scu-alert--error">{switchMsg}</div>}
          <select className="scu-select" value={selCampus} onChange={(e) => handleCampusChange(e.target.value)}>
            <option value="">请选择校区...</option>
            {campuses.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </select>
          <select className="scu-select" value={selBuilding} onChange={(e) => handleBuildingChange(e.target.value)} disabled={!selCampus}>
            <option value="">请选择楼栋...</option>
            {buildings.map((b) => <option key={b.code} value={b.code}>{b.name}</option>)}
          </select>
          {units.length > 0 && (
            <select className="scu-select" value={selUnit} onChange={(e) => setSelUnit(e.target.value)}>
              <option value="">请选择单元（如有）...</option>
              {units.map((u) => <option key={u.code} value={u.code}>{u.name}</option>)}
            </select>
          )}
          <input className="scu-input" placeholder="输入寝室房间号（如 101）" value={inputRoom} onChange={(e) => setInputRoom(e.target.value)} />
          <button type="button" className="scu-btn scu-btn--primary" onClick={handleVerifyRoom} disabled={switchLoading}>
            {switchLoading ? '校验绑定中...' : '校验并绑定宿舍'}
          </button>
        </div>
      </Modal>

      {/* 在线购电弹窗 */}
      <Modal
        open={showRechargeModal}
        onClose={() => { stopPolling(); setShowRechargeModal(false) }}
        title={rechargeType === 1 ? '宿舍照明在线购电' : '空调动力在线购电'}
      >
        {rechargeStep === 'select' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {rechargeErr && <div className="scu-alert scu-alert--error">{rechargeErr}</div>}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {[20, 50, 100, 200].map((amt) => (
                <button
                  key={amt}
                  type="button"
                  className={`scu-btn ${!customAmt && rechargeAmt === amt ? 'scu-btn--accent' : ''}`}
                  onClick={() => { setCustomAmt(''); setRechargeAmt(amt) }}
                >
                  ¥ {amt}
                </button>
              ))}
            </div>
            <input
              type="number"
              className="scu-input"
              placeholder="或输入自定义金额 (1~500 元)"
              value={customAmt}
              onChange={(e) => setCustomAmt(e.target.value)}
            />
            <button type="button" className="scu-btn scu-btn--primary" onClick={handleCreateOrder} disabled={rechargeLoading}>
              {rechargeLoading ? '正在生成官方订单...' : '前往川大官方收银台支付'}
            </button>
          </div>
        )}
        {rechargeStep === 'paying' && (
          <div style={{ textAlign: 'center', padding: '16px 0' }}>
            <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>等待支付完成</div>
            <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 14 }}>{pollStatusText}</div>
            {orderInfo?.gatewayUrl && (
              <button type="button" className="scu-btn scu-btn--accent" onClick={() => window.open(orderInfo.gatewayUrl, '_blank')}>
                重新打开支付页面
              </button>
            )}
          </div>
        )}
        {rechargeStep === 'success' && (
          <div style={{ textAlign: 'center', padding: '16px 0' }}>
            <div style={{ fontSize: 16, fontWeight: 650, color: 'var(--scu-green)', marginBottom: 8 }}>购电成功并已到账！</div>
            <button type="button" className="scu-btn scu-btn--primary" onClick={() => setShowRechargeModal(false)}>完成</button>
          </div>
        )}
      </Modal>
    </div>
  )
}
