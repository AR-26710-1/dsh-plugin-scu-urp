import React, { useState, useEffect, useCallback } from 'react'
import { apiFetch } from '../../api.js'
import { ArrowLeftIcon, RefreshIcon, WifiIcon, SearchIcon, ExternalLinkIcon } from '../../icons.jsx'
import { ErrorBanner, SkeletonCards, EmptyState } from '../../components/UiPrimitives.jsx'

export function NetworkPanel({ onBack, netData, loading, refreshing, errorMsg, onRefresh, onOfflineDevice }) {
  const [offliningId, setOffliningId] = useState('')
  const [opMsg, setOpMsg] = useState('')

  const handleOffline = async (dev) => {
    setOffliningId(dev.deviceId)
    setOpMsg('')
    try {
      await onOfflineDevice(dev.deviceId, dev.ip)
      setOpMsg(`设备 ${dev.ip || dev.deviceId} 已成功下线`)
    } catch (e) {
      setOpMsg(`下线失败: ${e.message}`)
    } finally {
      setOffliningId('')
    }
  }

  const devices = netData?.devices || []

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" className="scu-btn" onClick={onBack}><ArrowLeftIcon size={13} /> 返回大厅</button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园网在线终端管理</span>
          <span className="scu-badge scu-num">
            {netData?.deviceCount ?? 0} / {netData?.maxDevices || 3} 台在线
          </span>
        </div>
        <button type="button" className="scu-btn" onClick={onRefresh} disabled={refreshing || loading}>
          <RefreshIcon size={13} className={refreshing ? 'scu-spin' : ''} /> 刷新设备
        </button>
      </div>

      <ErrorBanner message={errorMsg} onRetry={onRefresh} />
      {opMsg && <div className="scu-alert scu-alert--info">{opMsg}</div>}

      {loading && !netData ? (
        <SkeletonCards count={3} height={90} />
      ) : devices.length === 0 ? (
        <EmptyState icon={<WifiIcon size={28} />} title="当前无校园网在线终端" />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 12 }}>
          {devices.map((dev, idx) => (
            <div key={dev.deviceId || idx} className="scu-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{dev.deviceName || dev.type || '联网设备'}</div>
                <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginTop: 4 }} className="scu-num">
                  IP: {dev.ip || '--'} · MAC: {dev.mac || dev.deviceId || '--'}
                </div>
              </div>
              <button
                type="button"
                className="scu-btn scu-btn--danger"
                disabled={offliningId === dev.deviceId}
                onClick={() => handleOffline(dev)}
              >
                {offliningId === dev.deviceId ? '下线中...' : '下线'}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function BusPanel({ onRequireLogin, onBack }) {
  const [busData, setBusData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')
  const [activeRouteId, setActiveRouteId] = useState('ja_wj')

  const load = useCallback(async () => {
    setLoading(true)
    setErrorMsg('')
    try {
      const resp = await apiFetch('/api/wfw/bus/schedule')
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取校车时刻表失败')
      setBusData(d)
    } catch (e) {
      setErrorMsg(e.message)
    } finally {
      setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load() }, [load])

  const routes = busData?.routes || []
  const curRoute = routes.find((r) => r.id === activeRouteId) || routes[0]
  const timetable = curRoute?.timetable || []

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="scu-btn" onClick={onBack}><ArrowLeftIcon size={13} /> 返回大厅</button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园交通车时刻表</span>
          {busData?.currentTime && <span className="scu-badge scu-num">当前 {busData.currentTime}</span>}
        </div>
        <button type="button" className="scu-btn" onClick={load} disabled={loading}>
          <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
        </button>
      </div>

      <ErrorBanner message={errorMsg} onRetry={load} />

      {routes.length > 0 && (
        <div className="scu-seg" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
          {routes.map((r) => (
            <button
              key={r.id}
              type="button"
              className={`scu-seg-btn ${curRoute?.id === r.id ? 'is-active' : ''}`}
              onClick={() => setActiveRouteId(r.id)}
            >
              {r.name}
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <SkeletonCards count={4} height={80} />
      ) : (
        <div className="scu-table-wrap">
          <table className="scu-table">
            <thead>
              <tr>
                <th>发车时间</th>
                <th>起点 / 经停</th>
                <th>终点站</th>
                <th>状态 / 备注</th>
              </tr>
            </thead>
            <tbody>
              {timetable.map((row, idx) => (
                <tr key={idx}>
                  <td className="scu-num" style={{ fontWeight: 650 }}>{row.time || row.departTime}</td>
                  <td>{row.origin || curRoute?.origin || '--'}</td>
                  <td>{row.destination || curRoute?.destination || '--'}</td>
                  <td>
                    <span className={`scu-badge ${row.isNext ? 'scu-badge--green' : ''}`}>
                      {row.isNext ? '下一班' : row.note || '常规班次'}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export function LostFoundPanel({ onRequireLogin, onBack }) {
  const [lostData, setLostData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [studentId, setStudentId] = useState('')
  const [errorMsg, setErrorMsg] = useState('')

  const load = useCallback(async (sid = '') => {
    setLoading(true)
    setErrorMsg('')
    try {
      const q = sid ? `?student_id=${encodeURIComponent(sid)}` : ''
      const resp = await apiFetch(`/api/wfw/card/lost_found${q}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取失物招领失败')
      setLostData(d)
    } catch (e) {
      setErrorMsg(e.message)
    } finally {
      setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load('') }, [load])

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" className="scu-btn" onClick={onBack}><ArrowLeftIcon size={13} /> 返回大厅</button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>校园卡失物招领自查</span>
          {lostData && (
            <span className={`scu-badge ${lostData.isSafe ? 'scu-badge--green' : 'scu-badge--red'}`}>
              {lostData.isSafe ? '本人卡片安全' : '发现疑似招领记录'}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            className="scu-input"
            style={{ width: 170, padding: '5px 10px' }}
            placeholder="指定学号排查（可选）"
            value={studentId}
            onChange={(e) => setStudentId(e.target.value)}
          />
          <button type="button" className="scu-btn" onClick={() => load(studentId.trim())}>排查</button>
        </div>
      </div>

      <ErrorBanner message={errorMsg} onRetry={() => load(studentId)} />

      {loading ? (
        <SkeletonCards count={4} height={80} />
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
              {(lostData?.records || []).map((it, i) => (
                <tr key={i}>
                  <td className="scu-num" style={{ fontWeight: 600 }}>{it.maskedCardno}</td>
                  <td>{it.addr}</td>
                  <td className="scu-num" style={{ color: 'var(--scu-text-sub)' }}>{it.date}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

export function LibraryPanel({ onRequireLogin, onBack }) {
  const [libData, setLibData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')

  const load = useCallback(async (force = false) => {
    setLoading(true)
    setErrorMsg('')
    try {
      const resp = await apiFetch(`/api/wfw/library/status${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '获取图书馆信息失败')
      setLibData(d)
    } catch (e) {
      setErrorMsg(e.message)
    } finally {
      setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load(false) }, [load])

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" className="scu-btn" onClick={onBack}><ArrowLeftIcon size={13} /> 返回大厅</button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>我的图书馆</span>
          <span className="scu-badge scu-badge--green">读者证 {libData?.status || '正常'}</span>
        </div>
        <button type="button" className="scu-btn" onClick={() => load(true)} disabled={loading}>
          <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
        </button>
      </div>

      <ErrorBanner message={errorMsg} onRetry={() => load(true)} />

      {loading && !libData ? (
        <SkeletonCards count={4} height={95} />
      ) : (
        <>
          <div className="scu-kpi-grid">
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>读者证号</span></div>
              <div className="scu-kpi-value" style={{ fontSize: 20 }}>{libData?.readerNo || '--'}</div>
              <div className="scu-kpi-sub">{libData?.readerType || '本科生'}</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>当前在借</span></div>
              <div className="scu-kpi-value">{libData?.currentBorrowed ?? 0} 册</div>
              <div className="scu-kpi-sub scu-num">上限 {libData?.maxBorrowable || 30} 册</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>逾期欠费</span></div>
              <div className="scu-kpi-value">¥ {(libData?.arrears ?? 0).toFixed(2)}</div>
              <div className="scu-kpi-sub">滞纳金实时核验</div>
            </div>
            <div className="scu-kpi-card">
              <div className="scu-kpi-label"><span>累计借阅</span></div>
              <div className="scu-kpi-value">{libData?.totalBorrowed ?? 0} 册</div>
              <div className="scu-kpi-sub scu-num">注册于 {libData?.registerDate || '--'}</div>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <a className="scu-btn" href={libData?.searchUrl || 'https://wfw.scu.edu.cn/site/library/collection'} target="_blank" rel="noopener noreferrer">
              馆藏图书检索 <ExternalLinkIcon size={12} />
            </a>
            <a className="scu-btn" href={libData?.historyUrl || 'https://wfw.scu.edu.cn/site/library/history'} target="_blank" rel="noopener noreferrer">
              我的借阅历史 <ExternalLinkIcon size={12} />
            </a>
          </div>
        </>
      )}
    </div>
  )
}

export function AppSquarePanel({ onRequireLogin, onBack }) {
  const [squareData, setSquareData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')
  const [searchKw, setSearchKw] = useState('')
  const [activeCat, setActiveCat] = useState('all')

  const load = useCallback(async (force = false) => {
    setLoading(true)
    setErrorMsg('')
    try {
      const resp = await apiFetch(`/api/wfw/apps/all${force ? '?refresh=true' : ''}`)
      if (resp.status === 401) return onRequireLogin()
      const d = await resp.json()
      if (!resp.ok) throw new Error(d.detail || '加载微应用广场失败')
      setSquareData(d)
    } catch (e) {
      setErrorMsg(e.message)
    } finally {
      setLoading(false)
    }
  }, [onRequireLogin])

  useEffect(() => { load(false) }, [load])

  const allApps = squareData?.allApps || []
  const kw = searchKw.trim().toLowerCase()
  const filtered = allApps.filter((a) => {
    const matchCat = activeCat === 'all' || a.category === activeCat
    const matchKw = !kw || a.name.toLowerCase().includes(kw) || a.category.toLowerCase().includes(kw)
    return matchCat && matchKw
  })

  return (
    <div className="scu-fade-in">
      <div className="scu-toolbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <button type="button" className="scu-btn" onClick={onBack}><ArrowLeftIcon size={13} /> 返回大厅</button>
          <span style={{ fontSize: 15, fontWeight: 650 }}>全校微应用广场</span>
          <span className="scu-badge scu-num">{allApps.length} 个应用</span>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <div style={{ position: 'relative', width: 220 }}>
            <SearchIcon size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--scu-text-sub)' }} />
            <input
              className="scu-input"
              style={{ paddingLeft: 28, paddingTop: 5, paddingBottom: 5 }}
              placeholder="搜索微应用 (如: 校车, 报修)..."
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
            />
          </div>
          <button type="button" className="scu-btn" onClick={() => load(true)} disabled={loading}>
            <RefreshIcon size={13} className={loading ? 'scu-spin' : ''} /> 刷新
          </button>
        </div>
      </div>

      <ErrorBanner message={errorMsg} onRetry={() => load(true)} />

      {squareData?.categories && (
        <div className="scu-seg" style={{ marginBottom: 14, flexWrap: 'wrap' }}>
          <button type="button" className={`scu-seg-btn ${activeCat === 'all' ? 'is-active' : ''}`} onClick={() => setActiveCat('all')}>
            全部 ({allApps.length})
          </button>
          {squareData.categories.map((c) => (
            <button key={c.name} type="button" className={`scu-seg-btn ${activeCat === c.name ? 'is-active' : ''}`} onClick={() => setActiveCat(c.name)}>
              {c.name} ({c.count})
            </button>
          ))}
        </div>
      )}

      {loading ? (
        <SkeletonCards count={6} height={72} />
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10 }}>
          {filtered.map((app, i) => (
            <a
              key={i}
              href={app.url}
              target="_blank"
              rel="noopener noreferrer"
              className="scu-card scu-card--interactive"
              style={{ textDecoration: 'none', color: 'inherit', display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 14px' }}
            >
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{app.name}</div>
                <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginTop: 2 }}>{app.category}</div>
              </div>
              <ExternalLinkIcon size={13} style={{ color: 'var(--scu-text-sub)' }} />
            </a>
          ))}
        </div>
      )}
    </div>
  )
}
