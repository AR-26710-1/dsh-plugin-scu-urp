import React, { useState, useEffect, useCallback, useRef } from 'react'
import {
  apiFetch,
  canRestartBackend,
  checkDesktopUpdate,
  getDesktopUpdateProgress,
  getMcpConfig,
  getServiceUrl,
  installDesktopUpdate,
  isTauriRuntime,
  openExternalUrl,
  resolveDesktopDownloadUrl,
  restartBackend,
  safeReadJson,
} from '../api.js'
import {
  ShieldIcon,
  KeyIcon,
  QrCodeIcon,
  EyeIcon,
  EyeOffIcon,
  RefreshIcon,
  DownloadIcon,
  ExternalLinkIcon,
  CheckCircleIcon,
  TerminalIcon,
  CopyIcon,
  CheckIcon,
} from '../icons.jsx'
import { useToast } from '../components/UiPrimitives.jsx'

function buildMcpConfigJson(commandPath, serviceUrl, allowWrite, includeArgs = false) {
  const serverCfg = {
    command: commandPath,
    ...(includeArgs ? { args: [] } : {}),
    env: {
      SCU_SERVICE_URL: serviceUrl,
      SCU_MCP_ALLOW_WRITE: allowWrite ? 'true' : 'false',
    },
  }
  return JSON.stringify({ mcpServers: { 'scu-urp': serverCfg } }, null, 2)
}

function buildGenericMcpJson(rawJson, fallbackCommand, serviceUrl, allowWrite) {
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson)
      const entry = parsed?.mcpServers?.['scu-urp']
      if (entry && typeof entry === 'object') {
        const normalized = {
          command: entry.command || fallbackCommand,
          args: Array.isArray(entry.args) ? entry.args : [],
          env: {
            ...(entry.env && typeof entry.env === 'object' ? entry.env : {}),
          },
        }
        if (!normalized.env.SCU_SERVICE_URL) {
          normalized.env.SCU_SERVICE_URL = serviceUrl
        }
        if (!normalized.env.SCU_MCP_ALLOW_WRITE) {
          normalized.env.SCU_MCP_ALLOW_WRITE = allowWrite ? 'true' : 'false'
        }
        return JSON.stringify({ mcpServers: { 'scu-urp': normalized } }, null, 2)
      }
    } catch {}
  }
  return buildMcpConfigJson(fallbackCommand, serviceUrl, allowWrite, true)
}

function extractMcpDataDir(rawJson) {
  if (!rawJson) return ''
  try {
    const parsed = JSON.parse(rawJson)
    const dir = parsed?.mcpServers?.['scu-urp']?.env?.SCU_DATA_DIR
    return typeof dir === 'string' ? dir.trim() : ''
  } catch {
    return ''
  }
}

function buildAiImportPrompt({ binaryPath, serviceUrl, dataDir, allowWrite, mcpJson }) {
  const allowWriteStr = allowWrite ? 'true' : 'false'
  const lines = [
    '请帮我将本机的「川大教务助手 (scu-urp)」MCP Server 导入并配置到你当前使用的 AI 客户端中：',
    '',
    '1. 基本连接参数：',
    '- 服务名称：scu-urp',
    '- 传输方式：stdio',
    `- 可执行文件 (command)：${binaryPath}`,
    '- 启动参数 (args)：[]',
    `- SCU_SERVICE_URL：${serviceUrl}`,
    ...(dataDir ? [`- SCU_DATA_DIR：${dataDir}`] : []),
    `- SCU_MCP_ALLOW_WRITE：${allowWriteStr}（默认只读保护；若后续需要创建宿舍电费订单、下线校园网设备或增改课程待办，再改为 "true"）`,
    '',
    '2. 请自动定位当前客户端对应的 MCP 配置文件（例如 Claude Desktop 的 %APPDATA%\\Claude\\claude_desktop_config.json、Cursor 的 .cursor/mcp.json 或全局 mcp.json、Antigravity / Windsurf / Claude Code 等），以增量合并方式将以下配置写入 mcpServers["scu-urp"]，切勿覆盖或删除我原有的其他 MCP 服务：',
    '',
    '```json',
    mcpJson,
    '```',
    '',
    '3. 写入完成后请告知我实际修改的配置文件路径，并提醒我重载或重启客户端，确认 scu_* 系列（共 21 个）教务与校园微服务工具已成功加载。',
  ]
  return lines.join('\n')
}

async function copyTextCompat(text) {
  if (navigator?.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {}
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export function formatUpdateBytes(bytes) {
  const num = Number(bytes)
  if (!Number.isFinite(num) || num <= 0) return '0 B'
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`
  if (num >= 1024) return `${Math.round(num / 1024)} KB`
  return `${Math.round(num)} B`
}

export function resolveUpdateUiMode({ inTauri, desktopUpdater, autoUpdateFailed }) {
  if (!inTauri) return 'dsh_copy_prompt'
  if (desktopUpdater?.supported && desktopUpdater?.available && !autoUpdateFailed) {
    return 'tauri_auto_updater'
  }
  return 'tauri_direct_download'
}

export function SettingsView({
  isLoggedIn,
  studentName,
  serviceHealth,
  statusDetail,
  updateInfo,
  desktopUpdaterInfo,
  onDesktopUpdaterChange,
  initialUpdateProgress = null,
  checkingUpdate,
  autoCheckUpdate,
  onToggleAutoCheckUpdate,
  onCheckUpdate,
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
  const [restartingBackend, setRestartingBackend] = useState(false)

  const [qrCodeData, setQrCodeData] = useState(null)
  const [qrLoading, setQrLoading] = useState(false)
  const [qrStatusText, setQrStatusText] = useState('')
  const [qrState, setQrState] = useState('idle') // idle | waiting | scanned | success | cancelled | expired | error
  const pollTimerRef = useRef(null)
  const qrSessionSeqRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      qrSessionSeqRef.current += 1
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current)
        pollTimerRef.current = null
      }
    }
  }, [])

  const [mcpTab, setMcpTab] = useState('claude') // claude | cursor | generic | ai_prompt
  const [mcpConfig, setMcpConfig] = useState(null)
  const [mcpLoading, setMcpLoading] = useState(() => isTauriRuntime())
  const [mcpError, setMcpError] = useState('')
  const [mcpCopied, setMcpCopied] = useState(false)
  const [mcpPromptCopied, setMcpPromptCopied] = useState(false)
  const mcpCopyTimerRef = useRef(null)
  const mcpPromptCopyTimerRef = useRef(null)

  const [localDesktopUpdater, setLocalDesktopUpdater] = useState(null)
  const [updateProgress, setUpdateProgress] = useState(() => initialUpdateProgress)
  const [updatingDesktop, setUpdatingDesktop] = useState(false)
  const [autoUpdateFailed, setAutoUpdateFailed] = useState(false)
  const [updateErrorMsg, setUpdateErrorMsg] = useState('')
  const updatePollTimerRef = useRef(null)
  const desktopProbeVerRef = useRef('')

  const inTauri = isTauriRuntime()
  const effectiveDesktopUpdater = desktopUpdaterInfo !== undefined && desktopUpdaterInfo !== null
    ? desktopUpdaterInfo
    : localDesktopUpdater

  useEffect(() => {
    setAutoUpdateFailed(false)
    setUpdateErrorMsg('')
  }, [updateInfo?.latestVersion, desktopUpdaterInfo?.version])

  useEffect(() => {
    if (!inTauri || !updateInfo?.hasUpdate) {
      desktopProbeVerRef.current = ''
      return
    }
    if (desktopUpdaterInfo !== undefined && desktopUpdaterInfo !== null) return
    const targetVer = String(updateInfo.latestVersion || 'unknown')
    if (desktopProbeVerRef.current === targetVer) return
    desktopProbeVerRef.current = targetVer
    let cancelled = false
    checkDesktopUpdate({ timeoutMs: 10000 })
      .then((res) => {
        if (cancelled || !mountedRef.current) return
        setLocalDesktopUpdater(res)
        onDesktopUpdaterChange?.(res)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [inTauri, updateInfo?.hasUpdate, updateInfo?.latestVersion, desktopUpdaterInfo, onDesktopUpdaterChange])

  useEffect(() => {
    return () => {
      if (updatePollTimerRef.current) {
        clearInterval(updatePollTimerRef.current)
        updatePollTimerRef.current = null
      }
    }
  }, [])

  const stopUpdateProgressPoll = useCallback(() => {
    if (updatePollTimerRef.current) {
      clearInterval(updatePollTimerRef.current)
      updatePollTimerRef.current = null
    }
  }, [])

  const handleDesktopAutoUpdate = useCallback(async () => {
    if (updatingDesktop) return
    stopUpdateProgressPoll()
    setUpdatingDesktop(true)
    setAutoUpdateFailed(false)
    setUpdateErrorMsg('')
    setUpdateProgress({
      phase: 'downloading',
      version: effectiveDesktopUpdater?.version || updateInfo?.latestVersion || null,
      downloadedBytes: 0,
      totalBytes: null,
      percent: 0,
      error: null,
    })

    updatePollTimerRef.current = setInterval(async () => {
      const p = await getDesktopUpdateProgress()
      if (!mountedRef.current) return
      if (p && p.phase && p.phase !== 'idle') {
        setUpdateProgress(p)
      }
    }, 120)

    try {
      await installDesktopUpdate()
      stopUpdateProgressPoll()
      if (mountedRef.current) {
        setUpdateProgress((prev) => ({
          ...(prev || {}),
          phase: 'restarting',
          percent: 100,
          error: null,
        }))
        toast.success('更新包校验通过，正在自动安装并重启应用...')
      }
    } catch (err) {
      stopUpdateProgressPoll()
      const errMsg = err?.message || '自动下载或校验更新包失败，请改为直接下载新版安装包'
      if (mountedRef.current) {
        setAutoUpdateFailed(true)
        setUpdateErrorMsg(errMsg)
        setUpdateProgress(null)
        toast.warning(errMsg)
      }
    } finally {
      if (mountedRef.current) {
        setUpdatingDesktop(false)
      }
    }
  }, [
    updatingDesktop,
    stopUpdateProgressPoll,
    effectiveDesktopUpdater?.version,
    updateInfo?.latestVersion,
    toast,
  ])

  const handleDirectDownloadInstaller = useCallback(async () => {
    const targetUrl = resolveDesktopDownloadUrl(updateInfo, effectiveDesktopUpdater)
    try {
      await openExternalUrl(targetUrl)
      toast.info('已在系统浏览器打开新版安装包下载页面')
    } catch (err) {
      toast.warning(err?.message || '打开下载链接失败，请点击「前往 GitHub 查看」手动下载')
    }
  }, [updateInfo, effectiveDesktopUpdater, toast])

  const handleOpenGitHubLink = useCallback(
    async (e, url) => {
      if (!inTauri) return
      e.preventDefault()
      try {
        await openExternalUrl(url)
      } catch {
        toast.warning('打开浏览器失败，请手动访问 GitHub Releases 页面')
      }
    },
    [inTauri, toast]
  )

  const updateUiMode = resolveUpdateUiMode({
    inTauri,
    desktopUpdater: effectiveDesktopUpdater,
    autoUpdateFailed,
  })
  const updatePhase = updateProgress?.phase || 'idle'
  const showUpdateProgressBar =
    inTauri &&
    updateUiMode === 'tauri_auto_updater' &&
    ['downloading', 'verifying', 'installing', 'restarting'].includes(updatePhase)
  const updatePhaseLabel =
    updatePhase === 'verifying'
      ? '正在校验数字签名...'
      : updatePhase === 'installing'
        ? '正在释放后台服务并启动安装器...'
        : updatePhase === 'restarting'
          ? '正在重启应用以完成更新...'
          : '正在下载新版安装包...'
  const updatePercentNum =
    typeof updateProgress?.percent === 'number' && Number.isFinite(updateProgress.percent)
      ? Math.max(0, Math.min(100, updateProgress.percent))
      : null
  const desktopGithubUrl =
    updateInfo?.releaseUrl || updateInfo?.repoUrl || 'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/latest'

  const effectiveStatus = statusDetail || fallbackStatus

  const refreshLocalStatus = useCallback(async () => {
    try {
      const r = await apiFetch('/api/status')
      if (r.ok) {
        const d = await safeReadJson(r, null)
        if (d) setFallbackStatus(d)
      }
    } catch {}
  }, [])

  useEffect(() => {
    let cancelled = false
    apiFetch('/api/auth/saved-credentials')
      .then((r) => (r.ok ? safeReadJson(r, null) : null))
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

  const loadMcpConfig = useCallback(async () => {
    if (!isTauriRuntime()) return
    setMcpLoading(true)
    setMcpError('')
    try {
      const cfg = await getMcpConfig()
      setMcpConfig(cfg || null)
    } catch (err) {
      setMcpError(err?.message || '获取桌面端 MCP 配置失败')
    } finally {
      setMcpLoading(false)
    }
  }, [])

  useEffect(() => {
    if (inTauri) {
      loadMcpConfig()
    }
    return () => {
      if (mcpCopyTimerRef.current) {
        clearTimeout(mcpCopyTimerRef.current)
        mcpCopyTimerRef.current = null
      }
      if (mcpPromptCopyTimerRef.current) {
        clearTimeout(mcpPromptCopyTimerRef.current)
        mcpPromptCopyTimerRef.current = null
      }
    }
  }, [inTauri, loadMcpConfig])

  const stopQrPoll = useCallback(() => {
    qrSessionSeqRef.current += 1
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  const fetchNewQrCode = useCallback(async () => {
    stopQrPoll()
    const mySeq = qrSessionSeqRef.current
    setQrLoading(true)
    setQrState('waiting')
    setQrStatusText('正在获取川大统一认证微信登录二维码...')
    setMsg({ text: '', isError: false })
    try {
      const resp = await apiFetch('/api/auth/qrcode/new')
      const data = await safeReadJson(resp, {})
      if (mySeq !== qrSessionSeqRef.current || !mountedRef.current) return
      if (!resp.ok) {
        if (resp.status === 401) {
          throw new Error('本地服务鉴权未就绪，请点击「刷新二维码」重试或重启插件')
        }
        throw new Error(data.detail || '获取微信二维码失败')
      }
      setQrCodeData(data)
      setQrState('waiting')
      setQrStatusText('请使用手机微信「扫一扫」登录')

      const startedAt = Date.now()
      const maxLifetimeMs = 300000 // 5 分钟硬上限，防无限后台轮询
      let consecutiveErrors = 0

      const pollOnce = async () => {
        if (mySeq !== qrSessionSeqRef.current || !mountedRef.current) return
        if (Date.now() - startedAt > maxLifetimeMs) {
          setQrState('expired')
          setQrStatusText('二维码已超时失效，请点击刷新重试')
          return
        }
        let nextDelay = 1500
        try {
          const r = await apiFetch(`/api/auth/qrcode/status?code=${encodeURIComponent(data.code)}`)
          if (mySeq !== qrSessionSeqRef.current || !mountedRef.current) return
          const res = await safeReadJson(r, {})
          if (mySeq !== qrSessionSeqRef.current || !mountedRef.current) return
          if (!r.ok) {
            consecutiveErrors += 1
            nextDelay = Math.min(12000, 1500 * Math.pow(2, Math.min(consecutiveErrors, 3)))
          } else {
            consecutiveErrors = 0
            if (res.status === 'SUCCESS') {
              stopQrPoll()
              setQrState('success')
              setQrStatusText('微信扫码认证成功')
              setMsg({ text: res.message || '微信扫码成功，教务处与校园微服务已连通', isError: false })
              toast.success('微信扫码认证成功，已连通教务与校园服务')
              refreshLocalStatus()
              onRefreshStatus?.()
              onLoginSuccess(res.studentName || res.username, res.username)
              return
            } else if (res.status === 'SCANNED') {
              setQrState('scanned')
              setQrStatusText(res.message || '已扫码，请在手机微信中点击「确认登录」...')
            } else if (res.status === 'CANCELLED') {
              stopQrPoll()
              setQrState('cancelled')
              setQrStatusText(res.message || '您已在微信端取消登录，请点击刷新二维码重试')
              toast.warning('已取消微信授权，请刷新二维码重试')
              return
            } else if (res.status === 'EXPIRED') {
              stopQrPoll()
              setQrState('expired')
              setQrStatusText(res.message || '二维码已失效，请点击刷新')
              toast.warning('微信登录二维码已过期，请刷新重试')
              return
            } else if (res.status === 'ERROR') {
              stopQrPoll()
              setQrState('error')
              const errMsg = res.message || '微信扫码认证失败，请重试或改用学号密码登录'
              setQrStatusText(errMsg)
              setMsg({ text: errMsg, isError: true })
              toast.error(errMsg)
              return
            } else if (res.message) {
              setQrStatusText(res.message)
            }
          }
        } catch {
          consecutiveErrors += 1
          nextDelay = Math.min(12000, 1500 * Math.pow(2, Math.min(consecutiveErrors, 3)))
        }
        if (mySeq === qrSessionSeqRef.current && mountedRef.current) {
          pollTimerRef.current = setTimeout(pollOnce, nextDelay)
        }
      }

      pollTimerRef.current = setTimeout(pollOnce, 1500)
    } catch (err) {
      if (mySeq !== qrSessionSeqRef.current || !mountedRef.current) return
      setQrState('error')
      setQrStatusText(`获取失败: ${err.message}`)
      toast.error(`获取微信二维码失败：${err.message}`)
    } finally {
      if (mySeq === qrSessionSeqRef.current && mountedRef.current) {
        setQrLoading(false)
      }
    }
  }, [onLoginSuccess, onRefreshStatus, refreshLocalStatus, stopQrPoll, toast])

  useEffect(() => {
    if (authTab === 'qrcode') fetchNewQrCode()
    else stopQrPoll()
    return stopQrPoll
  }, [authTab, fetchNewQrCode, stopQrPoll])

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
      const d = await safeReadJson(resp, {})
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
        onLoginSuccess(d.studentName || savedCreds.username, d.username || savedCreds.username)
      }
    } catch (err) {
      const serviceHost = getServiceUrl().replace(/^https?:\/\//, '')
      const errText = `连接本地服务失败 (${err.message})，请检查 ${serviceHost} 是否已启动`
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
      const d = await safeReadJson(resp, {})
      if (!resp.ok) {
        const errText = d.detail || '认证失败，请检查账号密码'
        setMsg({ text: errText, isError: true })
        toast.error(errText)
      } else {
        const okText = d.message || '登录成功'
        const resolvedUser = username.trim() || d.username || savedCreds?.username || ''
        setMsg({ text: okText, isError: false })
        toast.success(okText)
        if (remember) {
          setSavedCreds({
            hasSaved: true,
            username: resolvedUser,
            authType,
            studentName: d.studentName || resolvedUser,
          })
        } else {
          setSavedCreds(null)
        }
        refreshLocalStatus()
        onRefreshStatus?.()
        onLoginSuccess(d.studentName || resolvedUser, resolvedUser)
      }
    } catch (err) {
      const serviceHost = getServiceUrl().replace(/^https?:\/\//, '')
      const errText = `连接本地服务失败 (${err.message})，请检查 ${serviceHost} 是否已启动`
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

  const handleRestartBackend = async () => {
    if (restartingBackend) return
    setRestartingBackend(true)
    try {
      const res = await restartBackend()
      if (!res?.success) {
        toast.error(res?.error || '重启本地服务失败')
        return
      }
      await Promise.all([Promise.resolve(onRefreshStatus?.()), refreshLocalStatus()])
      const nextPid = res?.pid || res?.health?.pid || '--'
      toast.success(`本地服务已重启至最新代码 (PID ${nextPid})`)
    } catch (err) {
      toast.error(err?.message || '重启本地服务失败')
    } finally {
      setRestartingBackend(false)
    }
  }

  const hostModeLabel =
    serviceHealth?.hostMode === 'dsh'
      ? 'DSH 托管'
      : serviceHealth?.hostMode === 'tauri'
        ? 'Tauri 托管'
        : serviceHealth?.hostMode
          ? '独立运行'
          : ''
  const isCodeStale = Boolean(serviceHealth?.codeStale)
  const codeFpShort =
    typeof serviceHealth?.codeFingerprint === 'string' && serviceHealth.codeFingerprint.trim()
      ? serviceHealth.codeFingerprint.trim().slice(0, 7)
      : ''
  const restartSupported = canRestartBackend()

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

  const currentServiceUrl = getServiceUrl()
  const mcpBinaryPath = inTauri
    ? mcpConfig?.binaryPath || '未检测到 scu-mcp.exe（请确认已完成 mcp 编译）'
    : 'mcp/target/release/scu-mcp.exe'
  const mcpAllowWrite = Boolean(mcpConfig?.allowWrite)
  const templateCmdPath = inTauri
    ? mcpConfig?.binaryPath || 'scu-mcp.exe'
    : 'C:\\path\\to\\dsh-plugin-scu-urp\\mcp\\target\\release\\scu-mcp.exe'

  const claudeJsonText =
    inTauri && mcpConfig?.claudeDesktopJson
      ? mcpConfig.claudeDesktopJson
      : buildMcpConfigJson(templateCmdPath, currentServiceUrl, mcpAllowWrite, false)
  const cursorJsonText =
    inTauri && mcpConfig?.cursorJson
      ? mcpConfig.cursorJson
      : buildMcpConfigJson(templateCmdPath, currentServiceUrl, mcpAllowWrite, false)
  const genericJsonText = buildGenericMcpJson(
    inTauri ? mcpConfig?.claudeDesktopJson || mcpConfig?.cursorJson : '',
    templateCmdPath,
    currentServiceUrl,
    mcpAllowWrite
  )

  const activeMcpJson =
    mcpTab === 'cursor' ? cursorJsonText : mcpTab === 'generic' ? genericJsonText : claudeJsonText
  const mcpDataDir = extractMcpDataDir(claudeJsonText)
  const aiImportPromptText = buildAiImportPrompt({
    binaryPath: templateCmdPath,
    serviceUrl: currentServiceUrl,
    dataDir: mcpDataDir,
    allowWrite: mcpAllowWrite,
    mcpJson: genericJsonText,
  })
  const activeMcpContent = mcpTab === 'ai_prompt' ? aiImportPromptText : activeMcpJson

  const activeMcpHint =
    mcpTab === 'ai_prompt'
      ? '将下方提示词发送给 Claude / Cursor / Antigravity / Windsurf 等 AI 助手，即可自动完成本地 MCP 导入'
      : mcpTab === 'cursor'
        ? 'Cursor 配置文件：项目目录 .cursor/mcp.json 或全局 ~/.cursor/mcp.json'
        : mcpTab === 'generic'
          ? '通用 stdio MCP 客户端配置：适用于支持 mcpServers 规范的任意 Agent / IDE'
          : 'Claude Desktop 配置文件：%APPDATA%\\Claude\\claude_desktop_config.json'

  const handleCopyMcpJson = async () => {
    const ok = await copyTextCompat(activeMcpJson)
    if (ok) {
      setMcpCopied(true)
      if (mcpCopyTimerRef.current) clearTimeout(mcpCopyTimerRef.current)
      mcpCopyTimerRef.current = setTimeout(() => setMcpCopied(false), 1600)
      toast.success('已复制 MCP 配置 JSON 到剪贴板')
    } else {
      toast.warning('剪贴板复制受限，请手动选中上方配置复制')
    }
  }

  const handleCopyAiImportPrompt = async () => {
    const ok = await copyTextCompat(aiImportPromptText)
    if (ok) {
      setMcpPromptCopied(true)
      if (mcpPromptCopyTimerRef.current) clearTimeout(mcpPromptCopyTimerRef.current)
      mcpPromptCopyTimerRef.current = setTimeout(() => setMcpPromptCopied(false), 1600)
      toast.success('已复制 AI 一键导入提示词，粘贴发送给你的 AI 助手即可自动配置')
    } else {
      toast.warning('剪贴板复制受限，请切换「AI 一键导入」标签手动复制')
    }
  }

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

      {/* 版本与自动更新卡片 */}
      <div className="scu-card" style={{ marginBottom: 14, padding: '14px 16px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <CheckCircleIcon
              size={15}
              style={{ color: updateInfo?.hasUpdate ? 'var(--scu-green)' : 'var(--scu-text-sub)' }}
            />
            <span style={{ fontWeight: 600, fontSize: 13 }}>
              {inTauri ? '桌面端版本与更新' : '插件版本与更新'}
            </span>
            <span className="scu-badge scu-num">
              当前 v{updateInfo?.currentVersion || '2.0.5'}
            </span>
            {updateInfo?.hasUpdate ? (
              <span className="scu-badge scu-badge--green scu-num">
                发现新版本 v{updateInfo.latestVersion}
              </span>
            ) : updateInfo?.checked ? (
              <span className="scu-badge">已是最新版本</span>
            ) : updateInfo?.error ? (
              <span className="scu-badge scu-badge--amber">{updateInfo.error}</span>
            ) : null}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--scu-text-sub)', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={Boolean(autoCheckUpdate)}
                onChange={(e) => onToggleAutoCheckUpdate?.(e.target.checked)}
              />
              <span>启动时自动检查</span>
            </label>
            <button
              type="button"
              className="scu-btn scu-btn--sm"
              disabled={checkingUpdate || updatingDesktop}
              onClick={async () => {
                setAutoUpdateFailed(false)
                setUpdateErrorMsg('')
                const res = await onCheckUpdate?.(true)
                if (!res) {
                  toast.warning('检查更新请求失败，请确认本地服务在线')
                } else if (!res.checked) {
                  toast.warning(res.error || '暂时无法连接 GitHub 检查更新')
                } else if (res.hasUpdate) {
                  toast.success(`发现新版本 v${res.latestVersion}`)
                } else {
                  toast.success(`当前 v${res.currentVersion} 已是最新版本`)
                }
              }}
            >
              <RefreshIcon size={12} className={checkingUpdate ? 'scu-spin' : ''} /> 检查更新
            </button>
          </div>
        </div>

        {updateInfo?.hasUpdate ? (
          <div
            style={{
              marginTop: 12,
              padding: '10px 12px',
              background: 'var(--scu-surface-sub)',
              borderRadius: 'var(--scu-radius-md)',
              border: '1px solid var(--scu-border-subtle)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                {updateInfo.releaseName || `v${updateInfo.latestVersion}`}
              </span>
              {updateInfo.checkedAt && (
                <span style={{ fontSize: 11, color: 'var(--scu-text-sub)' }} className="scu-num">
                  检测于 {updateInfo.checkedAt}
                </span>
              )}
            </div>
            {updateInfo.releaseNotes && (
              <div
                style={{
                  fontSize: 12,
                  color: 'var(--scu-text-sub)',
                  lineHeight: 1.55,
                  whiteSpace: 'pre-wrap',
                  maxHeight: 160,
                  overflowY: 'auto',
                  marginBottom: 10,
                }}
              >
                {updateInfo.releaseNotes}
              </div>
            )}

            {updateUiMode === 'tauri_auto_updater' && showUpdateProgressBar && (
              <div
                style={{
                  marginBottom: 10,
                  padding: '9px 10px',
                  borderRadius: 'var(--scu-radius-sm)',
                  border: '1px solid var(--scu-border-subtle)',
                  background: 'var(--scu-surface)',
                }}
                aria-live="polite"
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, fontSize: 12, marginBottom: 6 }}>
                  <span style={{ fontWeight: 500, color: 'var(--scu-text)' }}>{updatePhaseLabel}</span>
                  <span className="scu-num" style={{ fontSize: 11.5, color: 'var(--scu-text-sub)' }}>
                    {formatUpdateBytes(updateProgress?.downloadedBytes)}
                    {updateProgress?.totalBytes ? ` / ${formatUpdateBytes(updateProgress.totalBytes)}` : ''}
                    {updatePercentNum !== null ? ` (${updatePercentNum.toFixed(1)}%)` : ''}
                  </span>
                </div>
                <div
                  style={{
                    height: 6,
                    borderRadius: 999,
                    background: 'var(--scu-border-subtle)',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${updatePercentNum !== null ? updatePercentNum : 100}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: 'var(--scu-green)',
                      transition: 'width 0.16s ease',
                      opacity: updatePercentNum !== null ? 1 : 0.65,
                    }}
                  />
                </div>
                <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginTop: 5 }}>
                  更新完成后将自动重启应用生效，本地加密凭据与课表数据会自动保留。
                </div>
              </div>
            )}

            {updateUiMode === 'tauri_direct_download' && autoUpdateFailed && updateErrorMsg && (
              <div className="scu-alert scu-alert--warn" style={{ fontSize: 12, marginBottom: 10 }}>
                <span>{updateErrorMsg}</span>
              </div>
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {updateUiMode === 'dsh_copy_prompt' ? (
                <>
                  <button
                    type="button"
                    className="scu-btn scu-btn--primary scu-btn--sm"
                    onClick={async () => {
                      const cmdText =
                        '请帮我更新四川大学教务插件：进入插件所在本地仓库目录，先执行 git pull 拉取最新代码；若 server/requirements.txt 有新增依赖则同步安装到对应 Python 环境（优先 server/.venv）；最后调用 plugin_manager 的 install_bundle 工具重新安装该插件目录并确认生效。'
                      const ok = await copyTextCompat(cmdText)
                      if (ok) {
                        toast.success('已复制 AI 一键更新指令，粘贴到对话框发送给 DeepSeek Harness 即可完成更新')
                      } else {
                        toast.warning('剪贴板复制受限，请前往 GitHub 查看更新后手动 git pull')
                      }
                    }}
                  >
                    复制 AI 更新指令
                  </button>
                  <a
                    href={desktopGithubUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="scu-btn scu-btn--sm"
                    style={{ textDecoration: 'none' }}
                  >
                    <ExternalLinkIcon size={12} /> 前往 GitHub 查看
                  </a>
                </>
              ) : updateUiMode === 'tauri_auto_updater' ? (
                <>
                  <button
                    type="button"
                    className="scu-btn scu-btn--primary scu-btn--sm"
                    disabled={updatingDesktop || showUpdateProgressBar}
                    onClick={handleDesktopAutoUpdate}
                  >
                    <DownloadIcon size={12} />
                    {updatingDesktop || showUpdateProgressBar ? updatePhaseLabel : '立即下载并更新'}
                  </button>
                  <a
                    href={desktopGithubUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="scu-btn scu-btn--sm"
                    style={{ textDecoration: 'none' }}
                    onClick={(e) => handleOpenGitHubLink(e, desktopGithubUrl)}
                  >
                    <ExternalLinkIcon size={12} /> 前往 GitHub 查看
                  </a>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="scu-btn scu-btn--primary scu-btn--sm"
                    onClick={handleDirectDownloadInstaller}
                  >
                    <DownloadIcon size={12} /> 直接下载新版安装包
                  </button>
                  {autoUpdateFailed && effectiveDesktopUpdater?.supported && effectiveDesktopUpdater?.available && (
                    <button
                      type="button"
                      className="scu-btn scu-btn--sm"
                      onClick={handleDesktopAutoUpdate}
                    >
                      <RefreshIcon size={12} /> 重试自动更新
                    </button>
                  )}
                  <a
                    href={desktopGithubUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="scu-btn scu-btn--sm"
                    style={{ textDecoration: 'none' }}
                    onClick={(e) => handleOpenGitHubLink(e, desktopGithubUrl)}
                  >
                    <ExternalLinkIcon size={12} /> 前往 GitHub 查看
                  </a>
                </>
              )}
            </div>

            {updateUiMode === 'tauri_direct_download' && (
              <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', marginTop: 8 }}>
                下载新版安装包后直接运行即可覆盖升级，本地加密凭据与课表数据会自动保留。
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginTop: 8, fontSize: 11.5, color: 'var(--scu-text-sub)' }}>
            <span>
              {updateInfo?.checkedAt
                ? `最近检查: ${updateInfo.checkedAt}${updateInfo.cached ? ' (缓存)' : ''}`
                : inTauri
                  ? '开启自动检查后，每次启动桌面端将静默比对 GitHub 最新版本'
                  : '开启自动检查后，每次启动插件将静默比对 GitHub 最新版本'}
            </span>
            <a
              href={updateInfo?.repoUrl || 'https://github.com/AR-26710-1/dsh-plugin-scu-urp'}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--scu-link)', textDecoration: 'none', display: 'inline-flex', alignItems: 'center', gap: 4 }}
              onClick={(e) => handleOpenGitHubLink(e, updateInfo?.repoUrl || 'https://github.com/AR-26710-1/dsh-plugin-scu-urp')}
            >
              <span>GitHub 仓库</span>
              <ExternalLinkIcon size={11} />
            </a>
          </div>
        )}
      </div>

      {/* MCP 外部 Agent 接入卡片 */}
      <div className="scu-card" style={{ padding: '16px 18px' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
            marginBottom: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <TerminalIcon size={15} style={{ color: 'var(--scu-accent)' }} />
            <span style={{ fontWeight: 600, fontSize: 13.5 }}>MCP 外部 Agent 接入</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span
              className={`scu-badge ${mcpAllowWrite ? 'scu-badge--amber' : 'scu-badge--green'}`}
              title="控制是否允许外部 MCP Agent 执行电费充值、校园网下线、待办增改等 4 个写操作工具"
            >
              {mcpAllowWrite ? '读写已开启 (SCU_MCP_ALLOW_WRITE=true)' : '只读保护 (SCU_MCP_ALLOW_WRITE=false)'}
            </span>
            {inTauri && (
              <button
                type="button"
                className="scu-btn scu-btn--ghost scu-btn--sm"
                onClick={loadMcpConfig}
                disabled={mcpLoading}
                title="重新探测 scu-mcp 路径与配置"
                aria-label="重新探测 MCP 配置"
              >
                <RefreshIcon size={12} className={mcpLoading ? 'scu-spin' : ''} />
              </button>
            )}
          </div>
        </div>

        {!inTauri && (
          <div className="scu-alert scu-alert--info" style={{ fontSize: 12, marginBottom: 12 }}>
            <span>
              当前为非 Tauri 桌面端环境，以下展示标准本地接入模板；在 <strong>Tauri 桌面端</strong> 中会自动探测{' '}
              <code>scu-mcp</code> 二进制路径与动态服务端口。
            </span>
          </div>
        )}

        {mcpError && (
          <div className="scu-alert scu-alert--warn" style={{ fontSize: 12, marginBottom: 12 }}>
            <span>{mcpError}</span>
          </div>
        )}

        <div
          className="scu-card--flat"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '8px 12px',
            marginBottom: 12,
          }}
        >
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 11, color: 'var(--scu-text-sub)', marginBottom: 2 }}>scu-mcp 二进制路径</div>
            <div
              className="scu-mono"
              style={{ fontSize: 11.5, color: 'var(--scu-text)', wordBreak: 'break-all' }}
            >
              {mcpLoading ? '正在探测本地 scu-mcp 可执行文件...' : mcpBinaryPath}
            </div>
          </div>
          {!mcpLoading && (
            <button
              type="button"
              className="scu-btn scu-btn--sm"
              onClick={async () => {
                const ok = await copyTextCompat(mcpBinaryPath)
                if (ok) toast.success('已复制 scu-mcp 路径')
                else toast.warning('剪贴板复制受限，请手动复制路径')
              }}
              title="复制 scu-mcp 路径"
            >
              <CopyIcon size={12} /> 路径
            </button>
          )}
        </div>

        <div className="scu-seg" style={{ width: '100%', display: 'flex', marginBottom: 10 }}>
          <button
            type="button"
            className={`scu-seg-btn ${mcpTab === 'claude' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => setMcpTab('claude')}
          >
            Claude Desktop
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${mcpTab === 'cursor' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => setMcpTab('cursor')}
          >
            Cursor
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${mcpTab === 'generic' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => setMcpTab('generic')}
          >
            通用 MCP JSON
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${mcpTab === 'ai_prompt' ? 'is-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => setMcpTab('ai_prompt')}
          >
            AI 一键导入
          </button>
        </div>

        <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', marginBottom: 8 }}>{activeMcpHint}</div>

        <pre
          className="scu-code-block"
          style={{
            marginBottom: 12,
            ...(mcpTab === 'ai_prompt' ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word' } : {}),
          }}
        >
          {activeMcpContent}
        </pre>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <span style={{ fontSize: 11.5, color: 'var(--scu-text-sub)' }}>
            内置 21 个教务与校园工具；写操作默认禁用，需显式配置环境变量开启
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`scu-btn scu-btn--sm ${mcpTab === 'ai_prompt' ? 'scu-btn--primary' : ''}`}
              onClick={handleCopyAiImportPrompt}
            >
              {mcpPromptCopied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              <span>{mcpPromptCopied ? '已复制提示词' : '复制 AI 导入提示词'}</span>
            </button>
            <button
              type="button"
              className={`scu-btn scu-btn--sm ${mcpTab === 'ai_prompt' ? '' : 'scu-btn--primary'}`}
              onClick={handleCopyMcpJson}
            >
              {mcpCopied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              <span>{mcpCopied ? '已复制 JSON' : '一键复制配置'}</span>
            </button>
          </div>
        </div>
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, color: 'var(--scu-text-sub)' }}>
          <span className={`scu-dot ${serviceHealth ? 'is-online' : ''}`} />
          <span style={{ fontWeight: 600, color: 'var(--scu-text)' }}>本地服务引擎</span>
          <span className="scu-num">
            {serviceHealth
              ? `在线 · PID ${serviceHealth.pid || '--'} · 运行 ${Math.round(serviceHealth.uptimeSeconds || 0)}s`
              : '未连接'}
          </span>
          {serviceHealth && hostModeLabel && (
            <span className="scu-badge">{hostModeLabel}</span>
          )}
          {serviceHealth && isCodeStale ? (
            <span className="scu-badge scu-badge--amber">代码已更新，需重启生效</span>
          ) : serviceHealth && codeFpShort ? (
            <span className="scu-badge scu-badge--green scu-mono">代码最新 · {codeFpShort}</span>
          ) : null}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {restartSupported && (
            <button
              type="button"
              className={`scu-btn scu-btn--sm ${isCodeStale ? 'scu-btn--primary' : ''}`}
              onClick={handleRestartBackend}
              disabled={restartingBackend || probing}
              title={isCodeStale ? '检测到后端源码已更新，点击立即平滑重启生效' : '平滑重启本地 Python 后端服务'}
            >
              <RefreshIcon size={12} className={restartingBackend ? 'scu-spin' : ''} />
              {restartingBackend ? '重启中...' : '重启后端'}
            </button>
          )}
          <button
            type="button"
            className="scu-btn scu-btn--sm"
            onClick={handleProbeStatus}
            disabled={probing || restartingBackend}
          >
            <RefreshIcon size={12} className={probing ? 'scu-spin' : ''} /> 探测连接
          </button>
        </div>
      </div>
    </div>
  )
}
