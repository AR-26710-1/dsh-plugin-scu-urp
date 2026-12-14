import React, { useState, useEffect, useCallback, useRef } from 'react'
import { apiFetch, downloadWithAuth, formatApiError } from '../api.js'
import { DownloadIcon, QrCodeIcon, RefreshIcon, InfoIcon, CheckCircleIcon } from '../icons.jsx'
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

  const activeTokenRef = useRef('')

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
        const data = await resp.json().catch(() => ({}))
        if (!resp.ok || !data?.success) {
          throw new Error(formatApiError(data, '生成扫码分享失败'))
        }
        activeTokenRef.current = data.token || ''
        setShareData(data)
        setShareDirty(false)
        setCountdownSec(Math.max(0, Number(data.expiresIn) || 300))
      } catch (e) {
        setShareData(null)
        setShareError(e.message || '生成扫码链接失败')
      } finally {
        setShareLoading(false)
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
      return
    }
    if (activeTab === 'qr' && !activeTokenRef.current) {
      generateLanShare()
    }
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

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
      subtitle="零门槛手机扫码直导 · 同样支持下载标准 .ics 文件"
      maxWidth={540}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* 同步方式切换 */}
        <div className="scu-seg" style={{ width: '100%' }}>
          <button
            type="button"
            className={`scu-seg-btn ${activeTab === 'qr' ? 'is-active' : ''}`}
            style={{ flex: 1, justifyContent: 'center', display: 'inline-flex', alignItems: 'center', gap: 6 }}
            onClick={() => {
              setActiveTab('qr')
              if (!shareData && !shareLoading) {
                generateLanShare()
              }
            }}
          >
            <QrCodeIcon size={14} /> 手机扫码直导（推荐）
          </button>
          <button
            type="button"
            className={`scu-seg-btn ${activeTab === 'file' ? 'is-active' : ''}`}
            style={{ flex: 1, justifyContent: 'center', display: 'inline-flex', alignItems: 'center', gap: 6 }}
            onClick={() => setActiveTab('file')}
          >
            <DownloadIcon size={14} /> 下载 .ics 文件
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
                          局域网网卡 IP（手机需与电脑同一 Wi-Fi）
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

                <div style={{ fontSize: 11.5, color: 'var(--scu-text-sub)', lineHeight: 1.6 }}>
                  <div>• <strong style={{ color: 'var(--scu-text)' }}>iPhone / iPad</strong>：自带相机扫码用 Safari 打开，点按钮即弹出系统「添加到日历」。</div>
                  <div>• <strong style={{ color: 'var(--scu-text)' }}>Android / 鸿蒙</strong>：系统相机或浏览器扫码下载后用「日历」打开（微信扫码请点右上角「在浏览器打开」）。</div>
                  <div>• 若校园网 Wi-Fi 开启了设备隔离导致扫码打不开，可改连手机热点或使用「下载 .ics 文件」。</div>
                </div>
              </div>
            ) : (
              <button type="button" className="scu-btn scu-btn--primary" onClick={() => generateLanShare()}>
                <QrCodeIcon size={14} /> 生成手机扫码二维码
              </button>
            )}
          </div>
        ) : (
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
        )}

        {/* 第二期预告 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            paddingTop: 8,
            borderTop: '1px solid var(--scu-border-subtle)',
            fontSize: 11.5,
            color: 'var(--scu-text-tertiary)',
          }}
        >
          <InfoIcon size={12} />
          <span>进阶模式：Android 有线/无线 ADB 一键直写（含强响铃提醒）将在下一阶段上线</span>
        </div>
      </div>
    </Modal>
  )
}
