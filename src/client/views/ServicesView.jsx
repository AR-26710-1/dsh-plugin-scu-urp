import React, { useState, useCallback } from 'react'
import { apiFetch, isSsoRequiredForWfwError, safeReadJson, SCU_CACHE } from '../api.js'
import { safeFixed } from '../utils.js'
import {
  ZapIcon,
  CreditCardIcon,
  WifiIcon,
  TruckIcon,
  ShieldIcon,
  BookOpenIcon,
  GridIcon,
  RefreshIcon,
  ExternalLinkIcon,
  ChevronRightIcon,
} from '../icons.jsx'
import { ErrorBoundary, useToast } from '../components/UiPrimitives.jsx'
import { ElectricityPanel } from './services/ElectricityPanel.jsx'
import { CardPanel } from './services/CardPanel.jsx'
import { NetworkPanel, BusPanel, LostFoundPanel, LibraryPanel, AppSquarePanel } from './services/MoreServicePanels.jsx'

const CACHE_TTL_MS = 60 * 60 * 1000

// 克制的 DSH 原生语义图标容器色系（基于 --dsw-alias-state-* 低饱和浅底 + 语义图标色）
const TONE_STYLES = {
  warn: {
    color: 'var(--dsw-alias-state-warn-primary, var(--scu-amber))',
    background: 'var(--dsw-alias-state-warn-tertiary, rgba(245, 158, 11, 0.11))',
  },
  success: {
    color: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
    background: 'var(--dsw-alias-state-success-tertiary, rgba(16, 185, 129, 0.11))',
  },
  business: {
    color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))',
    background: 'var(--dsw-alias-state-business-tertiary, rgba(37, 99, 235, 0.11))',
  },
  idle: {
    color: 'var(--dsw-alias-state-idle-primary, var(--scu-text-sub))',
    background: 'var(--dsw-alias-bg-module-platform, var(--scu-surface-sub))',
  },
}

const CATALOG = [
  { id: 'electricity', category: 'life', tone: 'warn', name: '宿舍电费', desc: '实时查看空调与照明电量、耗电趋势与官方在线购电', icon: ZapIcon, badge: '实时抄表' },
  { id: 'card', category: 'life', tone: 'success', name: '校园一卡通', desc: '余额核验、每日支出记账大盘与单笔流水备注', icon: CreditCardIcon, badge: '流水记账' },
  { id: 'network', category: 'network', tone: 'business', name: '校园网终端', desc: '查看在线设备 IP/MAC 配额与安全远程下线', icon: WifiIcon, badge: '终端管理' },
  { id: 'bus', category: 'public', tone: 'business', name: '校车时刻表', desc: '望江、江安、华西三校区交通车班次与下班倒计时', icon: TruckIcon, badge: '班车指引' },
  { id: 'lostfound', category: 'public', tone: 'warn', name: '失物招领', desc: '全校校园卡拾获登记自查，快速排查丢卡风险', icon: ShieldIcon, badge: '丢卡排查' },
  { id: 'library', category: 'public', tone: 'success', name: '我的图书馆', desc: '读者证状态、在借图书额度、逾期欠费与馆藏检索', icon: BookOpenIcon, badge: '借阅看板' },
  { id: 'apps', category: 'public', tone: 'idle', name: '微应用广场', desc: '聚合 60+ 川大官方微应用与免密单点直达入口', icon: GridIcon, badge: '全校聚合' },
  { id: 'sports', category: 'life', tone: 'business', name: '体育场馆预约', desc: '直达四川大学体育场馆中心网上预约系统', icon: ExternalLinkIcon, badge: '外部直达', url: 'https://wfw.scu.edu.cn/site/reservation/index' },
]

export function ServicesView({ onRequireLogin }) {
  const { toast } = useToast()
  const [subView, setSubView] = useState('hub')
  const [category, setCategory] = useState('all')

  // 仅读取一次本地缓存用于首页秒显（L1 内存命中零 JSON.parse）
  const initEle = SCU_CACHE.get('electricity')
  const initCard = SCU_CACHE.get('wfw_card')
  const initNet = SCU_CACHE.get('wfw_network')

  const [eleData, setEleData] = useState(() => initEle?.data || null)
  const [eleUpdated, setEleUpdated] = useState(() => initEle?.updatedAt || '')
  const [eleLoading, setEleLoading] = useState(false)
  const [eleErr, setEleErr] = useState('')

  const [cardData, setCardData] = useState(() => initCard?.data || null)
  const [cardUpdated, setCardUpdated] = useState(() => initCard?.updatedAt || '')
  const [cardLoading, setCardLoading] = useState(false)
  const [cardErr, setCardErr] = useState('')

  const [netData, setNetData] = useState(() => initNet?.data || null)
  const [netUpdated, setNetUpdated] = useState(() => initNet?.updatedAt || '')
  const [netLoading, setNetLoading] = useState(false)
  const [netErr, setNetErr] = useState('')

  const fetchEle = useCallback(async (force = false) => {
    const c = SCU_CACHE.get('electricity')
    if (!force && SCU_CACHE.isFresh(c, CACHE_TTL_MS)) {
      setEleData(c.data)
      setEleUpdated(c.updatedAt || '')
      return true
    }
    setEleLoading(true)
    setEleErr('')
    try {
      const resp = await apiFetch(`/api/electricity/status${force ? '?refresh=true' : ''}`)
      const d = await safeReadJson(resp, {})
      if (resp.status === 401) {
        if (isSsoRequiredForWfwError(d)) {
          const msg = '宿舍电费需使用统一身份认证登录，请前往设置切换认证方式'
          setEleErr(msg)
          toast.warning(msg)
          return false
        }
        onRequireLogin()
        return false
      }
      if (!resp.ok) throw new Error(d.detail || '获取电费失败')
      setEleData(d)
      const saved = SCU_CACHE.set('electricity', d)
      setEleUpdated(saved?.updatedAt || '')
      return true
    } catch (e) {
      setEleErr(e.message)
      return false
    } finally {
      setEleLoading(false)
    }
  }, [onRequireLogin])

  const fetchCard = useCallback(async (force = false) => {
    const c = SCU_CACHE.get('wfw_card')
    if (!force && SCU_CACHE.isFresh(c, CACHE_TTL_MS)) {
      setCardData(c.data)
      setCardUpdated(c.updatedAt || '')
      return true
    }
    setCardLoading(true)
    setCardErr('')
    try {
      const resp = await apiFetch(`/api/wfw/card/status${force ? '?refresh=true' : ''}`)
      const d = await safeReadJson(resp, {})
      if (resp.status === 401) {
        if (isSsoRequiredForWfwError(d)) {
          const msg = '校园一卡通需使用统一身份认证登录，请前往设置切换认证方式'
          setCardErr(msg)
          toast.warning(msg)
          return false
        }
        onRequireLogin()
        return false
      }
      if (!resp.ok) throw new Error(d.detail || '获取一卡通失败')
      setCardData(d)
      const saved = SCU_CACHE.set('wfw_card', d)
      setCardUpdated(saved?.updatedAt || '')
      return true
    } catch (e) {
      setCardErr(e.message)
      return false
    } finally {
      setCardLoading(false)
    }
  }, [onRequireLogin])

  const fetchNet = useCallback(async (force = false) => {
    const c = SCU_CACHE.get('wfw_network')
    if (!force && SCU_CACHE.isFresh(c, CACHE_TTL_MS)) {
      setNetData(c.data)
      setNetUpdated(c.updatedAt || '')
      return true
    }
    setNetLoading(true)
    setNetErr('')
    try {
      const resp = await apiFetch(`/api/wfw/network/status${force ? '?refresh=true' : ''}`)
      const d = await safeReadJson(resp, {})
      if (resp.status === 401) {
        if (isSsoRequiredForWfwError(d)) {
          const msg = '校园网终端管理需使用统一身份认证登录，请前往设置切换认证方式'
          setNetErr(msg)
          toast.warning(msg)
          return false
        }
        onRequireLogin()
        return false
      }
      if (!resp.ok) throw new Error(d.detail || '获取校园网失败')
      setNetData(d)
      const saved = SCU_CACHE.set('wfw_network', d)
      setNetUpdated(saved?.updatedAt || '')
      return true
    } catch (e) {
      setNetErr(e.message)
      return false
    } finally {
      setNetLoading(false)
    }
  }, [onRequireLogin])

  const handleSyncAll = async () => {
    const results = await Promise.all([fetchEle(true), fetchCard(true), fetchNet(true)])
    const okCount = results.filter(Boolean).length
    if (okCount === 3) {
      toast.success('电费、一卡通与校园网概览已同步')
    } else if (okCount > 0) {
      toast.info(`已同步 ${okCount}/3 项概览数据`)
    } else {
      toast.error('同步概览数据失败，请检查登录状态')
    }
  }

  const openService = (srv) => {
    if (srv.url) {
      window.open(srv.url, '_blank', 'noopener,noreferrer')
      return
    }
    if (srv.id === 'electricity') fetchEle(false)
    if (srv.id === 'card') fetchCard(false)
    if (srv.id === 'network') fetchNet(false)
    setSubView(srv.id)
  }

  if (subView === 'electricity') {
    return (
      <ErrorBoundary resetKey="electricity" title="宿舍电费面板渲染异常" retryLabel="返回微服务大厅" onReset={() => setSubView('hub')}>
        <ElectricityPanel
          onBack={() => setSubView('hub')}
          eleData={eleData}
          loading={eleLoading && !eleData}
          refreshing={eleLoading}
          lastUpdated={eleUpdated}
          errorMsg={eleErr}
          onRefresh={() => fetchEle(true)}
        />
      </ErrorBoundary>
    )
  }
  if (subView === 'card') {
    return (
      <ErrorBoundary resetKey="card" title="一卡通面板渲染异常" retryLabel="返回微服务大厅" onReset={() => setSubView('hub')}>
        <CardPanel
          onBack={() => setSubView('hub')}
          cardData={cardData}
          loading={cardLoading && !cardData}
          refreshing={cardLoading}
          lastUpdated={cardUpdated}
          errorMsg={cardErr}
          onRefresh={() => fetchCard(true)}
        />
      </ErrorBoundary>
    )
  }
  if (subView === 'network') {
    return (
      <ErrorBoundary resetKey="network" title="校园网终端面板渲染异常" retryLabel="返回微服务大厅" onReset={() => setSubView('hub')}>
        <NetworkPanel
          onBack={() => setSubView('hub')}
          netData={netData}
          loading={netLoading && !netData}
          refreshing={netLoading}
          errorMsg={netErr}
          onRefresh={() => fetchNet(true)}
          onOfflineDevice={async (deviceId, ip) => {
            const resp = await apiFetch('/api/wfw/network/offline', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ deviceId, ip }),
            })
            const res = await safeReadJson(resp, {})
            if (!resp.ok) throw new Error(res.detail || res.message || '下线失败')
            await fetchNet(true)
          }}
          onRenameDevice={async (deviceId, mac, name) => {
            const resp = await apiFetch('/api/wfw/network/device-name', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ deviceId, mac, name }),
            })
            const res = await safeReadJson(resp, {})
            if (!resp.ok) throw new Error(res.detail || res.message || '保存终端名称失败')
            const targetId = String(res.deviceId || deviceId || mac || '').replace(/[:\-\s]/g, '').toUpperCase()
            const nextName = res.name || ''
            setNetData((prev) => {
              if (!prev || !Array.isArray(prev.devices)) return prev
              const updatedDevices = prev.devices.map((dev) => {
                const devNorm = String(dev.deviceId || dev.mac || '').replace(/[:\-\s]/g, '').toUpperCase()
                if (devNorm !== targetId) return dev
                const rawName = dev.rawDeviceName || '校园网在线终端'
                const effectiveName = nextName || rawName
                return {
                  ...dev,
                  rawDeviceName: rawName,
                  customName: nextName,
                  hasCustomName: Boolean(nextName),
                  deviceName: effectiveName,
                  deviceType: effectiveName,
                }
              })
              const nextAliases = { ...(prev.deviceAliases || {}) }
              if (nextName) nextAliases[targetId] = nextName
              else delete nextAliases[targetId]
              const nextNet = { ...prev, devices: updatedDevices, deviceAliases: nextAliases }
              SCU_CACHE.set('wfw_network', nextNet)
              return nextNet
            })
            return res
          }}
        />
      </ErrorBoundary>
    )
  }
  if (subView === 'bus') {
    return (
      <ErrorBoundary resetKey="bus" title="校车时刻表面板渲染异常" retryLabel="返回微服务大厅" onReset={() => setSubView('hub')}>
        <BusPanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />
      </ErrorBoundary>
    )
  }
  if (subView === 'lostfound') {
    return (
      <ErrorBoundary resetKey="lostfound" title="失物招领面板渲染异常" retryLabel="返回微服务大厅" onReset={() => setSubView('hub')}>
        <LostFoundPanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />
      </ErrorBoundary>
    )
  }
  if (subView === 'library') {
    return (
      <ErrorBoundary resetKey="library" title="图书馆面板渲染异常" retryLabel="返回微服务大厅" onReset={() => setSubView('hub')}>
        <LibraryPanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />
      </ErrorBoundary>
    )
  }
  if (subView === 'apps') {
    return (
      <ErrorBoundary resetKey="apps" title="微应用广场面板渲染异常" retryLabel="返回微服务大厅" onReset={() => setSubView('hub')}>
        <AppSquarePanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />
      </ErrorBoundary>
    )
  }

  const filtered = CATALOG.filter((item) => category === 'all' || item.category === category)
  const isSyncing = eleLoading || cardLoading || netLoading

  const renderFooterStatus = (srv) => {
    if (srv.id === 'electricity') {
      if (!eleData) return { summary: '点击查看宿舍余额与购电', time: '' }
      const airBal = eleData.air?.balance
      const lightBal = eleData.light?.balance
      const airNum = Number(airBal)
      const lightNum = Number(lightBal)
      const low = (Number.isFinite(airNum) && airNum < 10) || (Number.isFinite(lightNum) && lightNum < 10)
      return {
        summary: `空调 ${safeFixed(airBal, 1)}° · 照明 ${safeFixed(lightBal, 1)}°`,
        time: eleUpdated,
        accentColor: low ? 'var(--dsw-alias-state-error-primary, var(--scu-red))' : 'var(--dsw-alias-label-primary, var(--scu-text))',
      }
    }
    if (srv.id === 'card') {
      if (cardData?.balance === undefined) return { summary: '点击查看余额与消费记账', time: '' }
      return {
        summary: `卡余额 ¥ ${cardData.balance}`,
        time: cardUpdated,
        accentColor: 'var(--dsw-alias-state-success-primary, var(--scu-green))',
      }
    }
    if (srv.id === 'network') {
      if (netData?.deviceCount === undefined) return { summary: '点击管理校园网终端', time: '' }
      const maxPart = netData.maxDevices !== undefined && netData.maxDevices !== null ? ` / ${netData.maxDevices}` : ''
      return {
        summary: `在线 ${netData.deviceCount}${maxPart} 台`,
        time: netUpdated,
        accentColor: 'var(--dsw-alias-label-primary, var(--scu-text))',
      }
    }
    if (srv.url) return { summary: '新窗口打开官方预约系统', time: '' }
    return { summary: '点击进入服务', time: '' }
  }

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div className="scu-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园微服务大厅</span>
          <div className="scu-seg">
            {[
              { k: 'all', l: '全部服务' },
              { k: 'life', l: '校园生活' },
              { k: 'network', l: '网络信息' },
              { k: 'public', l: '综合便民' },
            ].map((c) => (
              <button
                key={c.k}
                type="button"
                className={`scu-seg-btn ${category === c.k ? 'is-active' : ''}`}
                onClick={() => setCategory(c.k)}
              >
                {c.l}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          className="scu-btn"
          disabled={isSyncing}
          onClick={handleSyncAll}
        >
          <RefreshIcon size={13} className={isSyncing ? 'scu-spin' : ''} /> 同步概览数据
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 14 }}>
        {filtered.map((srv) => {
          const IconComp = srv.icon
          const tone = TONE_STYLES[srv.tone] || TONE_STYLES.idle
          const footer = renderFooterStatus(srv)

          return (
            <div
              key={srv.id}
              role="button"
              tabIndex={0}
              className="scu-card scu-card--interactive"
              onClick={() => openService(srv)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  openService(srv)
                }
              }}
              style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 154 }}
            >
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <div
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 10,
                        background: tone.background,
                        color: tone.color,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <IconComp size={17} />
                    </div>
                    <strong style={{ fontSize: 14, fontWeight: 650, letterSpacing: '-0.01em' }}>{srv.name}</strong>
                  </div>
                  <span className="scu-badge">{srv.badge}</span>
                </div>
                <p
                  style={{
                    fontSize: 12,
                    color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                    margin: '0 0 14px',
                    lineHeight: 1.55,
                  }}
                >
                  {srv.desc}
                </p>
              </div>

              {/* 底部状态与缓存时间栏 */}
              <div
                style={{
                  paddingTop: 10,
                  borderTop: '1px solid var(--dsw-alias-border-l1, var(--scu-border))',
                  fontSize: 12,
                  color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span
                  className="scu-num"
                  style={{
                    color: footer.accentColor || 'var(--dsw-alias-label-secondary, var(--scu-text-sub))',
                    fontWeight: footer.accentColor ? 500 : 400,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {footer.summary}
                </span>

                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {footer.time && (
                    <span
                      className="scu-num"
                      style={{
                        fontSize: 11,
                        color: 'var(--dsw-alias-label-tertiary, var(--scu-text-sub))',
                      }}
                    >
                      {footer.time}
                    </span>
                  )}
                  {srv.url ? (
                    <ExternalLinkIcon size={13} style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }} />
                  ) : (
                    <ChevronRightIcon size={14} style={{ color: 'var(--dsw-alias-label-secondary, var(--scu-text-sub))' }} />
                  )}
                </span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
