import React, { useState, useEffect, useCallback } from 'react'
import { apiFetch } from './api.js'
import { SCU_CSS_TEXT } from './styles.js'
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
  { id: 'schedule', label: '课表', icon: CalendarIcon },
  { id: 'grades', label: '成绩', icon: ChartIcon },
  { id: 'studyPlan', label: '培养方案', icon: CompassIcon },
  { id: 'exams', label: '考试', icon: FileTextIcon },
  { id: 'classrooms', label: '自习', icon: LibraryIcon },
]

const SERVICE_TABS = [
  { id: 'services', label: '微服务', icon: GridIcon },
  { id: 'grab', label: '选课', icon: CrosshairIcon },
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

function ScuMainView() {
  const [activeTab, setActiveTab] = useState('schedule')
  const [statusChecked, setStatusChecked] = useState(false)
  const [serviceReachable, setServiceReachable] = useState(false)
  const [isLoggedIn, setIsLoggedIn] = useState(false)
  const [hasCreds, setHasCreds] = useState(false)
  const [studentName, setStudentName] = useState('')
  const [isStartingService, setIsStartingService] = useState(false)
  const [serviceHealth, setServiceHealth] = useState(null)

  const checkStatus = useCallback(async (retry = 0) => {
    try {
      const [statusResp, healthResp] = await Promise.all([
        apiFetch('/api/status', { signal: AbortSignal.timeout(1800) }),
        apiFetch('/api/health', { signal: AbortSignal.timeout(1200) }).catch(() => null),
      ])
      if (healthResp?.ok) {
        setServiceHealth(await healthResp.json().catch(() => null))
      }
      if (statusResp.ok) {
        const d = await statusResp.json()
        setServiceReachable(true)
        setIsLoggedIn(Boolean(d.isLoggedIn))
        setHasCreds(Boolean(d.hasCredentials))
        setStudentName(d.studentName || d.username || '')
        setIsStartingService(false)
        setStatusChecked(true)
        if (!d.hasCredentials && !d.isLoggedIn) {
          setActiveTab('settings')
        }
        return
      }
    } catch {}

    if (retry < 6) {
      setIsStartingService(true)
      setTimeout(() => checkStatus(retry + 1), 700)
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

  useEffect(() => {
    const handleKey = (e) => {
      const tag = e.target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return
      if (SHORTCUT_MAP[e.key]) {
        e.preventDefault()
        setActiveTab(SHORTCUT_MAP[e.key])
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [])

  const handleLogoutSuccess = () => {
    setIsLoggedIn(false)
    setHasCreds(false)
    setStudentName('')
    setActiveTab('settings')
  }

  const renderTabButton = (tab) => {
    const IconComp = tab.icon
    const active = activeTab === tab.id
    return (
      <button
        key={tab.id}
        type="button"
        className={`scu-nav-btn ${active ? 'is-active' : ''}`}
        onClick={() => setActiveTab(tab.id)}
      >
        <IconComp size={14} />
        <span>{tab.label}</span>
      </button>
    )
  }

  return (
    <div className="scu-root">
      <style>{SCU_CSS_TEXT}</style>
      <div className="scu-shell">
        <header className="scu-header">
          <div className="scu-brand">
            <div className="scu-brand-mark">
              <ScuIcon size={19} />
            </div>
            <div>
              <h1 className="scu-title">四川大学教务与校园助手</h1>
              <div className="scu-subtitle">URP 综合教务 · 培养方案 · 校园微服务</div>
            </div>
          </div>

          <div className="scu-header-actions">
            <button
              type="button"
              className="scu-status-pill"
              onClick={() => (serviceReachable ? setActiveTab('settings') : checkStatus(0))}
              title={serviceReachable ? '查看连接状态与账号设置 (快捷键 8)' : '点击重新连接本地服务 (127.0.0.1:48080)'}
            >
              <span className={`scu-dot ${isStartingService ? 'is-booting' : !serviceReachable && statusChecked ? '' : isLoggedIn ? 'is-online' : ''}`} />
              <span>
                {isStartingService
                  ? '正在唤醒服务...'
                  : !serviceReachable && statusChecked
                    ? '服务未连接 · 点击重连'
                    : isLoggedIn
                      ? studentName || '已连接'
                      : '未登录 · 点击认证'}
              </span>
              <SettingsIcon size={13} style={{ color: 'var(--scu-text-sub)' }} />
            </button>
          </div>
        </header>

        <nav className="scu-nav" aria-label="功能导航">
          {ACADEMIC_TABS.map(renderTabButton)}
          <div className="scu-nav-divider" />
          {SERVICE_TABS.map(renderTabButton)}
          <div style={{ flex: 1 }} />
          {renderTabButton({ id: 'settings', label: '账号', icon: SettingsIcon })}
        </nav>

        {!statusChecked ? (
          <div className="scu-card" style={{ textAlign: 'center', padding: '56px 20px', color: 'var(--scu-text-sub)' }}>
            正在连接本地服务...
          </div>
        ) : !serviceReachable ? (
          <div className="scu-card" style={{ maxWidth: 520, margin: '24px auto', textAlign: 'center', padding: '32px 24px' }}>
            <div style={{ fontSize: 16, fontWeight: 650, marginBottom: 8 }}>无法连接到本地教务服务</div>
            <div style={{ fontSize: 13, color: 'var(--scu-text-sub)', lineHeight: 1.7, marginBottom: 18 }}>
              本地桥接服务 (<code>127.0.0.1:48080</code>) 当前未响应。若刚更新或重启插件，请点击下方重新检测；若仍无法连接，可重启 DSH 或手动运行插件目录下的 <code>start.bat</code>。
            </div>
            <button type="button" className="scu-btn scu-btn--primary" onClick={() => checkStatus(0)}>
              重新检测连接
            </button>
          </div>
        ) : activeTab === 'settings' || (!hasCreds && !isLoggedIn) ? (
          <SettingsView
            isLoggedIn={isLoggedIn}
            studentName={studentName}
            serviceHealth={serviceHealth}
            onLoginSuccess={(name) => {
              setIsLoggedIn(true)
              setHasCreds(true)
              setStudentName(name)
              setActiveTab('schedule')
            }}
            onLogoutSuccess={handleLogoutSuccess}
            onRefreshStatus={() => checkStatus(0)}
          />
        ) : (
          <main key={activeTab}>
            {activeTab === 'schedule' && <ScheduleView onRequireLogin={() => setActiveTab('settings')} />}
            {activeTab === 'grades' && <GradesView onRequireLogin={() => setActiveTab('settings')} />}
            {activeTab === 'studyPlan' && <StudyPlanView onRequireLogin={() => setActiveTab('settings')} />}
            {activeTab === 'exams' && <ExamsView onRequireLogin={() => setActiveTab('settings')} />}
            {activeTab === 'classrooms' && <ClassroomsView onRequireLogin={() => setActiveTab('settings')} />}
            {activeTab === 'services' && <ServicesView onRequireLogin={() => setActiveTab('settings')} />}
            {activeTab === 'grab' && <CourseGrabView onRequireLogin={() => setActiveTab('settings')} />}
          </main>
        )}
      </div>
    </div>
  )
}

export default {
  inject: ['slots'],
  apply(ctx) {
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
