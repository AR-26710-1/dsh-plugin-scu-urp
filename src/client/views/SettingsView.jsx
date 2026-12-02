import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch } from '../api.js'
import { ShieldIcon, KeyIcon, QrCodeIcon, UserIcon, EyeIcon, EyeOffIcon, RefreshIcon } from '../icons.jsx'

export function SettingsView({ isLoggedIn, studentName, serviceHealth, onLoginSuccess, onLogoutSuccess, onRefreshStatus }) {
  const [authTab, setAuthTab] = useState('unified')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [msg, setMsg] = useState({ text: '', isError: false })
  const [showPassword, setShowPassword] = useState(false)
  const [savedCreds, setSavedCreds] = useState(null)

  const [qrCodeData, setQrCodeData] = useState(null)
  const [qrLoading, setQrLoading] = useState(false)
  const [qrStatusText, setQrStatusText] = useState('')
  const pollTimerRef = useRef(null)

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
    return () => {
      cancelled = true
    }
  }, [])

  const stopQrPoll = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }

  const fetchNewQrCode = useCallback(async () => {
    stopQrPoll()
    setQrLoading(true)
    setQrStatusText('正在获取统一认证动态二维码...')
    setMsg({ text: '', isError: false })
    try {
      const resp = await apiFetch('/api/auth/qrcode/new')
      const data = await resp.json()
      if (!resp.ok) throw new Error(data.detail || '获取二维码失败')
      setQrCodeData(data)
      setQrStatusText('请使用微川大或智慧川大 APP 扫码确认')
      pollTimerRef.current = setInterval(async () => {
        try {
          const r = await apiFetch(`/api/auth/qrcode/status?code=${encodeURIComponent(data.code)}`)
          const res = await r.json()
          if (res.status === 'SUCCESS') {
            stopQrPoll()
            setQrStatusText('统一认证扫码成功！')
            setMsg({ text: '扫码成功，教务处与校园微服务已连通', isError: false })
            onLoginSuccess(res.studentName || res.username)
          } else if (res.status === 'EXPIRED') {
            stopQrPoll()
            setQrStatusText('二维码已失效，请点击刷新')
          } else if (res.message) {
            setQrStatusText(res.message)
          }
        } catch {}
      }, 2000)
    } catch (err) {
      setQrStatusText(`获取失败: ${err.message}`)
    } finally {
      setQrLoading(false)
    }
  }, [onLoginSuccess])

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
        setMsg({ text: d.detail || '快捷登录失败，请重新输入密码', isError: true })
      } else {
        setMsg({ text: d.message || '快捷登录成功', isError: false })
        onLoginSuccess(d.studentName || savedCreds.username)
      }
    } catch (err) {
      setMsg({ text: `连接本地服务失败 (${err.message})，请检查 127.0.0.1:48080 是否已启动`, isError: true })
      onRefreshStatus?.()
    } finally {
      setSubmitting(false)
    }
  }

  const handleLogin = async (e) => {
    e.preventDefault()
    const canUseSaved = Boolean(savedCreds?.hasSaved && !password.trim() && (!username || username === savedCreds.username))
    if (!canUseSaved && (!username.trim() || !password.trim())) {
      return setMsg({ text: '请填写学号与密码', isError: true })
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
        setMsg({ text: d.detail || '认证失败，请检查账号密码', isError: true })
      } else {
        setMsg({ text: d.message || '登录成功！', isError: false })
        if (remember) {
          setSavedCreds({
            hasSaved: true,
            username: username.trim() || savedCreds?.username || '',
            authType,
            studentName: d.studentName || username,
          })
        }
        onLoginSuccess(d.studentName || username || savedCreds?.username || '')
      }
    } catch (err) {
      setMsg({ text: `连接本地服务失败 (${err.message})，请检查 127.0.0.1:48080 是否已启动`, isError: true })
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
      setMsg({ text: '已清除本地加密凭据并退出会话', isError: false })
      onLogoutSuccess()
    }
  }

  return (
    <div className="scu-fade-in" style={{ maxWidth: 540, margin: '0 auto' }}>
      {isLoggedIn && (
        <div
          className="scu-card"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 12,
            marginBottom: 16,
          }}
        >
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="scu-dot is-online" />
              <span style={{ fontSize: 14, fontWeight: 600 }}>已连接: {studentName || '川大学生'}</span>
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
              <span className="scu-badge scu-badge--green">教务系统 URP 已就绪</span>
              <span className="scu-badge scu-badge--green">统一微服务已连通</span>
            </div>
          </div>
          <button type="button" className="scu-btn scu-btn--danger" onClick={handleLogout}>
            退出登录
          </button>
        </div>
      )}

      <div className="scu-card" style={{ padding: 24 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <ShieldIcon size={18} />
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>四川大学统一身份认证</h3>
        </div>

        {savedCreds?.hasSaved && (
          <div
            className="scu-alert scu-alert--success"
            style={{ marginBottom: 16 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <KeyIcon size={14} />
              <span>
                已保存账号: <strong>{savedCreds.username}</strong> (硬件特征加密)
              </span>
            </div>
            <button
              type="button"
              className="scu-btn"
              disabled={submitting}
              onClick={handleQuickLogin}
            >
              {submitting ? '登录中...' : '一键免密登录'}
            </button>
          </div>
        )}

        {msg.text && (
          <div className={`scu-alert ${msg.isError ? 'scu-alert--error' : 'scu-alert--success'}`}>
            <span>{msg.text}</span>
          </div>
        )}

        <div className="scu-seg" style={{ width: '100%', display: 'flex', marginBottom: 18 }}>
          <button
            type="button"
            className={`scu-seg-btn ${authTab === 'unified' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => { setAuthTab('unified'); setMsg({ text: '', isError: false }) }}
          >
            统一认证 (推荐)
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${authTab === 'qrcode' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => { setAuthTab('qrcode'); setMsg({ text: '', isError: false }) }}
          >
            手机扫码
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${authTab === 'legacy' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => { setAuthTab('legacy'); setMsg({ text: '', isError: false }) }}
          >
            教务旧密码
          </button>
        </div>

        {authTab !== 'qrcode' ? (
          <form onSubmit={handleLogin}>
            <div style={{ marginBottom: 14 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 500, marginBottom: 6 }}>学号</label>
              <input
                className="scu-input"
                type="text"
                placeholder="例如 2024xxxxxxx"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>

            <div style={{ marginBottom: 14 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
                {authTab === 'unified' ? '统一身份认证密码' : '教务处独立密码'}
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  className="scu-input"
                  style={{ paddingRight: 40 }}
                  type={showPassword ? 'text' : 'password'}
                  placeholder={savedCreds?.hasSaved && savedCreds.username === username ? '留空将使用本地已加密保存的凭据' : '请输入密码'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  style={{
                    position: 'absolute',
                    right: 10,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--scu-text-sub)',
                    cursor: 'pointer',
                    padding: 4,
                  }}
                  title={showPassword ? '隐藏密码' : '显示密码'}
                >
                  {showPassword ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
                </button>
              </div>
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 18, cursor: 'pointer', color: 'var(--scu-text-sub)' }}>
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              在本机加密保存账号与密码（支持自动保活与免密重连）
            </label>

            <div style={{ display: 'flex', gap: 10 }}>
              <button type="submit" className="scu-btn scu-btn--primary" style={{ flex: 1 }} disabled={submitting}>
                {submitting ? '正在认证...' : isLoggedIn ? '更新凭据并重连' : '立即登录'}
              </button>
            </div>
          </form>
        ) : (
          <div style={{ textAlign: 'center', padding: '12px 0' }}>
            {qrLoading ? (
              <div style={{ padding: '44px 0', color: 'var(--scu-text-sub)', fontSize: 13 }}>正在获取动态二维码...</div>
            ) : qrCodeData?.qrcode ? (
              <>
                <div
                  style={{
                    display: 'inline-block',
                    padding: 12,
                    background: '#ffffff',
                    borderRadius: 10,
                    border: '1px solid var(--scu-border)',
                    marginBottom: 14,
                  }}
                >
                  <img src={qrCodeData.qrcode} alt="统一认证动态二维码" style={{ width: 164, height: 164, display: 'block' }} />
                </div>
                <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 12 }}>{qrStatusText}</div>
                <button type="button" className="scu-btn" onClick={fetchNewQrCode}>
                  <RefreshIcon size={13} /> 刷新二维码
                </button>
              </>
            ) : (
              <div style={{ padding: '24px 0' }}>
                <div style={{ fontSize: 13, color: 'var(--scu-text-sub)', marginBottom: 12 }}>{qrStatusText || '暂未加载二维码'}</div>
                <button type="button" className="scu-btn" onClick={fetchNewQrCode}>
                  <QrCodeIcon size={13} /> 重新获取
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 本地服务运行监控卡片 */}
      <div className="scu-card" style={{ marginTop: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>
          <span style={{ fontWeight: 600, color: 'var(--scu-text)' }}>本地服务引擎</span>
          <span className="scu-num" style={{ marginLeft: 8 }}>
            {serviceHealth ? `在线 · PID ${serviceHealth.pid || '--'} · 运行 ${Math.round(serviceHealth.uptimeSeconds || 0)}s` : '未连接'}
          </span>
        </div>
        <button type="button" className="scu-btn" onClick={onRefreshStatus}>
          <RefreshIcon size={12} /> 探测连接
        </button>
      </div>
    </div>
  )
}
