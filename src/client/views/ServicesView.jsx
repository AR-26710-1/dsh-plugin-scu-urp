import React, { useState, useCallback } from 'react'
import { apiFetch, SCU_CACHE } from '../api.js'
import { ZapIcon, CreditCardIcon, WifiIcon, TruckIcon, ShieldIcon, BookOpenIcon, GridIcon, RefreshIcon, ExternalLinkIcon } from '../icons.jsx'
import { ElectricityPanel } from './services/ElectricityPanel.jsx'
import { CardPanel } from './services/CardPanel.jsx'
import { NetworkPanel, BusPanel, LostFoundPanel, LibraryPanel, AppSquarePanel } from './services/MoreServicePanels.jsx'

const CACHE_TTL_MS = 60 * 60 * 1000

const CATALOG = [
  { id: 'electricity', category: 'life', name: '宿舍电费', desc: '实时查看空调/照明电量、耗电趋势与官方在线购电', icon: ZapIcon, badge: '实时抄表' },
  { id: 'card', category: 'life', name: '校园一卡通', desc: '余额核验、每日支出记账大盘与单笔流水备注', icon: CreditCardIcon, badge: '流水记账' },
  { id: 'network', category: 'network', name: '校园网终端', desc: '查看在线设备 IP/MAC 配额与一键远程踢除下线', icon: WifiIcon, badge: '终端管理' },
  { id: 'bus', category: 'public', name: '校车时刻表', desc: '望江、江安、华西三校区交通车发车班次查询', icon: TruckIcon, badge: '班车指引' },
  { id: 'lostfound', category: 'public', name: '失物招领', desc: '全校校园卡拾获登记自查，快速排查丢卡风险', icon: ShieldIcon, badge: '丢卡排查' },
  { id: 'library', category: 'public', name: '我的图书馆', desc: '读者证状态、在借图书额度、逾期欠费与检索入口', icon: BookOpenIcon, badge: '借阅看板' },
  { id: 'apps', category: 'public', name: '微应用广场', desc: '聚合 60+ 川大官方微应用与免密单点直达入口', icon: GridIcon, badge: '全校聚合' },
  { id: 'sports', category: 'life', name: '体育场馆预约', desc: '直达四川大学体育场馆中心网上预约系统', icon: ExternalLinkIcon, badge: '外部直达', url: 'https://wfw.scu.edu.cn/site/reservation/index' },
]

export function ServicesView({ onRequireLogin }) {
  const [subView, setSubView] = useState('hub')
  const [category, setCategory] = useState('all')

  // 仅读取本地缓存用于首页秒显，按需点击子服务再远程拉取（避免并发 6 个请求造成卡顿）
  const [eleData, setEleData] = useState(() => SCU_CACHE.get('electricity')?.data || null)
  const [eleUpdated, setEleUpdated] = useState(() => SCU_CACHE.get('electricity')?.updatedAt || '')
  const [eleLoading, setEleLoading] = useState(false)
  const [eleErr, setEleErr] = useState('')

  const [cardData, setCardData] = useState(() => SCU_CACHE.get('wfw_card')?.data || null)
  const [cardUpdated, setCardUpdated] = useState(() => SCU_CACHE.get('wfw_card')?.updatedAt || '')
  const [cardLoading, setCardLoading] = useState(false)
  const [cardErr, setCardErr] = useState('')

  const [netData, setNetData] = useState(() => SCU_CACHE.get('wfw_network')?.data || null)
  const [netLoading, setNetLoading] = useState(false)
  const [netErr, setNetErr] = useState('')

  const fetchEle = useCallback(async (force = false) => {
    const c = SCU_CACHE.get('electricity')
    if (!force && SCU_CACHE.isFresh(c, CACHE_TTL_MS)) {
      setEleData(c.data)
      setEleUpdated(c.updatedAt || '')
      return
    }
    setEleLoading(true)
    setEleErr('')
    try {
      const resp = await apiFetch('/api/electricity/status')
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取电费失败')
      setEleData(d)
      SCU_CACHE.set('electricity', d)
      setEleUpdated(SCU_CACHE.get('electricity')?.updatedAt || '')
    } catch (e) {
      setEleErr(e.message)
    } finally {
      setEleLoading(false)
    }
  }, [onRequireLogin])

  const fetchCard = useCallback(async (force = false) => {
    const c = SCU_CACHE.get('wfw_card')
    if (!force && SCU_CACHE.isFresh(c, CACHE_TTL_MS)) {
      setCardData(c.data)
      setCardUpdated(c.updatedAt || '')
      return
    }
    setCardLoading(true)
    setCardErr('')
    try {
      const resp = await apiFetch(`/api/wfw/card/status${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取一卡通失败')
      setCardData(d)
      SCU_CACHE.set('wfw_card', d)
      setCardUpdated(SCU_CACHE.get('wfw_card')?.updatedAt || '')
    } catch (e) {
      setCardErr(e.message)
    } finally {
      setCardLoading(false)
    }
  }, [onRequireLogin])

  const fetchNet = useCallback(async (force = false) => {
    const c = SCU_CACHE.get('wfw_network')
    if (!force && SCU_CACHE.isFresh(c, CACHE_TTL_MS)) {
      setNetData(c.data)
      return
    }
    setNetLoading(true)
    setNetErr('')
    try {
      const resp = await apiFetch(`/api/wfw/network/status${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取校园网失败')
      setNetData(d)
      SCU_CACHE.set('wfw_network', d)
    } catch (e) {
      setNetErr(e.message)
    } finally {
      setNetLoading(false)
    }
  }, [onRequireLogin])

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
      <ElectricityPanel
        onBack={() => setSubView('hub')}
        eleData={eleData}
        loading={eleLoading && !eleData}
        refreshing={eleLoading}
        lastUpdated={eleUpdated}
        errorMsg={eleErr}
        onRefresh={() => fetchEle(true)}
      />
    )
  }
  if (subView === 'card') {
    return (
      <CardPanel
        onBack={() => setSubView('hub')}
        cardData={cardData}
        loading={cardLoading && !cardData}
        refreshing={cardLoading}
        lastUpdated={cardUpdated}
        errorMsg={cardErr}
        onRefresh={() => fetchCard(true)}
      />
    )
  }
  if (subView === 'network') {
    return (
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
          const res = await resp.json()
          if (!resp.ok) throw new Error(res.detail || res.message || '下线失败')
          await fetchNet(true)
        }}
      />
    )
  }
  if (subView === 'bus') return <BusPanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />
  if (subView === 'lostfound') return <LostFoundPanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />
  if (subView === 'library') return <LibraryPanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />
  if (subView === 'apps') return <AppSquarePanel onRequireLogin={onRequireLogin} onBack={() => setSubView('hub')} />

  const filtered = CATALOG.filter((item) => category === 'all' || item.category === category)

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园微服务大厅</span>
          <div className="scu-seg">
            {[
              { k: 'all', l: '全部服务' },
              { k: 'life', l: '校园生活' },
              { k: 'network', l: '网络信息' },
              { k: 'public', l: '综合便民' },
            ].map((c) => (
              <button key={c.k} type="button" className={`scu-seg-btn ${category === c.k ? 'is-active' : ''}`} onClick={() => setCategory(c.k)}>
                {c.l}
              </button>
            ))}
          </div>
        </div>
        <button
          type="button"
          className="scu-btn"
          disabled={eleLoading || cardLoading || netLoading}
          onClick={() => { fetchEle(true); fetchCard(true); fetchNet(true) }}
        >
          <RefreshIcon size={13} className={eleLoading || cardLoading || netLoading ? 'scu-spin' : ''} /> 同步概览数据
        </button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 14 }}>
        {filtered.map((srv) => {
          const IconComp = srv.icon
          return (
            <div key={srv.id} className="scu-card scu-card--interactive" onClick={() => openService(srv)} style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', minHeight: 150 }}>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div style={{ width: 34, height: 34, borderRadius: 8, background: 'var(--scu-surface-sub)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <IconComp size={17} />
                    </div>
                    <strong style={{ fontSize: 15 }}>{srv.name}</strong>
                  </div>
                  <span className="scu-badge">{srv.badge}</span>
                </div>
                <p style={{ fontSize: 12, color: 'var(--scu-text-sub)', margin: '0 0 12px', lineHeight: 1.5 }}>{srv.desc}</p>
              </div>

              {/* 缓存概览胶囊 */}
              <div style={{ paddingTop: 10, borderTop: '1px solid var(--scu-border)', fontSize: 12, color: 'var(--scu-text-sub)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                {srv.id === 'electricity' ? (
                  <span className="scu-num">
                    {eleData ? `空调 ${eleData.air?.balance?.toFixed(1) ?? '--'}° · 照明 ${eleData.light?.balance?.toFixed(1) ?? '--'}°` : '点击实时查看电量与充值'}
                  </span>
                ) : srv.id === 'card' ? (
                  <span className="scu-num">{cardData?.balance !== undefined ? `卡余额 ¥ ${cardData.balance}` : '点击查看余额与消费记账'}</span>
                ) : srv.id === 'network' ? (
                  <span className="scu-num">{netData?.deviceCount !== undefined ? `在线 ${netData.deviceCount} / ${netData.maxDevices || 3} 台` : '点击管理在线终端'}</span>
                ) : (
                  <span>点击进入功能</span>
                )}
                <span style={{ color: 'var(--scu-text)', fontWeight: 500 }}>进入 →</span>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
