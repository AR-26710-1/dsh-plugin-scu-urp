import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { apiFetch, isSsoRequiredForWfwError, safeReadJson, SCU_CACHE } from '../../api.js'
import {
  ArrowLeftIcon,
  RefreshIcon,
  WifiIcon,
  SearchIcon,
  ExternalLinkIcon,
  MapPinIcon,
  ClockIcon,
  TruckIcon,
  AlertTriangleIcon,
  CheckCircleIcon,
  ShieldIcon,
  BookOpenIcon,
  GridIcon,
  EditIcon,
  XIcon,
} from '../../icons.jsx'
import { ErrorBanner, SkeletonCards, EmptyState, useToast } from '../../components/UiPrimitives.jsx'

// 解析 HH:MM 为当日总分钟数
function parseTimeToMinutes(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null
  const m = timeStr.trim().match(/^(\d{1,2}):(\d{2})/)
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (Number.isNaN(hh) || Number.isNaN(mm)) return null
  return hh * 60 + mm
}

function getCurrentMinutes(currentTimeStr) {
  const parsed = parseTimeToMinutes(currentTimeStr)
  if (parsed !== null) return parsed
  const now = new Date()
  return now.getHours() * 60 + now.getMinutes()
}

function formatCountdownMinutes(mins) {
  if (mins === null || mins === undefined || Number.isNaN(Number(mins))) return ''
  const m = Math.max(0, Math.round(Number(mins)))
  if (m === 0) return '即将发车'
  if (m < 60) return `${m} 分钟后`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem > 0 ? `${h} 小时 ${rem} 分后` : `${h} 小时后`
}

// 同时兼容结构化 route.departures 与原始字符串数组 route.timetable
function normalizeRouteDepartures(route, currentTimeStr) {
  if (!route) return []
  const nowMin = getCurrentMinutes(currentTimeStr)
  const originFallback = route.origin || route.fromCampus || '--'
  const destFallback = route.destination || route.toCampus || '--'

  const rawList = Array.isArray(route.departures) && route.departures.length > 0
    ? route.departures
    : Array.isArray(route.timetable)
      ? route.timetable
      : []

  const normalized = rawList
    .map((entry, idx) => {
      if (typeof entry === 'string') {
        const t = entry.trim()
        const mins = parseTimeToMinutes(t)
        return {
          key: `${t}-${idx}`,
          time: t,
          minutes: mins,
          origin: originFallback,
          destination: destFallback,
          isNext: false,
          isPassed: mins !== null ? mins < nowMin : false,
          note: '',
        }
      }
      if (entry && typeof entry === 'object') {
        const t = String(entry.time || entry.departTime || '').trim()
        const mins = parseTimeToMinutes(t)
        const isPassed = typeof entry.isPassed === 'boolean'
          ? entry.isPassed
          : (mins !== null ? mins < nowMin : false)
        return {
          key: `${t}-${idx}`,
          time: t,
          minutes: mins,
          origin: entry.origin || originFallback,
          destination: entry.destination || destFallback,
          isNext: Boolean(entry.isNext),
          isPassed,
          note: entry.note || '',
        }
      }
      return null
    })
    .filter((item) => item && item.time)

  // 若后端未标记 isNext，自动按当前时间定位本路线下一班
  if (!normalized.some((item) => item.isNext)) {
    const nextIdx = normalized.findIndex((item) => !item.isPassed && item.minutes !== null && item.minutes >= nowMin)
    if (nextIdx >= 0) {
      normalized[nextIdx].isNext = true
    }
  }

  return normalized
}

// ================= 1. 校园网在线终端管理 =================
export function NetworkPanel({ onBack, netData, loading, refreshing, errorMsg, onRefresh, onOfflineDevice, onRenameDevice }) {
  const { toast } = useToast()
  const [offliningKey, setOffliningKey] = useState('')
  const [confirmKey, setConfirmKey] = useState('')
  const [editingKey, setEditingKey] = useState('')
  const [editingValue, setEditingValue] = useState('')
  const [savingNameKey, setSavingNameKey] = useState('')
  const confirmTimerRef = useRef(null)

  const clearConfirm = useCallback(() => {
    if (confirmTimerRef.current) {
      clearTimeout(confirmTimerRef.current)
      confirmTimerRef.current = null
    }
    setConfirmKey('')
  }, [])

  useEffect(() => clearConfirm, [clearConfirm])

  const requestConfirm = (devKey) => {
    clearConfirm()
    setConfirmKey(devKey)
    confirmTimerRef.current = setTimeout(() => {
      setConfirmKey('')
      confirmTimerRef.current = null
    }, 5000)
  }

  const handleConfirmOffline = async (dev, devKey) => {
    clearConfirm()
    setOffliningKey(devKey)
    try {
      await onOfflineDevice(dev.deviceId, dev.ip)
      const label = dev.customName || dev.deviceName || dev.ip || dev.mac || dev.deviceId || '目标终端'
      toast.success(`设备 ${label} 已成功远程下线`)
    } catch (e) {
      toast.error(`下线失败：${e?.message || '请稍后重试'}`)
    } finally {
      setOffliningKey('')
    }
  }

  const startRename = (dev, devKey) => {
    clearConfirm()
    setEditingKey(devKey)
    setEditingValue(dev.customName || '')
  }

  const cancelRename = () => {
    setEditingKey('')
    setEditingValue('')
  }

  const handleSaveRename = async (dev, devKey) => {
    if (!onRenameDevice) return
    const nextName = editingValue.trim()
    setSavingNameKey(devKey)
    try {
      await onRenameDevice(dev.deviceId, dev.mac, nextName)
      toast.success(nextName ? `已将终端 ${dev.mac || dev.deviceId} 命名为「${nextName}」` : `已恢复终端 ${dev.mac || dev.deviceId} 默认名称`)
      setEditingKey('')
      setEditingValue('')
    } catch (e) {
      toast.error(`命名失败：${e?.message || '请稍后重试'}`)
    } finally {
      setSavingNameKey('')
    }
  }

  const devices = Array.isArray(netData?.devices) ? netData.devices : []
  const deviceCount = netData?.deviceCount ?? devices.length
  const hasMaxDevices = netData?.maxDevices !== undefined && netData?.maxDevices !== null && Number(netData.maxDevices) > 0
  const maxDevices = hasMaxDevices ? Number(netData.maxDevices) : null
  const isQuotaFull = maxDevices !== null && deviceCount >= maxDevices
  const canOffline = netData?.canOffline !== false

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园网在线终端管理</span>
          {netData && (
            <span className={`scu-badge scu-num ${isQuotaFull ? 'scu-badge--amber' : 'scu-badge--green'}`}>
              {maxDevices !== null ? `${deviceCount} / ${maxDevices} 台在线` : `${deviceCount} 台在线`}
            </span>
          )}
          {netData?.lastUpdated && (
            <span className="scu-badge scu-num">更新 {String(netData.lastUpdated).slice(11, 16) || netData.lastUpdated}</span>
          )}
        </div>
        <button type="button" className="scu-btn" onClick={onRefresh} disabled={refreshing || loading}>
          <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新设备
        </button>
      </div>

      <ErrorBanner message={errorMsg} onRetry={onRefresh} />

      {loading && !netData ? (
        <SkeletonCards count={2} height={88} />
      ) : devices.length === 0 ? (
        <EmptyState
          icon={<WifiIcon size={28} />}
          title="当前无校园网在线终端"
          subtitle={maxDevices !== null ? `当前账号最多支持 ${maxDevices} 台设备同时在线` : '连接校园网后可在此管理在线设备'}
          action={
            <button type="button" className="scu-btn" onClick={onRefresh}>
              <RefreshIcon size={12} /> 重新检测
            </button>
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
            <div className="scu-section-title" style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
              <WifiIcon size={14} style={{ color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))' }} />
              <span>已连接终端列表</span>
            </div>
            <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              {isQuotaFull ? '在线名额已满，可下线闲置设备 · 支持按 MAC 命名备注' : '支持按 MAC 自定义设备名 · 下线需二次确认'}
            </span>
          </div>

          <div className="scu-list">
            {devices.map((dev, idx) => {
              const devKey = `${dev.deviceId || 'dev'}-${dev.ip || idx}`
              const deviceName = dev.customName || dev.deviceName || dev.deviceType || dev.type || '联网设备'
              const isBusy = offliningKey === devKey
              const isConfirming = confirmKey === devKey
              const isEditing = editingKey === devKey
              const isSavingName = savingNameKey === devKey

              return (
                <div
                  key={devKey}
                  className="scu-list-row"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 14,
                    flexWrap: 'wrap',
                    padding: '14px 18px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 10,
                        background: 'var(--dsw-alias-state-business-tertiary, rgba(37, 99, 235, 0.1))',
                        color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <WifiIcon size={16} />
                    </div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      {isEditing ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <input
                            type="text"
                            className="scu-input"
                            style={{ width: 210, padding: '4px 8px', fontSize: 13 }}
                            maxLength={40}
                            autoFocus
                            placeholder="输入设备备注名，留空恢复默认"
                            value={editingValue}
                            disabled={isSavingName}
                            onChange={(e) => setEditingValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault()
                                handleSaveRename(dev, devKey)
                              } else if (e.key === 'Escape') {
                                e.preventDefault()
                                cancelRename()
                              }
                            }}
                            aria-label="设备自定义名称"
                          />
                          <button
                            type="button"
                            className="scu-btn scu-btn--primary scu-btn--sm"
                            disabled={isSavingName}
                            onClick={() => handleSaveRename(dev, devKey)}
                          >
                            {isSavingName ? '保存中...' : '保存'}
                          </button>
                          <button
                            type="button"
                            className="scu-btn scu-btn--ghost scu-btn--sm"
                            disabled={isSavingName}
                            onClick={cancelRename}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 600, fontSize: 14 }}>{deviceName}</span>
                          {dev.hasCustomName && (
                            <span
                              className="scu-badge scu-badge--blue"
                              style={{ fontSize: 10.5 }}
                              title={`绑定 MAC: ${dev.mac || dev.deviceId}（原名称: ${dev.rawDeviceName || '校园网在线终端'}）`}
                            >
                              已命名
                            </span>
                          )}
                          <span className="scu-badge scu-badge--green" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            <span
                              style={{
                                width: 6,
                                height: 6,
                                borderRadius: '50%',
                                cornerShape: 'round',
                                background: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                              }}
                            />
                            {dev.status || '在线'}
                          </span>
                          {onRenameDevice && (
                            <button
                              type="button"
                              className="scu-btn scu-btn--ghost scu-btn--sm"
                              style={{ padding: '2px 6px' }}
                              title="根据 MAC 地址自定义设备名称"
                              aria-label={`重命名设备 ${dev.mac || dev.deviceId}`}
                              onClick={() => startRename(dev, devKey)}
                            >
                              <EditIcon size={12} /> 命名
                            </button>
                          )}
                        </div>
                      )}
                      <div
                        className="scu-num"
                        style={{
                          fontSize: 12,
                          color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                          marginTop: 4,
                          fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
                        }}
                      >
                        IP {dev.ip || '--'} · MAC {dev.mac || dev.deviceId || '--'}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {isConfirming ? (
                      <>
                        <button
                          type="button"
                          className="scu-btn scu-btn--danger scu-btn--sm"
                          disabled={isBusy}
                          onClick={() => handleConfirmOffline(dev, devKey)}
                        >
                          确认下线？
                        </button>
                        <button
                          type="button"
                          className="scu-btn scu-btn--ghost scu-btn--sm"
                          disabled={isBusy}
                          onClick={clearConfirm}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="scu-btn scu-btn--danger scu-btn--sm"
                        disabled={!canOffline || isBusy}
                        title={!canOffline ? '当前账号暂不支持远程下线' : '点击触发二次确认'}
                        onClick={() => requestConfirm(devKey)}
                      >
                        {isBusy ? '下线中...' : '远程下线'}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

// ================= 2. 校园交通车时刻表 =================
export function BusPanel({ onRequireLogin, onBack }) {
  const cachedBus = useMemo(() => SCU_CACHE.get('wfw_bus'), [])
  const [busData, setBusData] = useState(() => cachedBus?.data || null)
  const [loading, setLoading] = useState(!cachedBus?.data)
  const [errorMsg, setErrorMsg] = useState('')
  const [activeRouteId, setActiveRouteId] = useState('ja_wj')
  const [onlyUpcoming, setOnlyUpcoming] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setErrorMsg('')
    try {
      const resp = await apiFetch('/api/wfw/bus/schedule')
      const d = await safeReadJson(resp, {})
      if (resp.status === 401) {
        if (isSsoRequiredForWfwError(d)) {
          setErrorMsg('校车时刻表需使用统一身份认证登录，请前往设置切换认证方式')
          return
        }
        return onRequireLogin()
      }
      if (!resp.ok) throw new Error(d.detail || d.message || '获取校车时刻表失败')
      setBusData(d)
      SCU_CACHE.set('wfw_bus', d)
    } catch (e) {
      if (!SCU_CACHE.get('wfw_bus')?.data) {
        setErrorMsg(e.message)
      }
    } finally {
      setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load() }, [load])

  const routes = Array.isArray(busData?.routes) ? busData.routes : []
  const curRoute = routes.find((r) => r.id === activeRouteId) || routes[0] || null
  const departures = normalizeRouteDepartures(curRoute, busData?.currentTime)
  const nowMin = getCurrentMinutes(busData?.currentTime)

  const nextDeparture = departures.find((d) => d.isNext) || departures.find((d) => !d.isPassed) || null
  const nextBusTime = curRoute?.nextBus || nextDeparture?.time || null
  const computedCountdown =
    curRoute?.countdownMinutes !== undefined && curRoute?.countdownMinutes !== null
      ? curRoute.countdownMinutes
      : nextDeparture?.minutes !== null && nextDeparture?.minutes !== undefined
        ? Math.max(0, nextDeparture.minutes - nowMin)
        : null

  const upcomingCount = departures.filter((d) => !d.isPassed).length
  const visibleDepartures = onlyUpcoming ? departures.filter((d) => !d.isPassed) : departures

  const fromCampus = curRoute?.fromCampus || curRoute?.origin || '--'
  const toCampus = curRoute?.toCampus || curRoute?.destination || '--'
  const station = curRoute?.station || '以现场站牌指引为准'
  const price = curRoute?.price || '校内刷卡 / 按校车规定'

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园交通车时刻表</span>
          {busData?.dayTypeText && <span className="scu-badge scu-badge--blue">{busData.dayTypeText}</span>}
          {busData?.currentTime && (
            <span className="scu-badge scu-num">
              <ClockIcon size={11} /> 当前 {busData.currentTime}
            </span>
          )}
        </div>
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {busData?.officialNotice?.noticeUrl && (
            <a
              className="scu-btn scu-btn--ghost scu-btn--sm"
              href={busData.officialNotice.noticeUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              官方公告 <ExternalLinkIcon size={12} />
            </a>
          )}
          <button type="button" className="scu-btn" onClick={load} disabled={loading}>
            <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={errorMsg} onRetry={load} />

      {routes.length > 0 && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
          {routes.map((r) => {
            const isActive = curRoute?.id === r.id
            return (
              <button
                key={r.id}
                type="button"
                className={`scu-chip ${isActive ? 'is-active' : ''}`}
                onClick={() => setActiveRouteId(r.id)}
              >
                {r.name}
              </button>
            )
          })}
        </div>
      )}

      {loading && !busData ? (
        <SkeletonCards count={3} height={92} />
      ) : !curRoute ? (
        <EmptyState icon={<TruckIcon size={28} />} title="暂无可用校车路线数据" />
      ) : (
        <>
          {/* 顶部下一班待发车 + 路线信息聚焦条 */}
          <div
            className="scu-card"
            style={{
              marginBottom: 14,
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              gap: 16,
              alignItems: 'center',
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                <span style={{ fontSize: 16, fontWeight: 650 }}>{curRoute.name}</span>
                <span className="scu-badge">{fromCampus} → {toCampus}</span>
                <span className="scu-badge scu-num">全天 {departures.length} 班</span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <MapPinIcon size={13} style={{ color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))', flexShrink: 0 }} />
                  <span>乘车点：<strong style={{ color: 'var(--dsw-alias-label-primary, var(--scu-text))', fontWeight: 500 }}>{station}</strong></span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <TruckIcon size={13} style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', flexShrink: 0 }} />
                  <span>票价标准：<strong style={{ color: 'var(--dsw-alias-label-primary, var(--scu-text))', fontWeight: 500 }}>{price}</strong></span>
                </div>
              </div>
            </div>

            <div
              className="scu-card--flat"
              style={{
                padding: '12px 16px',
                borderRadius: 'var(--scu-radius-md)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                gap: 6,
                background: nextBusTime
                  ? 'var(--dsw-alias-state-success-tertiary, rgba(16, 185, 129, 0.08))'
                  : 'var(--dsw-alias-bg-module-platform, var(--scu-surface-sub))',
                border: nextBusTime
                  ? '1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--scu-green)) 28%, transparent)'
                  : '1px solid var(--dsw-alias-border-l2, var(--scu-border))',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                  下一班待发车
                </span>
                {nextBusTime && computedCountdown !== null && (
                  <span className="scu-badge scu-badge--green scu-num">
                    {formatCountdownMinutes(computedCountdown)}
                  </span>
                )}
              </div>
              {nextBusTime ? (
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <span
                    className="scu-num"
                    style={{
                      fontSize: 26,
                      fontWeight: 700,
                      letterSpacing: '-0.02em',
                      color: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                    }}
                  >
                    {nextBusTime}
                  </span>
                  <span className="scu-num" style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                    今日还剩 {upcomingCount} 班
                  </span>
                </div>
              ) : (
                <div>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>今日班次已全部发完</div>
                  {departures[0]?.time && (
                    <div className="scu-num" style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', marginTop: 2 }}>
                      明日首班 {departures[0].time}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 班次时刻矩阵 */}
          <div className="scu-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span className="scu-section-title" style={{ margin: 0 }}>发车时刻表</span>
                <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }} className="scu-num">
                  剩余 {upcomingCount} / {departures.length} 班
                </span>
              </div>
              <div className="scu-seg">
                <button
                  type="button"
                  className={`scu-seg-btn ${!onlyUpcoming ? 'is-active' : ''}`}
                  onClick={() => setOnlyUpcoming(false)}
                >
                  全部班次
                </button>
                <button
                  type="button"
                  className={`scu-seg-btn ${onlyUpcoming ? 'is-active' : ''}`}
                  onClick={() => setOnlyUpcoming(true)}
                >
                  仅看未发 ({upcomingCount})
                </button>
              </div>
            </div>

            {visibleDepartures.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '24px 12px', fontSize: 13, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                本路线今日后续暂无待发班次，可切换“全部班次”查看全天时刻。
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(118px, 1fr))', gap: 8 }}>
                {visibleDepartures.map((row) => {
                  const isNext = row.isNext
                  const isPassed = row.isPassed && !isNext
                  return (
                    <div
                      key={row.key}
                      className="scu-card--flat"
                      style={{
                        padding: '10px 12px',
                        borderRadius: 'var(--scu-radius-md)',
                        opacity: isPassed ? 0.48 : 1,
                        background: isNext
                          ? 'var(--dsw-alias-state-success-tertiary, rgba(16, 185, 129, 0.1))'
                          : 'var(--dsw-alias-bg-module-platform, var(--scu-surface-sub))',
                        border: isNext
                          ? '1px solid var(--dsw-alias-state-success-primary, var(--scu-green))'
                          : '1px solid var(--dsw-alias-border-l1, transparent)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <span
                          className="scu-num"
                          style={{
                            fontSize: 16,
                            fontWeight: isNext ? 700 : 600,
                            color: isNext
                              ? 'var(--dsw-alias-state-success-primary, var(--scu-green))'
                              : 'var(--dsw-alias-label-primary, var(--scu-text))',
                          }}
                        >
                          {row.time}
                        </span>
                        {isNext && (
                          <span
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: '50%',
                              cornerShape: 'round',
                              background: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                            }}
                          />
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: isNext ? 'var(--dsw-alias-state-success-primary, var(--scu-green))' : 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', fontWeight: isNext ? 600 : 400 }}>
                        {isNext ? '下一班待发' : isPassed ? '已发车' : row.note || '常规班次'}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

// ================= 3. 校园卡失物招领自查 =================
export function LostFoundPanel({ onRequireLogin, onBack }) {
  const [lostData, setLostData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [studentId, setStudentId] = useState('')
  const [errorMsg, setErrorMsg] = useState('')
  const reqSeqRef = useRef(0)

  const load = useCallback(async (sid = '') => {
    const seq = ++reqSeqRef.current
    setLoading(true)
    setErrorMsg('')
    try {
      const q = sid ? `?student_id=${encodeURIComponent(sid)}` : ''
      const resp = await apiFetch(`/api/wfw/card/lost_found${q}`)
      const d = await safeReadJson(resp, {})
      if (seq !== reqSeqRef.current) return
      if (resp.status === 401) {
        if (isSsoRequiredForWfwError(d)) {
          setErrorMsg('失物招领查询需使用统一身份认证登录，请前往设置切换认证方式')
          return
        }
        return onRequireLogin()
      }
      if (!resp.ok) throw new Error(d.detail || d.message || '获取失物招领失败')
      setLostData(d)
    } catch (e) {
      if (seq === reqSeqRef.current) setErrorMsg(e.message)
    } finally {
      if (seq === reqSeqRef.current) setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load('') }, [load])

  const serviceFailed = lostData && lostData.success === false
  const records = Array.isArray(lostData?.records) ? lostData.records : []
  const claimLocations = Array.isArray(lostData?.claimLocations) ? lostData.claimLocations : []
  const isDanger = lostData && lostData.success !== false && lostData.isSafe === false
  const matched = lostData?.matchedRecord

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园卡失物招领自查</span>
          {lostData && !serviceFailed && (
            <span className={`scu-badge ${isDanger ? 'scu-badge--red' : 'scu-badge--green'}`}>
              {isDanger ? '检测到本人卡片' : '本人卡片安全'}
            </span>
          )}
        </div>
        <div className="scu-toolbar-group" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            className="scu-input"
            style={{ width: 185, padding: '6px 10px' }}
            placeholder="指定学号排查（默认本人）"
            value={studentId}
            onChange={(e) => setStudentId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') load(studentId.trim())
            }}
          />
          <button type="button" className="scu-btn" onClick={() => load(studentId.trim())} disabled={loading}>
            <SearchIcon size={12} /> 排查
          </button>
        </div>
      </div>

      <ErrorBanner
        message={errorMsg || (serviceFailed ? lostData.message || '失物招领服务暂时不可用' : '')}
        onRetry={() => load(studentId.trim())}
      />

      {loading && !lostData ? (
        <SkeletonCards count={3} height={86} />
      ) : serviceFailed ? (
        <EmptyState
          icon={<ShieldIcon size={28} />}
          title="暂未能拉取失物招领名单"
          subtitle={lostData.message || '请确认微服务会话正常后重试'}
          action={
            <button type="button" className="scu-btn" onClick={() => load(studentId.trim())}>
              <RefreshIcon size={12} /> 重新排查
            </button>
          }
        />
      ) : (
        <>
          {/* 本人卡片命中警示条：突出认领地点 */}
          {isDanger && (
            <div
              className="scu-card"
              style={{
                marginBottom: 14,
                background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--scu-red)) 8%, var(--dsw-alias-bg-layer-1, var(--scu-surface)))',
                borderColor: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--scu-red)) 35%, transparent)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: claimLocations.length ? 12 : 0 }}>
                <AlertTriangleIcon size={18} style={{ color: 'var(--dsw-alias-state-error-primary, var(--scu-red))', marginTop: 2 }} />
                <div>
                  <div style={{ fontSize: 14, fontWeight: 650, color: 'var(--dsw-alias-state-error-primary, var(--scu-red))' }}>
                    在全校失物招领中检测到您的校园卡！
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-primary, var(--scu-text))', marginTop: 4, lineHeight: 1.5 }}>
                    {matched ? (
                      <>
                        登记卡号 <strong className="scu-num">{matched.maskedCardno || matched.cardno}</strong> · 捡拾地点：<strong>{matched.addr || '未标明'}</strong>
                        {matched.date ? ` · 登记日期 ${matched.date}` : ''}
                      </>
                    ) : (
                      lostData.tip || '请尽快携带有效身份证件前往对应校区一卡通服务点核验认领。'
                    )}
                  </div>
                </div>
              </div>

              {claimLocations.length > 0 && (
                <div
                  className="scu-card--flat"
                  style={{
                    borderRadius: 'var(--scu-radius-md)',
                    padding: '10px 14px',
                    background: 'var(--dsw-alias-bg-layer-1, var(--scu-surface))',
                  }}
                >
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <MapPinIcon size={13} style={{ color: 'var(--dsw-alias-state-error-primary, var(--scu-red))' }} />
                    <span>各校区校园卡认领地点（请携身份证件前往）</span>
                  </div>
                  <div className="scu-list">
                    {claimLocations.map((loc, idx) => (
                      <div
                        key={idx}
                        className="scu-list-row"
                        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '7px 0', fontSize: 12 }}
                      >
                        <span style={{ fontWeight: 600, flexShrink: 0 }}>{loc.campus}</span>
                        <span style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))', textAlign: 'right' }}>{loc.location}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 安全状态条 */}
          {!isDanger && lostData && (
            <div
              className="scu-card--flat"
              style={{
                marginBottom: 14,
                padding: '11px 16px',
                borderRadius: 'var(--scu-radius-md)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 10,
                flexWrap: 'wrap',
                border: '1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--scu-green)) 25%, transparent)',
                background: 'var(--dsw-alias-state-success-tertiary, rgba(16, 185, 129, 0.08))',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <CheckCircleIcon size={15} style={{ color: 'var(--dsw-alias-state-success-primary, var(--scu-green))' }} />
                <span>当前未在全校最新招领名单中匹配到您的学号，校园卡状态安全。</span>
              </div>
              {lostData.totalCount !== undefined && (
                <span className="scu-badge scu-num">已核验 {lostData.totalCount} 条招领登记</span>
              )}
            </div>
          )}

          {records.length === 0 ? (
            <EmptyState
              icon={<ShieldIcon size={28} />}
              title="近期暂无拾获登记记录"
              subtitle="全校一卡通失物招领列表当前为空"
            />
          ) : (
            <div className="scu-table-wrap">
              <table className="scu-table">
                <thead>
                  <tr>
                    <th>拾获登记卡号</th>
                    <th>捡拾地点</th>
                    <th>登记日期</th>
                  </tr>
                </thead>
                <tbody>
                  {records.map((it, i) => {
                    const isSelf = matched && it.cardno && matched.cardno === it.cardno
                    return (
                      <tr key={it.id || i}>
                        <td className="scu-num" style={{ fontWeight: 600 }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                            {it.maskedCardno || it.cardno || '--'}
                            {isSelf && <span className="scu-badge scu-badge--red">本人卡片</span>}
                          </span>
                        </td>
                        <td>{it.addr || '未标明地点'}</td>
                        <td className="scu-num" style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                          {it.date || '--'}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* 安全态下的认领窗口备忘 */}
          {!isDanger && claimLocations.length > 0 && (
            <div className="scu-card--flat" style={{ marginTop: 14, padding: '12px 16px', borderRadius: 'var(--scu-radius-md)' }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                各校区一卡通招领窗口参考
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 18px', fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
                {claimLocations.map((loc, idx) => (
                  <span key={idx}>
                    <strong style={{ color: 'var(--dsw-alias-label-primary, var(--scu-text))', fontWeight: 500 }}>{loc.campus}</strong>：{loc.location}
                  </span>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

// ================= 4. 我的图书馆借阅看板 =================
export function LibraryPanel({ onRequireLogin, onBack }) {
  const [libData, setLibData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')

  const load = useCallback(async (force = false) => {
    setLoading(true)
    setErrorMsg('')
    try {
      const resp = await apiFetch(`/api/wfw/library/status${force ? '?refresh=true' : ''}`)
      const d = await safeReadJson(resp, {})
      if (resp.status === 401) {
        if (isSsoRequiredForWfwError(d)) {
          setErrorMsg('图书馆借阅看板需使用统一身份认证登录，请前往设置切换认证方式')
          return
        }
        return onRequireLogin()
      }
      if (!resp.ok) throw new Error(d.detail || d.message || '获取图书馆信息失败')
      setLibData(d)
    } catch (e) {
      setErrorMsg(e.message)
    } finally {
      setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load(false) }, [load])

  const serviceFailed = libData && libData.success === false
  const hasValidProfile = Boolean(libData && !serviceFailed && (libData.readerNo || libData.status || libData.currentBorrowed !== undefined))
  const currentBorrowed = Number(libData?.currentBorrowed ?? 0)
  const maxBorrowable = Number(libData?.maxBorrowable || 30)
  const arrears = Number(libData?.arrears ?? 0)
  const borrowRatio = maxBorrowable > 0 ? Math.min(100, Math.round((currentBorrowed / maxBorrowable) * 100)) : 0
  const statusNormal = !libData?.status || libData.status === '正常'

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>我的图书馆</span>
          {hasValidProfile && (
            <span className={`scu-badge ${statusNormal ? 'scu-badge--green' : 'scu-badge--amber'}`}>
              读者证 {libData.status || '正常'}
            </span>
          )}
        </div>
        <button type="button" className="scu-btn" onClick={() => load(true)} disabled={loading}>
          <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
        </button>
      </div>

      <ErrorBanner
        message={errorMsg || (serviceFailed ? libData.message || '图书馆服务暂时不可用' : '')}
        onRetry={() => load(true)}
      />

      {loading && !libData ? (
        <SkeletonCards count={4} height={96} />
      ) : serviceFailed || !hasValidProfile ? (
        <EmptyState
          icon={<BookOpenIcon size={28} />}
          title="暂未获取到读者证与借阅信息"
          subtitle={libData?.message || '请确认已通过统一身份认证登录，稍后点击刷新重试'}
          action={
            <button type="button" className="scu-btn" onClick={() => load(true)}>
              <RefreshIcon size={12} /> 重新查询
            </button>
          }
        />
      ) : (
        <>
          <div className="scu-kpi-grid">
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>读者证号</span><BookOpenIcon size={14} /></div>
              <div className="scu-kpi-value scu-num" style={{ fontSize: 20 }}>{libData.readerNo || '--'}</div>
              <div className="scu-kpi-sub">{libData.readerType || '校园读者'}</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>当前在借</span><span className="scu-num">{borrowRatio}%</span></div>
              <div className="scu-kpi-value scu-num">{currentBorrowed} <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>册</span></div>
              <div style={{ marginTop: 8, height: 5, borderRadius: 999, cornerShape: 'round', background: 'var(--dsw-alias-bg-module-platform, var(--scu-surface-sub))', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${borrowRatio}%`,
                    height: '100%',
                    borderRadius: 999,
                    cornerShape: 'round',
                    background: borrowRatio > 80
                      ? 'var(--dsw-alias-state-warn-primary, var(--scu-amber))'
                      : 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
                  }}
                />
              </div>
              <div className="scu-kpi-sub scu-num">借阅上限 {maxBorrowable} 册</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>逾期欠费</span></div>
              <div
                className="scu-kpi-value scu-num"
                style={{
                  color: arrears > 0
                    ? 'var(--dsw-alias-state-error-primary, var(--scu-red))'
                    : 'var(--dsw-alias-state-success-primary, var(--scu-green))',
                }}
              >
                ¥ {arrears.toFixed(2)}
              </div>
              <div className="scu-kpi-sub">{arrears > 0 ? '存在未缴滞纳金，请及时处理' : '信用良好，无逾期欠费'}</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>累计借阅</span></div>
              <div className="scu-kpi-value scu-num">{libData.totalBorrowed ?? 0} <span style={{ fontSize: 13, fontWeight: 400, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>册</span></div>
              <div className="scu-kpi-sub scu-num">注册于 {libData.registerDate || '--'}</div>
            </div>
          </div>

          <div
            className="scu-card--flat"
            style={{
              padding: '12px 16px',
              borderRadius: 'var(--scu-radius-md)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10,
            }}
          >
            <span style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }}>
              前往四川大学图书馆官方服务检索馆藏或核对历史借阅
            </span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <a
                className="scu-btn scu-btn--sm"
                href={libData.searchUrl || 'https://wfw.scu.edu.cn/site/library/collection'}
                target="_blank"
                rel="noopener noreferrer"
              >
                馆藏图书检索 <ExternalLinkIcon size={12} />
              </a>
              <a
                className="scu-btn scu-btn--sm"
                href={libData.historyUrl || 'https://wfw.scu.edu.cn/site/library/history'}
                target="_blank"
                rel="noopener noreferrer"
              >
                我的借阅历史 <ExternalLinkIcon size={12} />
              </a>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// ================= 5. 全校微应用广场 =================
export function AppSquarePanel({ onRequireLogin, onBack }) {
  const cachedApps = useMemo(() => SCU_CACHE.get('wfw_apps'), [])
  const [squareData, setSquareData] = useState(() => cachedApps?.data || null)
  const [loading, setLoading] = useState(!cachedApps?.data)
  const [errorMsg, setErrorMsg] = useState('')
  const [searchKw, setSearchKw] = useState('')
  const [activeCat, setActiveCat] = useState('all')

  const load = useCallback(async (force = false) => {
    setLoading(true)
    setErrorMsg('')
    try {
      const resp = await apiFetch(`/api/wfw/apps/all${force ? '?refresh=true' : ''}`)
      const d = await safeReadJson(resp, {})
      if (resp.status === 401) {
        if (isSsoRequiredForWfwError(d)) {
          setErrorMsg('微应用广场需使用统一身份认证登录，请前往设置切换认证方式')
          return
        }
        return onRequireLogin()
      }
      if (!resp.ok) throw new Error(d.detail || d.message || '加载微应用广场失败')
      setSquareData(d)
      SCU_CACHE.set('wfw_apps', d)
    } catch (e) {
      if (!SCU_CACHE.get('wfw_apps')?.data) {
        setErrorMsg(e.message)
      }
    } finally {
      setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load(false) }, [load])

  const allApps = Array.isArray(squareData?.allApps) ? squareData.allApps : []
  const categories = Array.isArray(squareData?.categories) ? squareData.categories : []
  const kw = searchKw.trim().toLowerCase()

  const filtered = allApps.filter((a) => {
    const matchCat = activeCat === 'all' || a.category === activeCat
    if (!matchCat) return false
    if (!kw) return true
    const name = String(a.name || '').toLowerCase()
    const cat = String(a.category || '').toLowerCase()
    const desc = String(a.description || '').toLowerCase()
    return name.includes(kw) || cat.includes(kw) || desc.includes(kw)
  })

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}>
            <ArrowLeftIcon size={13} /> 返回大厅
          </button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>全校微应用广场</span>
          <span className="scu-badge scu-num">{allApps.length} 个应用</span>
          {squareData?.isFallback && <span className="scu-badge">精选推荐</span>}
        </div>
        <div className="scu-toolbar-group" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', width: 230 }}>
            <SearchIcon
              size={13}
              style={{
                position: 'absolute',
                left: 10,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                pointerEvents: 'none',
              }}
            />
            <input
              className="scu-input"
              style={{ paddingLeft: 30, paddingRight: searchKw ? 28 : 10, paddingTop: 6, paddingBottom: 6 }}
              placeholder="搜索微应用、分类或描述..."
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
            />
            {searchKw && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearchKw('')}
                style={{
                  position: 'absolute',
                  right: 6,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'transparent',
                  border: 'none',
                  padding: 3,
                  cursor: 'pointer',
                  color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <XIcon size={12} />
              </button>
            )}
          </div>
          <button type="button" className="scu-btn" onClick={() => load(true)} disabled={loading}>
            <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={errorMsg} onRetry={() => load(true)} />

      {categories.length > 0 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
          <button
            type="button"
            className={`scu-chip ${activeCat === 'all' ? 'is-active' : ''}`}
            onClick={() => setActiveCat('all')}
          >
            全部 ({allApps.length})
          </button>
          {categories.map((c) => (
            <button
              key={c.name}
              type="button"
              className={`scu-chip ${activeCat === c.name ? 'is-active' : ''}`}
              onClick={() => setActiveCat(c.name)}
            >
              {c.name} ({c.count})
            </button>
          ))}
        </div>
      )}

      {loading && !squareData ? (
        <SkeletonCards count={6} height={82} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<GridIcon size={28} />}
          title={kw ? `未找到与“${searchKw.trim()}”相关的微应用` : '当前分类下暂无微应用'}
          subtitle="可尝试更换搜索关键词或切换回“全部”分类"
          action={
            (kw || activeCat !== 'all') && (
              <button
                type="button"
                className="scu-btn"
                onClick={() => {
                  setSearchKw('')
                  setActiveCat('all')
                }}
              >
                重置筛选条件
              </button>
            )
          }
        />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(248px, 1fr))', gap: 10 }}>
          {filtered.map((app, i) => {
            const href = String(app.link || app.url || '').trim()
            const hasLink = Boolean(href)
            const desc = app.description && app.description !== `四川大学微服务-${app.name}` ? app.description : ''

            const cardInner = (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, marginBottom: desc ? 6 : 0 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.35, color: 'var(--dsw-alias-label-primary, var(--scu-text))' }}>
                      {app.name || '未命名应用'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                    {app.category && <span className="scu-badge">{app.category}</span>}
                    {hasLink ? (
                      <ExternalLinkIcon size={13} style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }} />
                    ) : (
                      <span style={{ fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))' }}>无链接</span>
                    )}
                  </div>
                </div>
                {desc && (
                  <div
                    style={{
                      fontSize: 12,
                      color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                      lineHeight: 1.45,
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                  >
                    {desc}
                  </div>
                )}
              </>
            )

            if (!hasLink) {
              return (
                <div
                  key={app.id || `${app.name}-${i}`}
                  className="scu-card"
                  aria-disabled="true"
                  style={{
                    padding: '12px 14px',
                    opacity: 0.56,
                    cursor: 'not-allowed',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                  }}
                >
                  {cardInner}
                </div>
              )
            }

            return (
              <a
                key={app.id || `${app.name}-${i}`}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="scu-card scu-card--interactive"
                style={{
                  textDecoration: 'none',
                  color: 'inherit',
                  padding: '12px 14px',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                }}
              >
                {cardInner}
              </a>
            )
          })}
        </div>
      )}
    </div>
  )
}
