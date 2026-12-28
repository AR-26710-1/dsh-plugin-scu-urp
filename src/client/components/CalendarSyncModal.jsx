import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch, downloadWithAuth, formatApiError, safeReadJson } from '../api.js'
import {
  DownloadIcon,
  QrCodeIcon,
  RefreshIcon,
  InfoIcon,
  CheckCircleIcon,
  SmartphoneIcon,
  WifiIcon,
  TrashIcon,
  ChevronDownIcon,
  ChevronUpIcon,
} from '../icons.jsx'
import { Modal, ErrorBanner, useToast } from './UiPrimitives.jsx'

const EXAM_ALARM_PRESETS = [
  { value: '1440,60', label: '考前 1 天 + 考前 1 小时（推荐）', list: [1440, 60] },
  { value: '120,30', label: '考前 2 小时 + 考前 30 分钟', list: [120, 30] },
  { value: '1440,30', label: '考前 1 天 + 考前 30 分钟', list: [1440, 30] },
  { value: '60', label: '仅考前 1 小时', list: [60] },
  { value: '0', label: '不设置提醒', list: [] },
]

function parseAlarmPreset(presetKey) {
  const found = EXAM_ALARM_PRESETS.find((p) => p.value === presetKey)
  return found ? found.list : [1440, 60]
}

function formatCountdown(sec) {
  const s = Math.max(0, Number(sec) || 0)
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

export function CalendarSyncModal({
  open,
  onClose,
  mode = 'schedule',
  scheduleConfig = {},
  examCount = 0,
}) {
  const { toast } = useToast()
  const isExamsMode = mode === 'exams'

  const [activeTab, setActiveTab] = useState('qr')
  const [courseAlarm, setCourseAlarm] = useState(15)
  const [includeExamsInSchedule, setIncludeExamsInSchedule] = useState(false)
  const [examAlarmPreset, setExamAlarmPreset] = useState('1440,60')
  const [includePastExams, setIncludePastExams] = useState(false)

  const [shareLoading, setShareLoading] = useState(false)
  const [shareError, setShareError] = useState('')
  const [shareData, setShareData] = useState(null)
  const [shareDirty, setShareDirty] = useState(false)
  const [countdownSec, setCountdownSec] = useState(0)
  const [switchingIp, setSwitchingIp] = useState(false)
  const [downloading, setDownloading] = useState(false)

  // Android ADB 直写状态
  const [adbStatusLoading, setAdbStatusLoading] = useState(false)
  const [adbStatus, setAdbStatus] = useState(null)
  const [adbInstalling, setAdbInstalling] = useState(false)
  const [adbError, setAdbError] = useState('')
  const [selectedSerial, setSelectedSerial] = useState('')
  const [adbInspecting, setAdbInspecting] = useState(false)
  const [adbInspectInfo, setAdbInspectInfo] = useState(null)
  const [selectedCalendarId, setSelectedCalendarId] = useState(1)
  const [adbForceReminder, setAdbForceReminder] = useState(true)
  const [adbPreferFallback, setAdbPreferFallback] = useState(false)
  const [adbSyncing, setAdbSyncing] = useState(false)
  const [adbResult, setAdbResult] = useState(null)
  const [adbCleaning, setAdbCleaning] = useState(false)
  const [confirmCleanup, setConfirmCleanup] = useState(false)
  const [showWirelessPanel, setShowWirelessPanel] = useState(false)
  const [wirelessHostPort, setWirelessHostPort] = useState('')
  const [wirelessPairHostPort, setWirelessPairHostPort] = useState('')
  const [wirelessPairCode, setWirelessPairCode] = useState('')
  const [wirelessConnecting, setWirelessConnecting] = useState(false)
  const [showBrandGuide, setShowBrandGuide] = useState(false)

  const activeTokenRef = useRef('')
  const openRef = useRef(open)
  const shareSeqRef = useRef(0)
  const inspectSeqRef = useRef(0)

  useEffect(() => {
    openRef.current = open
  }, [open])

  const {
    startDate = '2026-08-31',
    onStartDateChange,
    overrides = {},
    customCourses = [],
    customOverrideCount = 0,
    customCourseCount = 0,
  } = scheduleConfig || {}

  const revokeShare = useCallback(async (token) => {
    const tok = (token || '').trim()
    if (!tok) return
    try {
      await apiFetch(`/api/calendar/lan-share/${encodeURIComponent(tok)}`, {
        method: 'DELETE',
      })
    } catch {}
  }, [])

  const clearCurrentShare = useCallback(() => {
    shareSeqRef.current += 1
    const oldToken = activeTokenRef.current
    activeTokenRef.current = ''
    setShareData(null)
    setShareError('')
    setShareDirty(false)
    setCountdownSec(0)
    if (oldToken) {
      revokeShare(oldToken)
    }
  }, [revokeShare])

  const generateLanShare = useCallback(
    async (preferredIp = '') => {
      const mySeq = ++shareSeqRef.current
      setShareLoading(true)
      setShareError('')
      const prevToken = activeTokenRef.current
      if (prevToken) {
        activeTokenRef.current = ''
        revokeShare(prevToken)
      }

      try {
        const examAlarms = parseAlarmPreset(examAlarmPreset)
        const payload = isExamsMode
          ? {
              kind: 'exams',
              examAlarmMinutesList: examAlarms,
              includePast: includePastExams,
              preferredIp: preferredIp || undefined,
            }
          : {
              kind: includeExamsInSchedule ? 'combined' : 'schedule',
              startDate,
              alarmMinutes: courseAlarm,
              overrides,
              customCourses,
              includeExams: includeExamsInSchedule,
              examAlarmMinutesList: examAlarms,
              includePast: false,
              preferredIp: preferredIp || undefined,
            }

        const resp = await apiFetch('/api/calendar/lan-share', {
          method: 'POST',
          body: payload,
        })
        const data = await safeReadJson(resp, {})
        if (!resp.ok || !data?.success) {
          throw new Error(formatApiError(data, '生成扫码分享失败'))
        }
        // 弹窗已关闭或已被新一轮生成替代时，立即销毁孤儿局域网分享通道
        if (!openRef.current || mySeq !== shareSeqRef.current) {
          if (data.token) revokeShare(data.token)
          return
        }
        activeTokenRef.current = data.token || ''
        setShareData(data)
        setShareDirty(false)
        setCountdownSec(Math.max(0, Number(data.expiresIn) || 300))
      } catch (e) {
        if (openRef.current && mySeq === shareSeqRef.current) {
          setShareData(null)
          setShareError(e.message || '生成扫码链接失败')
        }
      } finally {
        if (mySeq === shareSeqRef.current) {
          setShareLoading(false)
        }
      }
    },
    [
      isExamsMode,
      examAlarmPreset,
      includePastExams,
      includeExamsInSchedule,
      startDate,
      courseAlarm,
      overrides,
      customCourses,
      revokeShare,
    ]
  )

  // 打开弹窗且默认选中扫码 Tab 时自动生成一次二维码；关闭时自动清理临时分享会话
  useEffect(() => {
    if (!open) {
      clearCurrentShare()
      setConfirmCleanup(false)
      setAdbResult(null)
      setAdbError('')
      return
    }
    if (activeTab === 'qr' && !activeTokenRef.current) {
      generateLanShare()
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const inspectAdbDevice = useCallback(async (serial) => {
    const cleanSerial = (serial || '').trim()
    const seq = ++inspectSeqRef.current
    if (!cleanSerial) {
      setAdbInspectInfo(null)
      return
    }
    setAdbInspecting(true)
    setAdbError('')
    try {
      const resp = await apiFetch(`/api/calendar/adb/inspect?serial=${encodeURIComponent(cleanSerial)}`)
      const data = await safeReadJson(resp, {})
      if (seq !== inspectSeqRef.current) return
      if (!resp.ok || !data?.success) {
        throw new Error(formatApiError(data, '探测手机日历权限失败'))
      }
      setAdbInspectInfo(data)
      if (data.defaultCalendarId) {
        setSelectedCalendarId(Number(data.defaultCalendarId))
      }
    } catch (e) {
      if (seq === inspectSeqRef.current) {
        setAdbInspectInfo(null)
        setAdbError(e.message || '探测手机日历失败')
      }
    } finally {
      if (seq === inspectSeqRef.current) {
        setAdbInspecting(false)
      }
    }
  }, [])

  const loadAdbStatus = useCallback(async () => {
    setAdbStatusLoading(true)
    setAdbError('')
    try {
      const resp = await apiFetch('/api/calendar/adb/status')
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok || !data?.success) {
        throw new Error(formatApiError(data, '检测 ADB 状态失败'))
      }
      setAdbStatus(data)
      const devs = Array.isArray(data.devices) ? data.devices : []
      if (devs.length > 0) {
        setSelectedSerial((prev) => {
          const stillExists = devs.find((d) => d.serial === prev)
          if (stillExists) return stillExists.serial
          const readyDev = devs.find((d) => d.ready)
          return (readyDev || devs[0]).serial
        })
      } else {
        setSelectedSerial('')
        setAdbInspectInfo(null)
      }
    } catch (e) {
      setAdbError(e.message || '检测 ADB 状态失败')
    } finally {
      setAdbStatusLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open && activeTab === 'adb') {
      loadAdbStatus()
    }
  }, [open, activeTab, loadAdbStatus])

  const selectedDeviceObj = (adbStatus?.devices || []).find((d) => d.serial === selectedSerial) || null

  useEffect(() => {
    if (open && activeTab === 'adb' && selectedSerial && selectedDeviceObj?.ready) {
      inspectAdbDevice(selectedSerial)
    } else if (!selectedDeviceObj?.ready) {
      setAdbInspectInfo(null)
    }
  }, [open, activeTab, selectedSerial, selectedDeviceObj?.ready, inspectAdbDevice])

  const handleInstallAdb = async () => {
    setAdbInstalling(true)
    setAdbError('')
    try {
      const resp = await apiFetch('/api/calendar/adb/install', { method: 'POST' })
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok || !data?.success) {
        throw new Error(formatApiError(data, '安装官方 ADB 工具失败'))
      }
      setAdbStatus(data)
      toast.success('官方 ADB 工具已安装就绪')
      const devs = Array.isArray(data.devices) ? data.devices : []
      if (devs.length > 0) {
        const readyDev = devs.find((d) => d.ready) || devs[0]
        setSelectedSerial(readyDev.serial)
      }
    } catch (e) {
      setAdbError(e.message || '下载 ADB 工具失败')
      toast.error(e.message || '下载 ADB 工具失败')
    } finally {
      setAdbInstalling(false)
    }
  }

  const handleConnectWireless = async () => {
    if (!wirelessHostPort.trim()) {
      toast.warning('请输入手机无线调试显示的 IP:端口')
      return
    }
    setWirelessConnecting(true)
    setAdbError('')
    try {
      const resp = await apiFetch('/api/calendar/adb/connect', {
        method: 'POST',
        body: {
          hostPort: wirelessHostPort.trim(),
          pairHostPort: wirelessPairHostPort.trim() || undefined,
          pairCode: wirelessPairCode.trim() || undefined,
        },
      })
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok || !data?.success) {
        throw new Error(formatApiError(data, '无线连接手机失败'))
      }
      toast.success(`已连接设备 ${data.connectedTo}`)
      setShowWirelessPanel(false)
      setWirelessPairCode('')
      await loadAdbStatus()
      if (data.connectedTo) {
        setSelectedSerial(data.connectedTo)
      }
    } catch (e) {
      setAdbError(e.message || '无线连接失败')
      toast.error(e.message || '无线连接失败')
    } finally {
      setWirelessConnecting(false)
    }
  }

  const handleAdbSync = async () => {
    if (!selectedSerial || !selectedDeviceObj?.ready) {
      toast.warning('请先连接并授权处于「已就绪」状态的 Android 手机')
      return
    }
    setAdbSyncing(true)
    setAdbError('')
    setAdbResult(null)
    setConfirmCleanup(false)
    try {
      const examAlarms = parseAlarmPreset(examAlarmPreset)
      const payload = isExamsMode
        ? {
            serial: selectedSerial,
            kind: 'exams',
            examAlarmMinutesList: examAlarms,
            includePast: includePastExams,
            calendarId: selectedCalendarId,
            forceReminder: adbForceReminder,
            preferFallback: adbPreferFallback,
          }
        : {
            serial: selectedSerial,
            kind: includeExamsInSchedule ? 'combined' : 'schedule',
            startDate,
            alarmMinutes: courseAlarm,
            overrides,
            customCourses,
            includeExams: includeExamsInSchedule,
            examAlarmMinutesList: examAlarms,
            includePast: false,
            calendarId: selectedCalendarId,
            forceReminder: adbForceReminder,
            preferFallback: adbPreferFallback,
          }

      const resp = await apiFetch('/api/calendar/adb/sync', {
        method: 'POST',
        body: payload,
      })
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok || !data?.success) {
        throw new Error(formatApiError(data, '同步到 Android 日历失败'))
      }
      setAdbResult(data)
      toast.success(data.message || 'Android 日历同步成功')
    } catch (e) {
      const msg = e.message || '同步到 Android 日历失败'
      setAdbError(msg)
      toast.error(msg)
    } finally {
      setAdbSyncing(false)
    }
  }

  const handleAdbCleanup = async () => {
    if (!selectedSerial || !selectedDeviceObj?.ready) {
      toast.warning('请先连接已就绪的 Android 手机')
      return
    }
    if (!confirmCleanup) {
      setConfirmCleanup(true)
      return
    }
    setAdbCleaning(true)
    setAdbError('')
    setAdbResult(null)
    try {
      const scope = isExamsMode ? 'exams' : includeExamsInSchedule ? 'all' : 'schedule'
      const resp = await apiFetch('/api/calendar/adb/cleanup', {
        method: 'POST',
        body: { serial: selectedSerial, scope },
      })
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok || !data?.success) {
        throw new Error(formatApiError(data, '清理旧日程失败'))
      }
      setConfirmCleanup(false)
      setAdbResult(data)
      toast.success(data.message || '已清理历史同步日程')
    } catch (e) {
      setAdbError(e.message || '清理旧日程失败')
      toast.error(e.message || '清理旧日程失败')
    } finally {
      setAdbCleaning(false)
    }
  }

  useEffect(() => {
    return () => {
      if (activeTokenRef.current) {
        revokeShare(activeTokenRef.current)
        activeTokenRef.current = ''
      }
    }
  }, [revokeShare])

  // 倒计时刷新
  useEffect(() => {
    if (!open || !shareData?.expiresAt) return undefined
    const timer = window.setInterval(() => {
      const rem = Math.max(0, Math.round(shareData.expiresAt - Date.now() / 1000))
      setCountdownSec(rem)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [open, shareData?.expiresAt])

  const handleSwitchIp = async (nextIp) => {
    if (!shareData?.token || !nextIp) return
    setSwitchingIp(true)
    try {
      const resp = await apiFetch(`/api/calendar/lan-share/${encodeURIComponent(shareData.token)}/switch-ip`, {
        method: 'POST',
        body: { ip: nextIp },
      })
      const data = await resp.json().catch(() => ({}))
      if (!resp.ok || !data?.success) {
        throw new Error(formatApiError(data, '切换网卡 IP 失败'))
      }
      setShareData(data)
      toast.success(`已切换局域网地址为 ${data.selectedIp}`)
    } catch (e) {
      toast.error(e.message || '切换地址失败')
    } finally {
      setSwitchingIp(false)
    }
  }

  const handleCopyUrl = async () => {
    if (!shareData?.url) return
    try {
      await navigator.clipboard.writeText(shareData.url)
      toast.success('局域网日历链接已复制')
    } catch {
      toast.warning('浏览器未授权剪贴板，请手动选中链接复制')
    }
  }

  const handleDownloadIcs = async () => {
    setDownloading(true)
    try {
      const examAlarms = parseAlarmPreset(examAlarmPreset)
      if (isExamsMode) {
        await downloadWithAuth('/api/exams/export-ics', 'scu_exams.ics', {
          method: 'POST',
          body: {
            alarmMinutesList: examAlarms,
            includePast: includePastExams,
            download: true,
          },
        })
        toast.success('考试日程 (.ics) 已开始下载')
      } else {
        const fname = includeExamsInSchedule ? `scu_schedule_exams_${startDate}.ics` : `scu_schedule_${startDate}.ics`
        await downloadWithAuth('/api/schedule/export-ics', fname, {
          method: 'POST',
          body: {
            startDate,
            alarmMinutes: courseAlarm,
            download: true,
            overrides,
            customCourses,
            includeExams: includeExamsInSchedule,
            examAlarmMinutesList: examAlarms,
            includePastExams: false,
          },
        })
        toast.success(includeExamsInSchedule ? '课表与考试日历 (.ics) 已开始下载' : '课表日历 (.ics) 已开始下载')
      }
      onClose?.()
    } catch (e) {
      toast.error(e.message || '导出日历失败')
    } finally {
      setDownloading(false)
    }
  }

  const markDirty = () => {
    if (shareData) setShareDirty(true)
  }

  const renderOptionsForm = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {!isExamsMode ? (
        <>
          <div
            className="scu-card--flat"
            style={{ padding: '9px 12px', borderRadius: 'var(--scu-radius-md)', fontSize: 12, color: 'var(--scu-text-sub)', lineHeight: 1.55 }}
          >
            同步教务官方课表与本地自定义安排
            {(customOverrideCount > 0 || customCourseCount > 0) && (
              <span className="scu-num" style={{ color: 'var(--scu-text)', fontWeight: 600 }}>
                （含 {customOverrideCount} 项排课调整、{customCourseCount} 项自定义日程）
              </span>
            )}
            ，原生适配 Apple 日历、小米/华为/OPPO/vivo 日历、Outlook 与 Google 日历。
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>
                第一教学周周一日期
              </label>
              <input
                type="date"
                className="scu-input scu-num"
                value={startDate}
                onChange={(e) => {
                  onStartDateChange?.(e.target.value)
                  markDirty()
                }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>
                课前提醒提前分钟数
              </label>
              <select
                className="scu-select"
                value={courseAlarm}
                onChange={(e) => {
                  setCourseAlarm(Number(e.target.value))
                  markDirty()
                }}
              >
                <option value={0}>不提醒</option>
                <option value={10}>提前 10 分钟</option>
                <option value={15}>提前 15 分钟</option>
                <option value={30}>提前 30 分钟</option>
              </select>
            </div>
          </div>

          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 12.5,
              color: 'var(--scu-text)',
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              checked={includeExamsInSchedule}
              onChange={(e) => {
                setIncludeExamsInSchedule(e.target.checked)
                markDirty()
              }}
            />
            <span>
              同时合并导出已解锁的考试安排
              {examCount > 0 ? `（当前 ${examCount} 门）` : '（若已解锁则自动附带）'}
            </span>
          </label>
        </>
      ) : (
        <div
          className="scu-card--flat"
          style={{ padding: '9px 12px', borderRadius: 'var(--scu-radius-md)', fontSize: 12, color: 'var(--scu-text-sub)', lineHeight: 1.55 }}
        >
          自动生成考试专属日程：标题标注 <strong style={{ color: 'var(--scu-text)' }}>【考试】课程名（座号）</strong>，备注附带考场、座位号及考前必带证件清单。
        </div>
      )}

      {(isExamsMode || includeExamsInSchedule) && (
        <div style={{ display: 'grid', gridTemplateColumns: isExamsMode ? '1fr' : '1fr', gap: 8 }}>
          <div>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 4 }}>
              考试提前提醒方案
            </label>
            <select
              className="scu-select"
              value={examAlarmPreset}
              onChange={(e) => {
                setExamAlarmPreset(e.target.value)
                markDirty()
              }}
            >
              {EXAM_ALARM_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          {isExamsMode && (
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 12.5,
                color: 'var(--scu-text)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <input
                type="checkbox"
                checked={includePastExams}
                onChange={(e) => {
                  setIncludePastExams(e.target.checked)
                  markDirty()
                }}
              />
              <span>包含已结束的考试场次（默认仅导出未开考科目）</span>
            </label>
          )}
        </div>
      )}
    </div>
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isExamsMode ? '同步考试日程到手机日历' : '同步课表到手机日历'}
      subtitle="支持手机扫码直导、下载 .ics 与 Android 有线/无线 ADB 一键直写"
      maxWidth={560}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* 同步方式切换 */}
        <div className="scu-seg" style={{ width: '100%' }}>
          <button
            type="button"
            className={`scu-seg-btn ${activeTab === 'qr' ? 'is-active' : ''}`}
            style={{ flex: 1, justifyContent: 'center', display: 'inline-flex', alignItems: 'center', gap: 5 }}
            onClick={() => {
              setActiveTab('qr')
              if (!shareData && !shareLoading) {
                generateLanShare()
              }
            }}
          >
            <QrCodeIcon size={13.5} /> 扫码直导（推荐）
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${activeTab === 'file' ? 'is-active' : ''}`}
            style={{ flex: 1, justifyContent: 'center', display: 'inline-flex', alignItems: 'center', gap: 5 }}
            onClick={() => setActiveTab('file')}
          >
            <DownloadIcon size={13.5} /> 下载 .ics
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${activeTab === 'adb' ? 'is-active' : ''}`}
            style={{ flex: 1, justifyContent: 'center', display: 'inline-flex', alignItems: 'center', gap: 5 }}
            onClick={() => setActiveTab('adb')}
          >
            <SmartphoneIcon size={13.5} /> Android 直写
          </button>
        </div>

        {/* 公共配置参数 */}
        {renderOptionsForm()}

        {activeTab === 'qr' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <ErrorBanner message={shareError} onRetry={() => generateLanShare()} />

            {shareLoading ? (
              <div
                className="scu-card--flat"
                style={{ padding: '32px 16px', borderRadius: 'var(--scu-radius-lg)', textAlign: 'center', color: 'var(--scu-text-sub)', fontSize: 13 }}
              >
                正在生成局域网临时通道与二维码...
              </div>
            ) : shareData ? (
              <div
                className="scu-card--flat"
                style={{ padding: '14px', borderRadius: 'var(--scu-radius-lg)', display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'center' }}>
                  {/* 固定白底黑码，保证深色模式下依然 100% 清晰可扫 */}
                  <div
                    style={{
                      background: '#ffffff',
                      padding: 10,
                      borderRadius: 10,
                      border: '1px solid var(--scu-border)',
                      display: 'inline-flex',
                      flexShrink: 0,
                    }}
                  >
                    <img
                      src={shareData.qrSvgDataUrl}
                      alt="手机扫码导入日历二维码"
                      style={{ width: 164, height: 164, display: 'block' }}
                    />
                  </div>

                  <div style={{ flex: 1, minWidth: 210, display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className="scu-badge scu-badge--green scu-num">
                        <CheckCircleIcon size={11} /> 共 {shareData.eventCount} 条日程
                      </span>
                      <span className={`scu-badge scu-num ${countdownSec <= 30 ? 'scu-badge--red' : 'scu-badge--blue'}`}>
                        {countdownSec > 0 ? `有效 ${formatCountdown(countdownSec)}` : '已过期'}
                      </span>
                    </div>

                    {Array.isArray(shareData.candidateIps) && shareData.candidateIps.length > 0 && (
                      <div>
                        <label style={{ display: 'block', fontSize: 11.5, color: 'var(--scu-text-sub)', marginBottom: 3 }}>
                          局域网网卡 IP（推荐电脑连接手机热点或同一路由器 Wi-Fi）
                        </label>
                        <select
                          className="scu-select scu-num"
                          value={shareData.selectedIp}
                          disabled={switchingIp}
                          onChange={(e) => handleSwitchIp(e.target.value)}
                          style={{ fontSize: 12 }}
                        >
                          {shareData.candidateIps.map((c) => (
                            <option key={c.ip} value={c.ip}>
                              {c.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className={`scu-btn scu-btn--sm ${shareDirty ? 'scu-btn--primary' : ''}`}
                        onClick={() => generateLanShare(shareData.selectedIp)}
                        disabled={shareLoading}
                      >
                        <RefreshIcon size={12} /> {shareDirty ? '应用参数并刷新二维码' : '刷新二维码'}
                      </button>
                      <button type="button" className="scu-btn scu-btn--sm scu-btn--ghost" onClick={handleCopyUrl}>
                        复制链接
                      </button>
                    </div>
                  </div>
                </div>

                {shareData.selectedIp === '127.0.0.1' && (
                  <div className="scu-alert scu-alert--warn" style={{ fontSize: 12, padding: '8px 10px' }}>
                    未检测到可用局域网 IP，手机无法访问 127.0.0.1。请将电脑连入 Wi-Fi 或手机热点后刷新，或切至「下载 .ics 文件」。
                  </div>
                )}

                <div className="scu-alert scu-alert--info" style={{ fontSize: 12, padding: '8px 10px', lineHeight: 1.55 }}>
                  <strong>校园网提示：</strong>川大校园网存在终端隔离，手机与电脑同连校园网无法互通；推荐手机开启热点让电脑连接（或连同一宿舍路由器）后再扫码，若不方便切换网络可直接使用「下载 .ics」或有线「Android 直写」。
                </div>

                <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', lineHeight: 1.6 }}>
                  <div>• <strong style={{ color: 'var(--scu-text)' }}>iPhone / iPad</strong>：自带相机扫码用 Safari 打开，点按钮即弹出系统「添加到日历」。</div>
                  <div>• <strong style={{ color: 'var(--scu-text)' }}>Android / 鸿蒙</strong>：系统相机或浏览器扫码下载后用「日历」打开（微信扫码请点右上角「在浏览器打开」）。</div>
                </div>
              </div>
            ) : (
              <button type="button" className="scu-btn scu-btn--primary" onClick={() => generateLanShare()}>
                <QrCodeIcon size={14} /> 生成手机扫码二维码
              </button>
            )}
          </div>
        ) : activeTab === 'file' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <button
              type="button"
              className="scu-btn scu-btn--primary"
              onClick={handleDownloadIcs}
              disabled={downloading}
            >
              <DownloadIcon size={14} />
              {downloading ? '正在生成日历文件...' : '下载标准 .ics 日历文件'}
            </button>
            <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', lineHeight: 1.55 }}>
              下载后可通过微信文件传输助手 / AirDrop 发送到手机，或直接导入系统日历应用。
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
            <ErrorBanner message={adbError} onRetry={loadAdbStatus} />

            {/* ADB 工具状态与设备选择 */}
            <div
              className="scu-card--flat"
              style={{ padding: '12px 14px', borderRadius: 'var(--scu-radius-lg)', display: 'flex', flexDirection: 'column', gap: 10 }}
            >
              {adbStatusLoading && !adbStatus ? (
                <div style={{ fontSize: 12.5, color: 'var(--scu-text-sub)' }}>正在探测本机 ADB 工具与已连接设备...</div>
              ) : adbStatus && !adbStatus.available ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                  <div style={{ fontSize: 12.5, color: 'var(--scu-text)', lineHeight: 1.55 }}>
                    当前电脑未安装 <code style={{ fontFamily: 'var(--scu-font-mono)' }}>adb</code> 工具。你可以一键下载 Google 官方 Platform-Tools 到插件本地数据目录（约 6 MB），无需安装 Android Studio。
                  </div>
                  <button
                    type="button"
                    className="scu-btn scu-btn--primary scu-btn--sm"
                    onClick={handleInstallAdb}
                    disabled={adbInstalling}
                  >
                    <DownloadIcon size={13} />
                    {adbInstalling ? '正在下载并配置 ADB 工具...' : '一键下载官方 ADB 工具 (~6 MB)'}
                  </button>
                </div>
              ) : (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className="scu-badge scu-badge--green">ADB 已就绪</span>
                      {adbStatus?.version && (
                        <span className="scu-num" style={{ fontSize: 11, color: 'var(--scu-text-tertiary)' }}>
                          {adbStatus.version}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="scu-btn scu-btn--ghost scu-btn--sm"
                        onClick={() => setShowWirelessPanel((v) => !v)}
                      >
                        <WifiIcon size={12} /> 无线连接
                      </button>
                      <button
                        type="button"
                        className="scu-btn scu-btn--sm"
                        onClick={loadAdbStatus}
                        disabled={adbStatusLoading}
                      >
                        <RefreshIcon size={12} className={adbStatusLoading ? 'scu-spin' : ''} /> 刷新设备
                      </button>
                    </div>
                  </div>

                  {/* 无线调试折叠面板 */}
                  {showWirelessPanel && (
                    <div
                      style={{
                        padding: '10px',
                        borderRadius: 'var(--scu-radius-md)',
                        border: '1px solid var(--scu-border)',
                        background: 'var(--scu-surface-elevated)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                      }}
                    >
                      <div style={{ fontSize: 12, fontWeight: 600 }}>Android 11+ 无线调试连接</div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr', gap: 6 }}>
                        <input
                          type="text"
                          className="scu-input scu-num"
                          placeholder="连接 IP:端口（如 192.168.1.50:39845）"
                          value={wirelessHostPort}
                          onChange={(e) => setWirelessHostPort(e.target.value)}
                        />
                        <div style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr', gap: 6 }}>
                          <input
                            type="text"
                            className="scu-input scu-num"
                            placeholder="首次配对 IP:端口（已配对可留空）"
                            value={wirelessPairHostPort}
                            onChange={(e) => setWirelessPairHostPort(e.target.value)}
                          />
                          <input
                            type="text"
                            className="scu-input scu-num"
                            placeholder="6位配对码（选填）"
                            value={wirelessPairCode}
                            onChange={(e) => setWirelessPairCode(e.target.value)}
                          />
                        </div>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', lineHeight: 1.5 }}>
                        提示：校园网同样会拦截无线调试连接，建议电脑连接手机热点，或直接插 USB 数据线同步。
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                        <button type="button" className="scu-btn scu-btn--ghost scu-btn--sm" onClick={() => setShowWirelessPanel(false)}>
                          收起
                        </button>
                        <button
                          type="button"
                          className="scu-btn scu-btn--primary scu-btn--sm"
                          onClick={handleConnectWireless}
                          disabled={wirelessConnecting}
                        >
                          {wirelessConnecting ? '连接中...' : '连接手机'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* 设备列表选择 */}
                  {(adbStatus?.devices || []).length === 0 ? (
                    <div className="scu-alert scu-alert--warn" style={{ fontSize: 12, padding: '8px 10px' }}>
                      未检测到 Android 手机。请用数据线连接并开启「USB 调试」，或点击右上角「无线连接」输入手机无线调试地址。
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div>
                        <label style={{ display: 'block', fontSize: 11.5, color: 'var(--scu-text-sub)', marginBottom: 4 }}>
                          目标 Android 设备
                        </label>
                        <select
                          className="scu-select scu-num"
                          value={selectedSerial}
                          onChange={(e) => {
                            setSelectedSerial(e.target.value)
                            setAdbResult(null)
                            setConfirmCleanup(false)
                          }}
                        >
                          {(adbStatus?.devices || []).map((dev) => (
                            <option key={dev.serial} value={dev.serial}>
                              {dev.displayName} [{dev.serial}] — {dev.statusLabel}
                            </option>
                          ))}
                        </select>
                      </div>

                      {selectedDeviceObj && !selectedDeviceObj.ready && (
                        <div className="scu-alert scu-alert--warn" style={{ fontSize: 12, padding: '8px 10px' }}>
                          当前设备状态：{selectedDeviceObj.statusLabel}。请在手机屏幕上勾选「一律允许使用这台计算机进行调试」并点确定，再点「刷新设备」。
                        </div>
                      )}

                      {selectedDeviceObj?.ready && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                          {adbInspecting ? (
                            <div style={{ fontSize: 12, color: 'var(--scu-text-sub)' }}>正在探测手机日历账户与提醒支持情况...</div>
                          ) : adbInspectInfo ? (
                            <>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span className={`scu-badge ${adbInspectInfo.canDirectWrite ? 'scu-badge--green' : 'scu-badge--amber'}`}>
                                  {adbInspectInfo.canDirectWrite ? '支持直写系统日历' : '兼容推送 .ics 模式'}
                                </span>
                                {adbInspectInfo.supportsForceReminder && (
                                  <span className="scu-badge scu-badge--blue">支持 ColorOS 强响铃</span>
                                )}
                              </div>
                              <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', lineHeight: 1.5 }}>
                                {adbInspectInfo.note}
                              </div>
                              {adbInspectInfo.canDirectWrite && Array.isArray(adbInspectInfo.calendars) && adbInspectInfo.calendars.length > 0 && (
                                <div>
                                  <label style={{ display: 'block', fontSize: 11.5, color: 'var(--scu-text-sub)', marginBottom: 4 }}>
                                    写入目标日历账户
                                  </label>
                                  <select
                                    className="scu-select"
                                    value={selectedCalendarId}
                                    onChange={(e) => setSelectedCalendarId(Number(e.target.value))}
                                    style={{ fontSize: 12 }}
                                  >
                                    {adbInspectInfo.calendars.map((cal) => (
                                      <option key={cal.id} value={cal.id}>
                                        #{cal.id} {cal.displayName || cal.accountName} ({cal.accountName})
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              )}
                            </>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* 写入选项 */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--scu-text)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={adbForceReminder}
                  onChange={(e) => setAdbForceReminder(e.target.checked)}
                />
                <span>开启强响铃提醒（适配 OPPO / realme / 一加 ColorOS 私有响铃字段）</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--scu-text-sub)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={adbPreferFallback}
                  onChange={(e) => setAdbPreferFallback(e.target.checked)}
                />
                <span>强制使用兼容模式（仅推送 .ics 并拉起系统日历导入确认页）</span>
              </label>
            </div>

            {/* 操作按钮组 */}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="scu-btn scu-btn--primary"
                style={{ flex: 1, minWidth: 180 }}
                onClick={handleAdbSync}
                disabled={adbSyncing || adbCleaning || !selectedDeviceObj?.ready}
              >
                <SmartphoneIcon size={14} />
                {adbSyncing ? '正在同步到手机...' : '一键直写到 Android 日历'}
              </button>
              <button
                type="button"
                className={`scu-btn ${confirmCleanup ? 'scu-btn--danger' : 'scu-btn--ghost'}`}
                onClick={handleAdbCleanup}
                disabled={adbSyncing || adbCleaning || !selectedDeviceObj?.ready}
                title="仅删除带有 [SCU-URP同步] 标签的旧日程，不触碰个人日程"
              >
                <TrashIcon size={13} />
                {adbCleaning ? '清理中...' : confirmCleanup ? '再次点击确认清理' : '清理旧日程'}
              </button>
            </div>

            {adbResult && (
              <div className="scu-alert scu-alert--success" style={{ fontSize: 12, lineHeight: 1.55 }}>
                {adbResult.message}
              </div>
            )}

            {/* 常见品牌避坑折叠指引 */}
            <div>
              <button
                type="button"
                className="scu-btn scu-btn--ghost scu-btn--sm"
                style={{ padding: '4px 6px', fontSize: 11.5 }}
                onClick={() => setShowBrandGuide((v) => !v)}
              >
                <InfoIcon size={12} />
                <span>常见国产手机开启 USB 调试 3 步指引</span>
                {showBrandGuide ? <ChevronUpIcon size={12} /> : <ChevronDownIcon size={12} />}
              </button>
              {showBrandGuide && (
                <div
                  className="scu-card--flat"
                  style={{
                    marginTop: 6,
                    padding: '10px 12px',
                    borderRadius: 'var(--scu-radius-md)',
                    fontSize: 11.5,
                    color: 'var(--scu-text-sub)',
                    lineHeight: 1.65,
                  }}
                >
                  <div>• <strong style={{ color: 'var(--scu-text)' }}>开启开发者模式</strong>：设置 → 关于手机 → 连续点击「版本号 / OS 版本」7 次，返回进入「开发者选项」打开「USB 调试」（或「无线调试」）。</div>
                  <div>• <strong style={{ color: 'var(--scu-text)' }}>小米 / Redmi</strong>：需同时开启「USB 调试（安全设置）」，否则无法通过电脑权限校验。</div>
                  <div>• <strong style={{ color: 'var(--scu-text)' }}>OPPO / 一加 / realme</strong>：直写会自动注入 <code style={{ fontFamily: 'var(--scu-font-mono)' }}>force_reminder=1</code> 实现响铃提醒；部分机型若系统禁止 Shell 写日历，会自动降级推送 <code style={{ fontFamily: 'var(--scu-font-mono)' }}>.ics</code> 并拉起导入页。</div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}
