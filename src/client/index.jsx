import React, { useState, useEffect, useCallback, useRef } from 'react'
import {
  apiFetch,
  bindDshClientContext,
  clearAuthTokenCache,
  getServiceUrl,
  hasHostAuthChannel,
  initBackendConfig,
  isTauriRuntime,
  SCU_CACHE,
} from './api.js'
import { SCU_CSS_TEXT } from './styles.js'
import { ErrorBoundary, ToastProvider } from './components/UiPrimitives.jsx'
import {
  ScuIcon,
  CalendarIcon,
  ChartIcon,
  CompassIcon,
  FileTextIcon,
  LibraryIcon,
  GridIcon,
  CrosshairIcon,
  SettingsIcon,
  SunIcon,
  MoonIcon,
  MonitorIcon,
} from './icons.jsx'
import { ScheduleView } from './views/ScheduleView.jsx'
import { GradesView } from './views/GradesView.jsx'
import { StudyPlanView } from './views/StudyPlanView.jsx'
import { ExamsView } from './views/ExamsView.jsx'
import { ClassroomsView } from './views/ClassroomsView.jsx'
import { ServicesView } from './views/ServicesView.jsx'
import { CourseGrabView } from './views/CourseGrabView.jsx'
import { SettingsView } from './views/SettingsView.jsx'

const ACADEMIC_TABS = [
  { id: 'schedule', label: '课表', icon: CalendarIcon, shortcut: '1' },
  { id: 'grades', label: '成绩', icon: ChartIcon, shortcut: '2' },
  { id: 'studyPlan', label: '培养方案', icon: CompassIcon, shortcut: '3' },
  { id: 'exams', label: '考试', icon: FileTextIcon, shortcut: '4' },
  { id: 'classrooms', label: '自习', icon: LibraryIcon, shortcut: '5' },
]

const SERVICE_TABS = [
  { id: 'services', label: '微服务', icon: GridIcon, shortcut: '6' },
  { id: 'grab', label: '选课', icon: CrosshairIcon, shortcut: '7' },
]

const SHORTCUT_MAP = {
  '1': 'schedule',
  '2': 'grades',
  '3': 'studyPlan',
  '4': 'exams',
  '5': 'classrooms',
  '6': 'services',
  '7': 'grab',
  '8': 'settings',
}

const AUTO_CHECK_UPDATE_KEY = 'scu_auto_check_update_v1'
const THEME_MODE_KEY = 'scu_theme_mode_v1'
const THEME_MODES = ['auto', 'light', 'dark']
const THEME_META = {
  auto: { label: '自动', title: '主题：跟随系统/宿主 (点击切换浅色)', icon: MonitorIcon },
  light: { label: '浅色', title: '主题：浅色模式 (点击切换深色)', icon: SunIcon },
  dark: { label: '深色', title: '主题：深色模式 (点击切换自动)', icon: MoonIcon },
}

function loadThemeMode() {
  try {
    const raw = localStorage.getItem(THEME_MODE_KEY)
    return THEME_MODES.includes(raw) ? raw : 'auto'
  } catch {
    return 'auto'
  }
}

function loadAutoCheckUpdate() {
  try {
    const raw = localStorage.getItem(AUTO_CHECK_UPDATE_KEY)
    return raw === null ? true : raw === 'true'
  } catch {
    return true
  }
}

function ScuWorkspace({ themeMode = 'auto', onCycleTheme }) {
  const [activeTab, setActiveTab] = useState('schedule')
  // 惰性挂载 + Keep-Alive 保活已访问的只读/计算视图，切换 Tab 0ms 瞬开不重建 DOM
  const [visitedTabs, setVisitedTabs] = useState(() => ({ schedule: true }))
  const [sessionEpoch, setSessionEpoch] = useState(0)
  const [statusChecked, setStatusChecked] = useState(false)
  const [serviceReachable, setServiceReachable] = useState(false)
  const [isLoggedIn, setIsLoggedIn] = useState(false)
  const [hasCreds, setHasCreds] = useState(false)
  const [studentName, setStudentName] = useState('')
  const [isStartingService, setIsStartingService] = useState(false)
  const [authHandshakeMissing, setAuthHandshakeMissing] = useState(false)
  const [serviceHealth, setServiceHealth] = useState(null)
  const [statusDetail, setStatusDetail] = useState(null)
  const [autoCheckUpdate, setAutoCheckUpdate] = useState(() => loadAutoCheckUpdate())
  const [updateInfo, setUpdateInfo] = useState(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)

  const retryTimerRef = useRef(null)
  const mountedRef = useRef(true)
  const autoCheckedOnceRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
        retryTimerRef.current = null
      }
    }
  }, [])

  const checkStatus = useCallback(async (retry = 0, { silent = false } = {}) => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }

    try {
      await initBackendConfig().catch(() => null)
      // apiFetch('/api/status') 会先通过受信宿主信道申请绑定令牌并自动唤醒后端，timeoutMs 仅在唤醒完成后的实际请求阶段计时
      const statusResp = await apiFetch('/api/status', { timeoutMs: 4000 })
      const healthResp = await apiFetch('/api/health', { timeoutMs: 1500 }).catch(() => null)
      if (!mountedRef.current) return

      if (healthResp?.ok) {
        setServiceHealth(await healthResp.json().catch(() => null))
      }
      if (statusResp.ok) {
        const d = await statusResp.json()
        if (!mountedRef.current) return
        setServiceReachable(true)
        setAuthHandshakeMissing(d.authenticated === false)
        setStatusDetail(d)
        setIsLoggedIn(Boolean(d.isLoggedIn))
        setHasCreds(Boolean(d.hasCredentials))
        setStudentName(d.studentName || d.username || '')
        setIsStartingService(false)
        setStatusChecked(true)
        if (!silent && d.authenticated !== false && !d.hasCredentials && !d.isLoggedIn) {
          setActiveTab('settings')
        }
        return
      }
    } catch {}

    if (!mountedRef.current) return
    if (retry < 6) {
      setIsStartingService(true)
      retryTimerRef.current = setTimeout(() => {
        checkStatus(retry + 1, { silent })
      }, 700)
    } else {
      setServiceReachable(false)
      setIsStartingService(false)
      setStatusChecked(true)
    }
  }, [])

  useEffect(() => {
    checkStatus(0)
  }, [checkStatus])

  // 若本地服务暂未连接，定期轻量化探测并在服务就绪后自动恢复
  useEffect(() => {
    if (!statusChecked || serviceReachable) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        checkStatus(6)
      }
    }, 4000)
    return () => clearInterval(timer)
  }, [statusChecked, serviceReachable, checkStatus])

  const checkForUpdates = useCallback(async (force = false) => {
    setCheckingUpdate(true)
    try {
      const resp = await apiFetch(`/api/system/check-update${force ? '?refresh=true' : ''}`, { timeoutMs: 8000 })
      if (!resp.ok) return null
      const d = await resp.json()
      if (!mountedRef.current) return d
      setUpdateInfo(d)
      return d
    } catch {
      return null
    } finally {
      if (mountedRef.current) setCheckingUpdate(false)
    }
  }, [])

  const toggleAutoCheckUpdate = useCallback((nextVal) => {
    const val = Boolean(nextVal)
    setAutoCheckUpdate(val)
    try {
      localStorage.setItem(AUTO_CHECK_UPDATE_KEY, val ? 'true' : 'false')
    } catch {}
  }, [])

  // 首次服务就绪且完成安全握手后，延迟异步静默检查一次插件更新（零阻塞首屏）
  useEffect(() => {
    if (!serviceReachable || authHandshakeMissing || !autoCheckUpdate || autoCheckedOnceRef.current) return
    autoCheckedOnceRef.current = true
    const timer = setTimeout(() => {
      checkForUpdates(false)
    }, 1500)
    return () => clearTimeout(timer)
  }, [serviceReachable, authHandshakeMissing, autoCheckUpdate, checkForUpdates])

  const switchTab = useCallback((nextTab) => {
    setActiveTab(nextTab)
    if (nextTab !== 'settings' && nextTab !== 'grab') {
      setVisitedTabs((prev) => (prev[nextTab] ? prev : { ...prev, [nextTab]: true }))
    }
  }, [])

  // 键盘数字快捷键 1-8：严格屏蔽修饰键、输入态与弹窗态
  useEffect(() => {
    const handleKey = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      const tag = e.target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return
      if (document.querySelector('.scu-modal-backdrop')) return
      const targetTab = SHORTCUT_MAP[e.key]
      if (targetTab) {
        e.preventDefault()
        switchTab(targetTab)
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [switchTab])

  const handleLogoutSuccess = useCallback(() => {
    SCU_CACHE.clearAll()
    clearAuthTokenCache()
    setIsLoggedIn(false)
    setHasCreds(false)
    setStudentName('')
    setVisitedTabs({ schedule: true })
    setSessionEpoch((n) => n + 1)
    setStatusDetail((prev) =>
      prev
        ? {
            ...prev,
            isLoggedIn: false,
            hasCredentials: false,
            username: '',
            studentName: '',
            electricity: prev.electricity ? { ...prev.electricity, isLoggedIn: false } : undefined,
          }
        : null
    )
    setActiveTab('settings')
    checkStatus(6, { silent: true })
  }, [checkStatus])

  const handleLoginSuccess = useCallback(
    (name) => {
      setIsLoggedIn(true)
      setHasCreds(true)
      setStudentName(name || '')
      setVisitedTabs({ schedule: true })
      setSessionEpoch((n) => n + 1)
      setActiveTab('schedule')
      checkStatus(6, { silent: true })
    },
    [checkStatus]
  )

  const renderTabButton = (tab) => {
    const IconComp = tab.icon
    const active = activeTab === tab.id
    return (
      <button
        key={tab.id}
        type="button"
        className={`scu-nav-btn ${active ? 'is-active' : ''}`}
        onClick={() => switchTab(tab.id)}
        title={`${tab.label} (快捷键 ${tab.shortcut})`}
        aria-current={active ? 'page' : undefined}
      >
        <IconComp size={14} />
        <span>{tab.label}</span>
      </button>
    )
  }

  const isSettingsActive = activeTab === 'settings' || (serviceReachable && !hasCreds && !isLoggedIn)

  const dotClass = isStartingService
    ? 'is-booting'
    : !serviceReachable && statusChecked
      ? ''
      : isLoggedIn
        ? 'is-online'
        : ''

  const statusLabel = isStartingService
    ? '唤醒中...'
    : !serviceReachable && statusChecked
      ? '未连接 · 重连'
      : isLoggedIn
        ? studentName || '已连接'
        : '未登录'

  const isTauri = isTauriRuntime()
  const currentServiceUrl = getServiceUrl()
  const currentServiceHost = currentServiceUrl.replace(/^https?:\/\//, '')
  const themeInfo = THEME_META[themeMode] || THEME_META.auto
  const ThemeIconComp = themeInfo.icon

  return (
    <div className="scu-shell">
      <header className="scu-topbar">
        <div className="scu-topbar-left">
          <div className="scu-brand">
            <div className="scu-brand-mark">
              <ScuIcon size={16} />
            </div>
            <h1 className="scu-title">川大教务</h1>
          </div>

          <nav className="scu-nav" aria-label="功能导航">
            {ACADEMIC_TABS.map(renderTabButton)}
            <div className="scu-nav-divider" aria-hidden="true" />
            {SERVICE_TABS.map(renderTabButton)}
          </nav>
        </div>

        <div className="scu-header-actions">
          {updateInfo?.hasUpdate && (
            <button
              type="button"
              className="scu-status-pill"
              onClick={() => setActiveTab('settings')}
              title={`发现新版本 v${updateInfo.latestVersion}，点击查看更新详情`}
              style={{
                borderColor: 'var(--scu-green-border)',
                background: 'var(--scu-green-soft)',
                color: 'var(--scu-green)',
              }}
            >
              <span className="scu-dot is-online" />
              <span className="scu-num">新版本 v{updateInfo.latestVersion}</span>
            </button>
          )}
          <button
            type="button"
            className="scu-status-pill"
            onClick={onCycleTheme}
            title={themeInfo.title}
            aria-label={themeInfo.title}
            style={{ padding: '0 9px' }}
          >
            <ThemeIconComp size={13} />
            <span>{themeInfo.label}</span>
          </button>
          <button
            type="button"
            className={`scu-status-pill ${isSettingsActive ? 'is-active' : ''}`}
            onClick={() => (serviceReachable ? setActiveTab('settings') : checkStatus(0))}
            title={
              serviceReachable
                ? '账号与连接状态设置 (快捷键 8)'
                : `点击重新连接本地服务 (${currentServiceHost})`
            }
            aria-current={isSettingsActive ? 'page' : undefined}
          >
            <span className={`scu-dot ${dotClass}`} />
            <span>{statusLabel}</span>
            <SettingsIcon size={13} style={{ color: 'var(--scu-text-sub)' }} />
          </button>
        </div>
      </header>

      {!statusChecked ? (
        <div className="scu-card" style={{ textAlign: 'center', padding: '52px 20px', color: 'var(--scu-text-sub)' }}>
          正在连接本地服务...
        </div>
      ) : !serviceReachable ? (
        <div className="scu-card" style={{ maxWidth: 520, margin: '24px auto', textAlign: 'center', padding: '30px 24px' }}>
          <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 8 }}>无法连接到本地教务服务</div>
          <div style={{ fontSize: 13, color: 'var(--scu-text-sub)', lineHeight: 1.7, marginBottom: 18 }}>
            {isTauri ? (
              <>
                桌面端本地教务服务 (<code>{currentServiceHost}</code>) 当前未响应或仍在启动中。请点击下方重新检测；若长时间未恢复，可从系统托盘退出并重新打开川大教务助手。
              </>
            ) : (
              <>
                本地桥接服务 (<code>{currentServiceHost}</code>) 当前未响应。若刚更新或重启插件，请点击下方重新检测；若仍无法连接，可重启 DSH 或手动运行插件目录下的 <code>start.bat</code>。
              </>
            )}
          </div>
          <button type="button" className="scu-btn scu-btn--primary" onClick={() => checkStatus(0)}>
            重新检测连接
          </button>
        </div>
      ) : authHandshakeMissing ? (
        <div className="scu-card" style={{ maxWidth: 520, margin: '24px auto', textAlign: 'center', padding: '30px 24px' }}>
          <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 8 }}>
            {isTauri ? '桌面端客户端安全握手未完成' : '需要重启 DeepSeek Harness 完成安全握手'}
          </div>
          <div style={{ fontSize: 13, color: 'var(--scu-text-sub)', lineHeight: 1.7, marginBottom: 18 }}>
            {isTauri ? (
              <>
                本地教务服务 (<code>{currentServiceHost}</code>) 已在线，但 Tauri 客户端绑定令牌签发失败或尚未完成初始化。请点击下方重新检测，若仍失败请重启川大教务助手。
              </>
            ) : (
              <>
                本地教务服务 (<code>{currentServiceHost}</code>) 已在线，但当前窗口尚未加载新版客户端绑定令牌握手配置（通常发生在插件热更新后）。请彻底重启 DeepSeek Harness 后即可正常使用。
              </>
            )}
          </div>
          <button type="button" className="scu-btn scu-btn--primary" onClick={() => checkStatus(0)}>
            重新检测握手状态
          </button>
        </div>
      ) : isSettingsActive ? (
        <ErrorBoundary resetKey="settings" title="账号设置视图加载异常">
          <SettingsView
            isLoggedIn={isLoggedIn}
            studentName={studentName}
            serviceHealth={serviceHealth}
            statusDetail={statusDetail}
            updateInfo={updateInfo}
            checkingUpdate={checkingUpdate}
            autoCheckUpdate={autoCheckUpdate}
            onToggleAutoCheckUpdate={toggleAutoCheckUpdate}
            onCheckUpdate={checkForUpdates}
            onLoginSuccess={handleLoginSuccess}
            onLogoutSuccess={handleLogoutSuccess}
            onRefreshStatus={() => checkStatus(0, { silent: true })}
          />
        </ErrorBoundary>
      ) : (
        <main key={sessionEpoch}>
          {visitedTabs.schedule && (
            <div style={{ display: activeTab === 'schedule' ? 'block' : 'none' }}>
              <ErrorBoundary resetKey={`${sessionEpoch}-schedule`} title="课表模块渲染异常">
                <ScheduleView isActive={activeTab === 'schedule'} onRequireLogin={() => setActiveTab('settings')} />
              </ErrorBoundary>
            </div>
          )}
          {visitedTabs.grades && (
            <div style={{ display: activeTab === 'grades' ? 'block' : 'none' }}>
              <ErrorBoundary resetKey={`${sessionEpoch}-grades`} title="成绩模块渲染异常">
                <GradesView onRequireLogin={() => setActiveTab('settings')} />
              </ErrorBoundary>
            </div>
          )}
          {visitedTabs.studyPlan && (
            <div style={{ display: activeTab === 'studyPlan' ? 'block' : 'none' }}>
              <ErrorBoundary resetKey={`${sessionEpoch}-studyPlan`} title="培养方案模块渲染异常">
                <StudyPlanView onRequireLogin={() => setActiveTab('settings')} />
              </ErrorBoundary>
            </div>
          )}
          {visitedTabs.exams && (
            <div style={{ display: activeTab === 'exams' ? 'block' : 'none' }}>
              <ErrorBoundary resetKey={`${sessionEpoch}-exams`} title="考试模块渲染异常">
                <ExamsView onRequireLogin={() => setActiveTab('settings')} />
              </ErrorBoundary>
            </div>
          )}
          {visitedTabs.classrooms && (
            <div style={{ display: activeTab === 'classrooms' ? 'block' : 'none' }}>
              <ErrorBoundary resetKey={`${sessionEpoch}-classrooms`} title="自习室模块渲染异常">
                <ClassroomsView onRequireLogin={() => setActiveTab('settings')} />
              </ErrorBoundary>
            </div>
          )}
          {visitedTabs.services && (
            <div style={{ display: activeTab === 'services' ? 'block' : 'none' }}>
              <ErrorBoundary resetKey={`${sessionEpoch}-services`} title="微服务模块渲染异常">
                <ServicesView onRequireLogin={() => setActiveTab('settings')} />
              </ErrorBoundary>
            </div>
          )}
          {activeTab === 'grab' && (
            <ErrorBoundary resetKey={`${sessionEpoch}-grab`} title="选课模块渲染异常">
              <CourseGrabView onRequireLogin={() => setActiveTab('settings')} />
            </ErrorBoundary>
          )}
        </main>
      )}
    </div>
  )
}

export function ScuMainView() {
  const [themeMode, setThemeMode] = useState(() => loadThemeMode())
  const isDshEnv =
    !isTauriRuntime() &&
    (hasHostAuthChannel() || (typeof window !== 'undefined' && Boolean(window.__ModuleLoader__)))

  useEffect(() => {
    if (isDshEnv || typeof document === 'undefined') return
    document.documentElement.style.colorScheme = themeMode === 'auto' ? '' : themeMode
    return () => {
      document.documentElement.style.colorScheme = ''
    }
  }, [isDshEnv, themeMode])

  const handleCycleTheme = useCallback(() => {
    setThemeMode((prev) => {
      const idx = THEME_MODES.indexOf(prev)
      const next = THEME_MODES[(idx + 1) % THEME_MODES.length]
      try {
        localStorage.setItem(THEME_MODE_KEY, next)
      } catch {}
      return next
    })
  }, [])

  return (
    <div
      className="scu-root"
      data-scu-theme={themeMode}
      data-scu-runtime={isDshEnv ? 'dsh' : 'standalone'}
    >
      <style>{SCU_CSS_TEXT}</style>
      <ErrorBoundary title="川大教务工作台发生异常">
        <ToastProvider>
          <ScuWorkspace themeMode={themeMode} onCycleTheme={handleCycleTheme} />
        </ToastProvider>
      </ErrorBoundary>
    </div>
  )
}

export default {
  inject: ['slots'],
  apply(ctx) {
    bindDshClientContext(ctx)
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => bindDshClientContext(null))
    }

    ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: 'scu-urp',
        },
        ScuMainView
      )
    )

    ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: 'scu-urp',
          order: 25,
          label: () => '川大教务处',
        },
        ScuIcon
      )
    )
  },
}
