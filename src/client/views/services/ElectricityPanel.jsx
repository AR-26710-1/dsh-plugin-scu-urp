import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch, getAuthTicket, getServiceUrl, safeReadJson } from '../../api.js'
import { safeFixed } from '../../utils.js'
import { ArrowLeftIcon, RefreshIcon, ZapIcon, MapPinIcon, SnowflakeIcon } from '../../icons.jsx'
import { Modal, ErrorBanner, useToast } from '../../components/UiPrimitives.jsx'

export function ElectricityPanel({ onBack, eleData, loading, refreshing, lastUpdated, errorMsg, onRefresh }) {
  const { toast } = useToast()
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
  const [reopeningPay, setReopeningPay] = useState(false)
  const [rechargeErr, setRechargeErr] = useState('')
  const [orderInfo, setOrderInfo] = useState(null)
  const [pollStatusText, setPollStatusText] = useState('')
  const pollRef = useRef(null)
  const pollInFlightRef = useRef(false)
  const mountedRef = useRef(true)
  const trendSeqRef = useRef(0)
  const campusSeqRef = useRef(0)
  const buildingSeqRef = useRef(0)

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
    pollInFlightRef.current = false
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopPolling()
    }
  }, [stopPolling])

  const fetchTrend = useCallback(async (days) => {
    const seq = ++trendSeqRef.current
    setTrendLoading(true)
    try {
      const resp = await apiFetch(`/api/electricity/history?days=${days}`)
      if (seq !== trendSeqRef.current) return
      if (resp.ok) setTrendData(await safeReadJson(resp, null))
    } catch {}
    finally {
      if (seq === trendSeqRef.current) setTrendLoading(false)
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
          const d = await safeReadJson(resp, {})
          setCampuses(d.campuses || [])
        }
      } catch {}
    }
  }

  const handleCampusChange = async (code) => {
    const seq = ++campusSeqRef.current
    buildingSeqRef.current += 1
    setSelCampus(code)
    setSelBuilding('')
    setSelUnit('')
    setBuildings([])
    setUnits([])
    if (!code) return
    try {
      const resp = await apiFetch(`/api/electricity/buildings?schoolCode=${encodeURIComponent(code)}`)
      if (seq !== campusSeqRef.current) return
      if (resp.ok) setBuildings((await safeReadJson(resp, {})).buildings || [])
    } catch {}
  }

  const handleBuildingChange = async (code) => {
    const seq = ++buildingSeqRef.current
    setSelBuilding(code)
    setSelUnit('')
    setUnits([])
    if (!code || !selCampus) return
    try {
      const resp = await apiFetch(`/api/electricity/units?schoolCode=${encodeURIComponent(selCampus)}&regCode=${encodeURIComponent(code)}`)
      if (seq !== buildingSeqRef.current) return
      if (resp.ok) setUnits((await safeReadJson(resp, {})).units || [])
    } catch {}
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
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok) throw new Error(d.detail || d.message || '绑定宿舍失败')
      setShowSwitchModal(false)
      toast.success(d.message || '宿舍房间绑定成功')
      onRefresh?.()
    } catch (e) {
      setSwitchMsg(e.message)
    } finally {
      setSwitchLoading(false)
    }
  }

  const handleCreateOrder = async () => {
    const amt = customAmt ? parseFloat(customAmt) : rechargeAmt
    if (Number.isNaN(amt) || amt < 1 || amt > 500) {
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
      const d = await resp.json().catch(() => ({}))
      if (!resp.ok || !d.success) {
        if (payWin && !payWin.closed) payWin.close()
        throw new Error(d.message || d.detail || '创建订单失败')
      }

      // 优先使用后端返回的 gatewayUrl；否则仅允许申请短时效一次性 pay Ticket（严禁将 cli_* 拼入 URL）
      let resolvedGatewayUrl = d.gatewayUrl
      if (!resolvedGatewayUrl) {
        let tk = await getAuthTicket('pay')
        if (!tk) tk = await getAuthTicket('pay')
        if (!tk) {
          if (payWin && !payWin.closed) payWin.close()
          throw new Error('获取一次性支付票据失败，请稍后重试')
        }
        resolvedGatewayUrl = `${getServiceUrl()}/api/electricity/pay_gateway?orderNo=${encodeURIComponent(d.orderNo || '')}&token=${encodeURIComponent(tk)}`
      }

      setOrderInfo({ ...d, gatewayUrl: resolvedGatewayUrl })
      setRechargeStep('paying')
      try {
        if (payWin) payWin.location.href = resolvedGatewayUrl
        else window.open(resolvedGatewayUrl, '_blank', 'noopener,noreferrer')
      } catch {
        window.open(resolvedGatewayUrl, '_blank', 'noopener,noreferrer')
      }

      const initialBal = (rechargeType === 1 ? eleData?.light?.balance : eleData?.air?.balance) ?? null
      let count = 0
      stopPolling()
      setPollStatusText('已拉起官方支付收银台，正在检测入账...')
      pollRef.current = setInterval(async () => {
        if (pollInFlightRef.current) return
        count += 1
        if (count > 12) {
          stopPolling()
          setPollStatusText('系统通常 1~5 分钟内入账，可稍后手动刷新查看。')
          return
        }
        pollInFlightRef.current = true
        try {
          const r = await apiFetch('/api/electricity/status?refresh=true')
          if (!mountedRef.current) return
          if (r.ok) {
            const res = await safeReadJson(r, {})
            if (!mountedRef.current) return
            const curBal = (rechargeType === 1 ? res?.light?.balance : res?.air?.balance) ?? null
            if (curBal !== null && initialBal !== null && Number(curBal) > Number(initialBal)) {
              stopPolling()
              setRechargeStep('success')
              toast.success('购电成功并已到账！')
              onRefresh?.()
            } else {
              setPollStatusText(`正在检测入账状态 (${count * 5}s)...`)
            }
          }
        } catch {}
        finally {
          pollInFlightRef.current = false
        }
      }, 5000)
    } catch (e) {
      if (payWin && !payWin.closed) payWin.close()
      setRechargeErr(e.message)
    } finally {
      setRechargeLoading(false)
    }
  }

  // 重新打开支付页面时实时签发新的一次性 pay Ticket，避免首次打开已消费旧 Ticket 触发 401
  const handleReopenPayment = async () => {
    const orderNo = orderInfo?.orderNo
    if (!orderNo && !orderInfo?.gatewayUrl) {
      toast.error('未找到有效订单信息，请重新发起购电')
      return
    }
    const payWin = window.open('about:blank', '_blank')
    setReopeningPay(true)
    try {
      let freshUrl = ''
      if (orderNo) {
        let tk = await getAuthTicket('pay')
        if (!tk) tk = await getAuthTicket('pay')
        if (!tk) {
          throw new Error('获取支付票据失败，请稍后重试')
        }
        freshUrl = `${getServiceUrl()}/api/electricity/pay_gateway?orderNo=${encodeURIComponent(orderNo)}&token=${encodeURIComponent(tk)}`
      } else {
        freshUrl = orderInfo.gatewayUrl
      }

      try {
        if (payWin) payWin.location.href = freshUrl
        else window.open(freshUrl, '_blank', 'noopener,noreferrer')
      } catch {
        window.open(freshUrl, '_blank', 'noopener,noreferrer')
      }
    } catch (e) {
      if (payWin && !payWin.closed) payWin.close()
      toast.error(e?.message || '重新打开支付页面失败，请稍后重试')
    } finally {
      setReopeningPay(false)
    }
  }

  const renderFeeCard = (title, icon, tone, data, feeType) => {
    const rawBal = data?.balance
    const balNum = rawBal !== undefined && rawBal !== null && rawBal !== '' && typeof rawBal !== 'boolean' ? Number(rawBal) : NaN
    const hasBal = Number.isFinite(balNum)
    const rawPrice = Number(data?.price)
    const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0.5464
    const isLow = hasBal && balNum < 10
    const iconBoxStyle =
      tone === 'warn'
        ? {
            background: 'var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.11))',
            color: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))',
          }
        : {
            background: 'var(--dsw-alias-state-business-tertiary, rgba(37, 99, 235, 0.11))',
            color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
          }

    return (
      <div className="scu-card" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 174 }}>
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, fontSize: 14, fontWeight: 600 }}>
              <span
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  ...iconBoxStyle,
                }}
              >
                {icon}
              </span>
              {title}
            </span>
            {hasBal && (
              <span className={`scu-badge ${isLow ? 'scu-badge--red' : 'scu-badge--green'}`}>
                {isLow ? '电量偏低' : '电量充足'}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
            <span className="scu-num" style={{ fontSize: 32, fontWeight: 700, letterSpacing: '-0.02em' }}>
              {hasBal ? safeFixed(balNum, 2) : loading ? '...' : '--'}
            </span>
            <span style={{ fontSize: 13, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>度</span>
          </div>
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', marginTop: 4 }} className="scu-num">
            预估余额 ¥ {hasBal ? safeFixed(balNum * price, 2) : '--'} · 单价 {safeFixed(price, 4)} 元/度
          </div>
        </div>
        <div
          style={{
            marginTop: 14,
            paddingTop: 12,
            borderTop: '1px solid var(--dsw-alias-border-l1, var(--scu-border))',
            display: 'flex',
            justifyContent: 'flex-end',
          }}
        >
          <button
            type="button"
            className="scu-btn scu-btn--accent scu-btn--sm"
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
    if (trendLoading && !trendData) return <div className="scu-skeleton" style={{ height: 164 }} />
    if (timeline.length < 2) {
      return (
        <div style={{ textAlign: 'center', padding: '28px 12px', fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
          本地已记录 {timeline.length} 条真实抄表快照，积累 2 条以上后自动绘制耗电走势折线图。
        </div>
      )
    }
    const w = 640
    const h = 168
    const padL = 44
    const padR = 18
    const padT = 18
    const padB = 28
    const maxV = Math.max(...timeline.map((p) => p.total || 0), 10)
    const getX = (i) => padL + (i / (timeline.length - 1)) * (w - padL - padR)
    const getY = (v) => padT + (h - padT - padB) * (1 - (v || 0) / maxV)
    const totalPath = timeline.map((p, i) => `${i === 0 ? 'M' : 'L'} ${safeFixed(getX(i), 1, '0')} ${safeFixed(getY(Number(p?.total) || 0), 1, '0')}`).join(' ')
    const airPath = timeline.map((p, i) => `${i === 0 ? 'M' : 'L'} ${safeFixed(getX(i), 1, '0')} ${safeFixed(getY(Number(p?.air) || 0), 1, '0')}`).join(' ')
    const lightPath = timeline.map((p, i) => `${i === 0 ? 'M' : 'L'} ${safeFixed(getX(i), 1, '0')} ${safeFixed(getY(Number(p?.light) || 0), 1, '0')}`).join(' ')

    const activeIdx = hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < timeline.length ? hoveredIdx : null
    const hovered = activeIdx !== null ? timeline[activeIdx] : null
    const hoveredX = activeIdx !== null ? getX(activeIdx) : 0
    const hoveredUsage = hovered?.date ? dailyUsageMap[hovered.date] : null
    const tickStep = timeline.length <= 7 ? 1 : Math.ceil((timeline.length - 1) / 5)
    const yTicks = [0, maxV / 2, maxV]
    const flipLeft = hoveredX / w > 0.55

    const colorTotal = 'var(--dsw-alias-state-business-primary, var(--scu-accent))'
    const colorAir = 'var(--dsw-alias-state-success-primary, var(--scu-green))'
    const colorLight = 'var(--dsw-alias-state-warn-primary, var(--scu-amber))'
    const pointStroke = 'var(--dsw-alias-bg-layer-1, var(--scu-surface))'

    return (
      <div style={{ position: 'relative' }} onMouseLeave={() => setHoveredIdx(null)}>
        <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 'auto', display: 'block', overflow: 'visible' }}>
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

          <path d={totalPath} fill="none" stroke={colorTotal} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <path d={airPath} fill="none" stroke={colorAir} strokeWidth="1.6" strokeDasharray="4 3" strokeLinecap="round" />
          <path d={lightPath} fill="none" stroke={colorLight} strokeWidth="1.6" strokeDasharray="2 2" strokeLinecap="round" />

          {hovered && (
            <line
              x1={hoveredX}
              y1={padT}
              x2={hoveredX}
              y2={h - padB}
              stroke="var(--dsw-alias-border-l3, var(--scu-border-strong))"
              strokeWidth="1"
              strokeDasharray="3 3"
            />
          )}

          {timeline.map((p, i) => {
            const cx = getX(i)
            const isActive = i === activeIdx
            const showLabel = i === 0 || i === timeline.length - 1 || i % tickStep === 0 || isActive
            return (
              <g key={i}>
                <circle
                  cx={cx}
                  cy={getY(p.total)}
                  r={isActive ? 4.8 : 2.8}
                  fill={colorTotal}
                  stroke={isActive ? pointStroke : 'none'}
                  strokeWidth={isActive ? 1.8 : 0}
                />
                {isActive && (
                  <>
                    <circle
                      cx={cx}
                      cy={getY(p.air)}
                      r="4"
                      fill={colorAir}
                      stroke={pointStroke}
                      strokeWidth="1.6"
                    />
                    <circle
                      cx={cx}
                      cy={getY(p.light)}
                      r="4"
                      fill={colorLight}
                      stroke={pointStroke}
                      strokeWidth="1.6"
                    />
                  </>
                )}
                {showLabel && (
                  <text
                    x={cx}
                    y={h - 8}
                    textAnchor="middle"
                    fontSize="11"
                    fill={isActive ? colorTotal : 'var(--dsw-alias-label-secondary, var(--scu-text-sub))'}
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
            className="scu-tooltip scu-num"
            style={{
              position: 'absolute',
              top: 6,
              ...(flipLeft
                ? { right: `${((w - hoveredX) / w) * 100}%`, marginRight: 10 }
                : { left: `${(hoveredX / w) * 100}%`, marginLeft: 10 }),
              pointerEvents: 'none',
              zIndex: 10,
              minWidth: 192,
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
              <span>{hovered.date || hovered.shortDate}</span>
              {hovered.time && (
                <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                  {String(hovered.time).slice(0, 5)}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 2 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', cornerShape: 'round', background: colorTotal }} />
                总余电
              </span>
              <span style={{ fontWeight: 600 }}>
                {Number(hovered.total ?? 0).toFixed(2)} 度 · ¥{Number(hovered.cost ?? 0).toFixed(2)}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 2 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', cornerShape: 'round', background: colorAir }} />
                空调
              </span>
              <span>
                {Number(hovered.air ?? 0).toFixed(2)} 度 · ¥{Number(hovered.airCost ?? 0).toFixed(2)}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                <span style={{ width: 6, height: 6, borderRadius: '50%', cornerShape: 'round', background: colorLight }} />
                照明
              </span>
              <span>
                {Number(hovered.light ?? 0).toFixed(2)} 度 · ¥{Number(hovered.lightCost ?? 0).toFixed(2)}
              </span>
            </div>
            {hoveredUsage && (
              <div style={{ marginTop: 5, paddingTop: 5, borderTop: '1px solid var(--dsw-alias-border-l2, var(--scu-border))' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                  <span style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                    {hoveredUsage.elapsedHours ? `折合日均 (${hoveredUsage.elapsedHours}h)` : '折合日均'}
                  </span>
                  <span style={{ fontWeight: 600, color: colorTotal }}>
                    {hoveredUsage.isRecharged && Number(hoveredUsage.periodUsedDegrees ?? 0) === 0
                      ? '期间含充值'
                      : `${Number(hoveredUsage.usedDegrees ?? 0).toFixed(2)} 度/天 · ¥${Number(hoveredUsage.cost ?? 0).toFixed(2)}`}
                  </span>
                </div>
                {Number(hoveredUsage.periodUsedDegrees ?? 0) > 0 && (
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 12,
                      fontSize: 11,
                      marginTop: 2,
                      color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                    }}
                  >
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

  const trendSummary = trendData?.summary
  const hasUsageSummary = Boolean(trendSummary && Number(trendSummary.avgDailyUsage) > 0)

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>宿舍电费监控</span>
          <span className="scu-badge">
            <MapPinIcon size={11} /> {eleData?.roomDisplay || '未绑定宿舍'}
          </span>
          {lastUpdated && <span className="scu-badge scu-num">抄表 {lastUpdated}</span>}
        </div>
        <div className="scu-toolbar-group" style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="scu-btn" onClick={openSwitchModal}>更换宿舍</button>
          <button type="button" className="scu-btn" onClick={onRefresh} disabled={refreshing || loading}>
            <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新电量
          </button>
        </div>
      </div>

      <ErrorBanner message={errorMsg} onRetry={onRefresh} />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14, marginBottom: 16 }}>
        {renderFeeCard('宿舍照明电费', <ZapIcon size={15} />, 'warn', eleData?.light, 1)}
        {renderFeeCard('空调动力电费', <SnowflakeIcon size={15} />, 'business', eleData?.air, 2)}
      </div>

      <div className="scu-card">
        {/* 图表头部：左侧标题 + 轻巧圆点图例，右侧时间分段 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: hasUsageSummary ? 12 : 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
            <span className="scu-section-title" style={{ margin: 0 }}>历史耗电趋势</span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 12, fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    cornerShape: 'round',
                    background: 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
                  }}
                />
                总电量
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    cornerShape: 'round',
                    background: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                  }}
                />
                空调
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '50%',
                    cornerShape: 'round',
                    background: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))',
                  }}
                />
                照明
              </span>
            </div>
          </div>

          <div className="scu-seg">
            {[7, 14, 30].map((d) => (
              <button key={d} type="button" className={`scu-seg-btn ${trendDays === d ? 'is-active' : ''}`} onClick={() => setTrendDays(d)}>
                近 {d} 天
              </button>
            ))}
          </div>
        </div>

        {/* 独立的日均耗电与预计可用摘要条，不与图例拥挤 */}
        {hasUsageSummary && (
          <div
            className="scu-card--flat scu-num"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '8px 18px',
              padding: '9px 14px',
              borderRadius: 'var(--scu-radius-md)',
              marginBottom: 14,
              fontSize: 12,
              color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 18px' }}>
              <span>
                日均消耗{' '}
                <strong style={{ color: 'var(--dsw-alias-label-primary, var(--scu-text))', fontWeight: 600 }}>
                  {trendSummary.avgDailyUsage} 度/天
                </strong>
                {trendSummary.avgDailyCost !== undefined && ` (约 ¥${trendSummary.avgDailyCost})`}
              </span>
              {trendSummary.estimatedDaysLeft !== null && trendSummary.estimatedDaysLeft !== undefined && (
                <span>
                  预计可用{' '}
                  <strong
                    style={{
                      color:
                        Number(trendSummary.estimatedDaysLeft) <= 5
                          ? 'var(--dsw-alias-state-error-primary, var(--scu-red))'
                          : 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                      fontWeight: 600,
                    }}
                  >
                    {trendSummary.estimatedDaysLeft} 天
                  </strong>
                </span>
              )}
            </div>
            {trendSummary.periodSpanDays > 0 && (
              <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))' }}>
                基于近 {trendSummary.periodSpanDays} 天实测跨度
              </span>
            )}
          </div>
        )}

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
          <input
            className="scu-input"
            placeholder="输入寝室房间号（如 101）"
            value={inputRoom}
            onChange={(e) => setInputRoom(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !switchLoading) handleVerifyRoom()
            }}
          />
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
                  className={`scu-chip ${!customAmt && rechargeAmt === amt ? 'is-active' : ''}`}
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
            <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', marginBottom: 14 }}>{pollStatusText}</div>
            {(orderInfo?.orderNo || orderInfo?.gatewayUrl) && (
              <button
                type="button"
                className="scu-btn scu-btn--accent"
                disabled={reopeningPay}
                onClick={handleReopenPayment}
              >
                {reopeningPay ? '正在重新拉起收银台...' : '重新打开支付页面'}
              </button>
            )}
          </div>
        )}
        {rechargeStep === 'success' && (
          <div style={{ textAlign: 'center', padding: '16px 0' }}>
            <div style={{ fontSize: 16, fontWeight: 650, color: 'var(--dsw-alias-state-success-primary, var(--scu-green))', marginBottom: 12 }}>
              购电成功并已到账！
            </div>
            <button type="button" className="scu-btn scu-btn--primary" onClick={() => setShowRechargeModal(false)}>
              完成
            </button>
          </div>
        )}
      </Modal>
    </div>
  )
}
