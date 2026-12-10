import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch } from '../api.js'
import { ShieldIcon, KeyIcon, QrCodeIcon, EyeIcon, EyeOffIcon, RefreshIcon } from '../icons.jsx'
import { useToast } from '../components/UiPrimitives.jsx'

export function SettingsView({
  isLoggedIn,
  studentName,
  serviceHealth,
  statusDetail,
  onLoginSuccess,
  onLogoutSuccess,
  onRefreshStatus,
}) {
  const { toast } = useToast()

  const [authTab, setAuthTab] = useState('unified')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [msg, setMsg] = useState({ text: '', isError: false })
  const [showPassword, setShowPassword] = useState(false)
  const [savedCreds, setSavedCreds] = useState(null)
  const [fallbackStatus, setFallbackStatus] = useState(null)
  const [probing, setProbing] = useState(false)

  const [qrCodeData, setQrCodeData] = useState(null)
  const [qrLoading, setQrLoading] = useState(false)
  const [qrStatusText, setQrStatusText] = useState('')
  const [qrState, setQrState] = useState('idle') // idle | waiting | scanned | success | cancelled | expired | error
  const pollTimerRef = useRef(null)

  const effectiveStatus = statusDetail || fallbackStatus

  const refreshLocalStatus = useCallback(async () => {
    try {
      const r = await apiFetch('/api/status')
      if (r.ok) {
        const d = await r.json()
        setFallbackStatus(d)
      }
    } catch {}
  }, [])

  useEffect(() => {
    let cancelled = false
    apiFetch('/api/auth/saved-credentials')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d?.hasSaved || !d.username) return
        setSavedCreds(d)
        setUsername(d.username)
        setAuthTab(d.authType === 'legacy_urp' ? 'legacy' : 'unified')
      })
      .catch(() => {})

    if (!statusDetail) {
      refreshLocalStatus()
    }
    return () => {
      cancelled = true
    }
  }, [statusDetail, isLoggedIn, refreshLocalStatus])

  const stopQrPoll = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }

  const fetchNewQrCode = useCallback(async () => {
    stopQrPoll()
    setQrLoading(true)
    setQrState('waiting')
    setQrStatusText('正在获取川大统一认证微信登录二维码...')
    setMsg({ text: '', isError: false })
    try {
      const resp = await apiFetch('/api/auth/qrcode/new')
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok) {
        if (resp.status === 401) {
          throw new Error('本地服务鉴权未就绪，请点击「刷新二维码」重试或重启插件')
        }
        throw new Error(data.detail || '获取微信二维码失败')
      }
      setQrCodeData(data)
      setQrState('waiting')
      setQrStatusText('请使用手机微信「扫一扫」登录')
      pollTimerRef.current = setInterval(async () => {
        try {
          const r = await apiFetch(`/api/auth/qrcode/status?code=${encodeURIComponent(data.code)}`)
          const res = await r.json()
          if (res.status === 'SUCCESS') {
            stopQrPoll()
            setQrState('success')
            setQrStatusText('微信扫码认证成功')
            setMsg({ text: res.message || '微信扫码成功，教务处与校园微服务已连通', isError: false })
            toast.success('微信扫码认证成功，已连通教务与校园服务')
            refreshLocalStatus()
            onRefreshStatus?.()
            onLoginSuccess(res.studentName || res.username)
          } else if (res.status === 'SCANNED') {
            setQrState('scanned')
            setQrStatusText(res.message || '已扫码，请在手机微信中点击「确认登录」...')
          } else if (res.status === 'CANCELLED') {
            stopQrPoll()
            setQrState('cancelled')
            setQrStatusText(res.message || '您已在微信端取消登录，请点击刷新二维码重试')
            toast.warning('已取消微信授权，请刷新二维码重试')
          } else if (res.status === 'EXPIRED') {
            stopQrPoll()
            setQrState('expired')
            setQrStatusText(res.message || '二维码已失效，请点击刷新')
            toast.warning('微信登录二维码已过期，请刷新重试')
          } else if (res.status === 'ERROR') {
            stopQrPoll()
            setQrState('error')
            const errMsg = res.message || '微信扫码认证失败，请重试或改用学号密码登录'
            setQrStatusText(errMsg)
            setMsg({ text: errMsg, isError: true })
            toast.error(errMsg)
          } else if (res.message) {
            setQrStatusText(res.message)
          }
        } catch {}
      }, 1500)
    } catch (err) {
      setQrState('error')
      setQrStatusText(`获取失败: ${err.message}`)
      toast.error(`获取微信二维码失败：${err.message}`)
    } finally {
      setQrLoading(false)
    }
  }, [onLoginSuccess, onRefreshStatus, refreshLocalStatus, toast])

  useEffect(() => {
    if (authTab === 'qrcode') fetchNewQrCode()
    else stopQrPoll()
    return stopQrPoll
  }, [authTab, fetchNewQrCode])

  const handleQuickLogin = async () => {
    if (!savedCreds?.username) return
    setSubmitting(true)
    setMsg({ text: '', isError: false })
    try {
      const authType = savedCreds.authType || (authTab === 'legacy' ? 'legacy_urp' : 'unified_sso')
      const resp = await apiFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ use_saved: true, username: savedCreds.username, authType }),
      })
      const d = await resp.json()
      if (!resp.ok) {
        const errText = d.detail || '快捷登录失败，请重新输入密码'
        setMsg({ text: errText, isError: true })
        toast.error(errText)
      } else {
        const okText = d.message || '快捷登录成功'
        setMsg({ text: okText, isError: false })
        toast.success(okText)
        refreshLocalStatus()
        onRefreshStatus?.()
        onLoginSuccess(d.studentName || savedCreds.username)
      }
    } catch (err) {
      const errText = `连接本地服务失败 (${err.message})，请检查 127.0.0.1:48080 是否已启动`
      setMsg({ text: errText, isError: true })
      toast.error(errText)
      onRefreshStatus?.()
    } finally {
      setSubmitting(false)
    }
  }

  const handleLogin = async (e) => {
    e.preventDefault()
    const canUseSaved = Boolean(savedCreds?.hasSaved && !password.trim() && (!username || username === savedCreds.username))
    if (!canUseSaved && (!username.trim() || !password.trim())) {
      const errText = '请填写学号与密码'
      setMsg({ text: errText, isError: true })
      toast.warning(errText)
      return
    }
    setSubmitting(true)
    setMsg({ text: '', isError: false })
    try {
      const authType = authTab === 'unified' ? 'unified_sso' : 'legacy_urp'
      const payload = canUseSaved
        ? { use_saved: true, username: savedCreds.username || username, authType: savedCreds.authType || authType }
        : { username: username.trim(), password, authType, remember }
      const resp = await apiFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const d = await resp.json()
      if (!resp.ok) {
        const errText = d.detail || '认证失败，请检查账号密码'
        setMsg({ text: errText, isError: true })
        toast.error(errText)
      } else {
        const okText = d.message || '登录成功'
        setMsg({ text: okText, isError: false })
        toast.success(okText)
        if (remember) {
          setSavedCreds({
            hasSaved: true,
            username: username.trim() || savedCreds?.username || '',
            authType,
            studentName: d.studentName || username,
          })
        } else {
          setSavedCreds(null)
        }
        refreshLocalStatus()
        onRefreshStatus?.()
        onLoginSuccess(d.studentName || username || savedCreds?.username || '')
      }
    } catch (err) {
      const errText = `连接本地服务失败 (${err.message})，请检查 127.0.0.1:48080 是否已启动`
      setMsg({ text: errText, isError: true })
      toast.error(errText)
      onRefreshStatus?.()
    } finally {
      setSubmitting(false)
    }
  }

  const handleLogout = async () => {
    try {
      await apiFetch('/api/logout', { method: 'POST' }).catch(() => {})
    } finally {
      setUsername('')
      setPassword('')
      setSavedCreds(null)
      setFallbackStatus(null)
      setMsg({ text: '已清除本地加密凭据并退出会话', isError: false })
      toast.info('已清除本地凭据并退出所有系统会话')
      onLogoutSuccess()
    }
  }

  const handleProbeStatus = async () => {
    setProbing(true)
    try {
      await Promise.all([refreshLocalStatus(), Promise.resolve(onRefreshStatus?.())])
      toast.success('已完成本地服务与子系统状态探测')
    } catch {
      toast.error('状态探测失败，请检查本地桥接服务')
    } finally {
      setProbing(false)
    }
  }

  // 动态解析教务 URP、宿舍电费与统一微服务的真实连接态
  const authType = effectiveStatus?.authType || savedCreds?.authType || ''
  const isLegacyAuth = authType === 'legacy_urp'
  const urpConnected = Boolean(effectiveStatus ? effectiveStatus.isLoggedIn : isLoggedIn)
  const eleConnected = Boolean(effectiveStatus?.electricity?.isLoggedIn)
  const wfwReady = Boolean(effectiveStatus?.microservices?.isReady)

  const getEleStatusBadge = () => {
    if (eleConnected) return { text: '已连通', cls: 'scu-badge scu-badge--green' }
    if (isLegacyAuth) return { text: '需统一认证', cls: 'scu-badge scu-badge--amber' }
    if (urpConnected) return { text: '待按需激活', cls: 'scu-badge scu-badge--blue' }
    return { text: '未连接', cls: 'scu-badge' }
  }

  const getWfwStatusBadge = () => {
    if (isLegacyAuth && !eleConnected) return { text: '需统一认证', cls: 'scu-badge scu-badge--amber' }
    if (eleConnected) return { text: '已连通', cls: 'scu-badge scu-badge--green' }
    if (urpConnected && wfwReady) return { text: '就绪 (按需激活)', cls: 'scu-badge scu-badge--blue' }
    if (!urpConnected) return { text: '未登录', cls: 'scu-badge' }
    return { text: '待检测', cls: 'scu-badge' }
  }

  const eleBadge = getEleStatusBadge()
  const wfwBadge = getWfwStatusBadge()

  return (
    <div className="scu-fade-in" style={{ maxWidth: 560, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* 当前账号与子系统动态连接态 */}
      {(isLoggedIn || urpConnected || eleConnected) && (
        <div className="scu-card" style={{ padding: '16px 18px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <span className={`scu-dot ${urpConnected ? 'is-online' : ''}`} />
              <div>
                <div style={{ fontSize: 14, fontWeight: 650 }}>
                  {studentName || effectiveStatus?.studentName || effectiveStatus?.username || '川大学生'}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)' }} className="scu-num">
                  {effectiveStatus?.username ? `学号 ${effectiveStatus.username} · ` : ''}
                  {isLegacyAuth ? '教务独立密码通道' : '统一身份认证通道'}
                </div>
              </div>
            </div>
            <button type="button" className="scu-btn scu-btn--danger scu-btn--sm" onClick={handleLogout}>
              退出登录
            </button>
          </div>

          <div
            className="scu-card--flat"
            style={{
              borderRadius: 'var(--scu-radius-md)',
              padding: '10px 12px',
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span style={{ color: 'var(--scu-text-sub)' }}>教务 URP</span>
              <span className={`scu-badge ${urpConnected ? 'scu-badge--green' : ''}`}>
                {urpConnected ? '已就绪' : '未连接'}
              </span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span style={{ color: 'var(--scu-text-sub)' }}>宿舍电费</span>
              <span className={eleBadge.cls}>{eleBadge.text}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <span style={{ color: 'var(--scu-text-sub)' }}>统一微服务</span>
              <span className={wfwBadge.cls}>{wfwBadge.text}</span>
            </div>
          </div>
        </div>
      )}

      {/* 统一身份认证主卡片 */}
      <div className="scu-card" style={{ padding: '20px 22px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 16 }}>
          <ShieldIcon size={17} style={{ color: 'var(--dsw-alias-state-business-primary, var(--scu-accent))' }} />
          <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 650 }}>四川大学统一身份认证</h3>
        </div>

        {savedCreds?.hasSaved && (
          <div className="scu-alert scu-alert--info" style={{ marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <KeyIcon size={14} />
              <span>
                已保存账号 <strong className="scu-num">{savedCreds.username}</strong>（本机加密存储）
              </span>
            </div>
            <button type="button" className="scu-btn scu-btn--sm" disabled={submitting} onClick={handleQuickLogin}>
              {submitting ? '登录中...' : '一键免密登录'}
            </button>
          </div>
        )}

        {msg.text && (
          <div className={`scu-alert ${msg.isError ? 'scu-alert--error' : 'scu-alert--success'}`} style={{ marginBottom: 14 }}>
            <span>{msg.text}</span>
          </div>
        )}

        <div className="scu-seg" style={{ width: '100%', display: 'flex', marginBottom: 18 }}>
          <button
            type="button"
            className={`scu-seg-btn ${authTab === 'unified' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => {
              setAuthTab('unified')
              setMsg({ text: '', isError: false })
            }}
          >
            统一认证 (推荐)
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${authTab === 'qrcode' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => {
              setAuthTab('qrcode')
              setMsg({ text: '', isError: false })
            }}
          >
            微信扫码
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${authTab === 'legacy' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => {
              setAuthTab('legacy')
              setMsg({ text: '', isError: false })
            }}
          >
            教务旧密码
          </button>
        </div>

        {authTab !== 'qrcode' ? (
          <form onSubmit={handleLogin}>
            <div style={{ marginBottom: 14 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 500, color: 'var(--scu-text-sub)', marginBottom: 6 }}>
                学号
              </label>
              <input
                className="scu-input scu-num"
                type="text"
                autoComplete="username"
                placeholder="例如 2024xxxxxxx"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>

            <div style={{ marginBottom: 14 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 500, color: 'var(--scu-text-sub)', marginBottom: 6 }}>
                {authTab === 'unified' ? '统一身份认证密码' : '教务处独立密码'}
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  className="scu-input"
                  style={{ paddingRight: 38 }}
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder={savedCreds?.hasSaved && savedCreds.username === username ? '留空将使用本地已加密保存的凭据' : '请输入密码'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="scu-btn scu-btn--ghost scu-btn--sm"
                  style={{
                    position: 'absolute',
                    right: 5,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    padding: '4px 6px',
                  }}
                  title={showPassword ? '隐藏密码' : '显示密码'}
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                >
                  {showPassword ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
                </button>
              </div>
              {authTab === 'legacy' && (
                <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', marginTop: 6 }}>
                  教务旧密码仅支持课表/成绩/选课，宿舍电费与校园微服务需使用统一身份认证。
                </div>
              )}
            </div>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12,
                marginBottom: 18,
                cursor: 'pointer',
                color: 'var(--scu-text-sub)',
              }}
            >
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span>在本机加密保存账号与密码（支持自动保活与免密重连）</span>
            </label>

            <button type="submit" className="scu-btn scu-btn--primary" style={{ width: '100%' }} disabled={submitting}>
              {submitting ? '正在认证...' : isLoggedIn ? '更新凭据并重连' : '立即登录'}
            </button>
          </form>
        ) : (
          <div style={{ textAlign: 'center', padding: '10px 0 4px' }}>
            {qrLoading ? (
              <div style={{ padding: '44px 0', color: 'var(--scu-text-sub)', fontSize: 13 }}>正在获取微信登录二维码...</div>
            ) : qrCodeData?.qrcode ? (
              <>
                <div
                  style={{
                    position: 'relative',
                    display: 'inline-block',
                    padding: 12,
                    background: '#ffffff',
                    borderRadius: 'var(--scu-radius-md)',
                    border: `1px solid ${qrState === 'scanned' ? 'var(--scu-green, #16a34a)' : 'var(--scu-border)'}`,
                    marginBottom: 12,
                  }}
                >
                  <img
                    src={qrCodeData.qrcode}
                    alt="四川大学统一认证微信登录二维码"
                    style={{
                      width: 176,
                      height: 176,
                      display: 'block',
                      opacity: qrState === 'expired' || qrState === 'cancelled' || qrState === 'error' ? 0.25 : 1,
                      transition: 'opacity 0.2s ease',
                    }}
                  />
                  {(qrState === 'expired' || qrState === 'cancelled') && (
                    <div
                      style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <button type="button" className="scu-btn scu-btn--primary scu-btn--sm" onClick={fetchNewQrCode}>
                        <RefreshIcon size={13} /> 点击刷新
                      </button>
                    </div>
                  )}
                </div>
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 550,
                    marginBottom: 10,
                    color:
                      qrState === 'scanned'
                        ? 'var(--scu-green, #16a34a)'
                        : qrState === 'error'
                        ? 'var(--scu-red, #dc2626)'
                        : 'var(--scu-text)',
                  }}
                >
                  {qrStatusText}
                </div>
                <div style={{ display: 'flex', justifyContent: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                  <button type="button" className="scu-btn scu-btn--sm" onClick={fetchNewQrCode}>
                    <RefreshIcon size={13} /> 刷新二维码
                  </button>
                  {qrState === 'error' && (
                    <button
                      type="button"
                      className="scu-btn scu-btn--primary scu-btn--sm"
                      onClick={() => {
                        setAuthTab('unified')
                        setMsg({ text: '', isError: false })
                      }}
                    >
                      改用学号密码登录
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', lineHeight: 1.55 }}>
                  请使用已绑定四川大学统一身份认证的微信「扫一扫」登录；若微信号尚未绑定，请先切换「统一认证」使用学号密码登录。
                </div>
              </>
            ) : (
              <div style={{ padding: '24px 0' }}>
                <div style={{ fontSize: 13, color: 'var(--scu-text-sub)', marginBottom: 12 }}>
                  {qrStatusText || '暂未加载微信二维码'}
                </div>
                <button type="button" className="scu-btn scu-btn--sm" onClick={fetchNewQrCode}>
                  <QrCodeIcon size={13} /> 重新获取
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 本地服务运行监控栏 */}
      <div
        className="scu-card"
        style={{
          padding: '12px 16px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 10,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--scu-text-sub)' }}>
          <span className={`scu-dot ${serviceHealth ? 'is-online' : ''}`} />
          <span style={{ fontWeight: 600, color: 'var(--scu-text)' }}>本地服务引擎</span>
          <span className="scu-num">
            {serviceHealth
              ? `在线 · PID ${serviceHealth.pid || '--'} · 运行 ${Math.round(serviceHealth.uptimeSeconds || 0)}s`
              : '未连接'}
          </span>
        </div>
        <button type="button" className="scu-btn scu-btn--sm" onClick={handleProbeStatus} disabled={probing}>
          <RefreshIcon size={12} className={probing ? 'scu-spin' : ''} /> 探测连接
        </button>
      </div>
    </div>
  )
}
