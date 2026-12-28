import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { SCU_CACHE } from '../api.js'
import { XIcon, RefreshIcon, CheckCircleIcon, AlertTriangleIcon, InfoIcon } from '../icons.jsx'

let modalIdSeq = 0
let toastIdSeq = 0
const openModalStack = []

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function getFocusableElements(container) {
  if (!container) return []
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (el) => el.offsetParent !== null || el === document.activeElement
  )
}

/**
 * 通用无障碍模态弹窗（符合 DSH 客户端规范：不向 document.body 追加节点、无模糊遮罩）
 */
export function Modal({ open, onClose, title, subtitle, maxWidth = 520, footer, children }) {
  const idRef = useRef(null)
  if (idRef.current === null) {
    idRef.current = ++modalIdSeq
  }
  const titleId = `scu-modal-title-${idRef.current}`
  const subtitleId = `scu-modal-subtitle-${idRef.current}`

  const backdropRef = useRef(null)
  const dialogRef = useRef(null)
  const previousFocusRef = useRef(null)
  const mouseDownOnBackdropRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // 锁定最近 .scu-root 滚动容器并管理焦点（打开自动聚焦 + 焦点陷阱 + 关闭还原 + 嵌套栈顶仲裁）
  useEffect(() => {
    if (!open) return

    const modalId = idRef.current
    const existingIdx = openModalStack.indexOf(modalId)
    if (existingIdx !== -1) openModalStack.splice(existingIdx, 1)
    openModalStack.push(modalId)

    previousFocusRef.current =
      document.activeElement && typeof document.activeElement.focus === 'function'
        ? document.activeElement
        : null

    const scrollHost = backdropRef.current?.closest('.scu-root') || null
    if (scrollHost) {
      const currentLocks = Number(scrollHost.dataset.scuModalLocks || 0)
      if (currentLocks === 0) {
        scrollHost.dataset.scuPrevOverflowY = scrollHost.style.overflowY || ''
        scrollHost.style.overflowY = 'hidden'
      }
      scrollHost.dataset.scuModalLocks = String(currentLocks + 1)
    }

    const rafId = window.requestAnimationFrame(() => {
      if (openModalStack[openModalStack.length - 1] !== modalId) return
      const dialogEl = dialogRef.current
      if (!dialogEl) return
      const autoFocusEl = dialogEl.querySelector('[data-autofocus], [autofocus]')
      if (autoFocusEl && typeof autoFocusEl.focus === 'function') {
        autoFocusEl.focus({ preventScroll: true })
      } else {
        dialogEl.focus({ preventScroll: true })
      }
    })

    const handleKeyDown = (e) => {
      if (openModalStack[openModalStack.length - 1] !== modalId) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCloseRef.current?.()
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = getFocusableElements(dialogRef.current)
        if (focusables.length === 0) {
          e.preventDefault()
          dialogRef.current.focus({ preventScroll: true })
          return
        }
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey) {
          if (document.activeElement === first || document.activeElement === dialogRef.current) {
            e.preventDefault()
            last.focus()
          }
        } else if (document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)

    return () => {
      window.cancelAnimationFrame(rafId)
      window.removeEventListener('keydown', handleKeyDown, true)

      const stackIdx = openModalStack.lastIndexOf(modalId)
      if (stackIdx !== -1) openModalStack.splice(stackIdx, 1)

      if (scrollHost) {
        const nextLocks = Math.max(0, Number(scrollHost.dataset.scuModalLocks || 1) - 1)
        if (nextLocks === 0) {
          scrollHost.style.overflowY = scrollHost.dataset.scuPrevOverflowY || ''
          delete scrollHost.dataset.scuModalLocks
          delete scrollHost.dataset.scuPrevOverflowY
        } else {
          scrollHost.dataset.scuModalLocks = String(nextLocks)
        }
      }

      const prevEl = previousFocusRef.current
      if (prevEl && prevEl.isConnected && typeof prevEl.focus === 'function') {
        try {
          prevEl.focus({ preventScroll: true })
        } catch {}
      }
      previousFocusRef.current = null
    }
  }, [open])

  if (!open) return null

  return (
    <div
      ref={backdropRef}
      className="scu-modal-backdrop"
      onMouseDown={(e) => {
        mouseDownOnBackdropRef.current = e.target === e.currentTarget
      }}
      onClick={(e) => {
        if (mouseDownOnBackdropRef.current && e.target === e.currentTarget) {
          onClose?.()
        }
        mouseDownOnBackdropRef.current = false
      }}
    >
      <div
        ref={dialogRef}
        className="scu-modal"
        style={{ maxWidth }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={subtitle ? subtitleId : undefined}
        tabIndex={-1}
      >
        <div className="scu-modal-header">
          <div className="scu-modal-title-group">
            {title && (
              <h3 id={titleId} className="scu-modal-title">
                {title}
              </h3>
            )}
            {subtitle && (
              <div id={subtitleId} className="scu-modal-subtitle">
                {subtitle}
              </div>
            )}
          </div>
          <button
            type="button"
            className="scu-btn scu-btn--ghost scu-btn--sm"
            style={{ padding: '5px' }}
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            <XIcon size={14} />
          </button>
        </div>
        <div className="scu-modal-body">{children}</div>
        {footer && <div className="scu-modal-footer">{footer}</div>}
      </div>
    </div>
  )
}

/**
 * React 渲染异常边界：防止单个子视图异常导致整个 DSH slot 崩溃白屏
 */
export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { hasError: false, error: null, retrySeq: 0 }
    this.handleRetry = this.handleRetry.bind(this)
    this.handleHardReset = this.handleHardReset.bind(this)
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error }
  }

  componentDidCatch(error, errorInfo) {
    try {
      console.error('[SCU-URP] 视图渲染异常已被 ErrorBoundary 捕获:', error, errorInfo)
    } catch {}
  }

  componentDidUpdate(prevProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, error: null })
    }
  }

  handleRetry() {
    this.setState((prev) => ({ hasError: false, error: null, retrySeq: prev.retrySeq + 1 }))
    if (typeof this.props.onReset === 'function') {
      this.props.onReset()
    }
  }

  handleHardReset() {
    try {
      if (this.props.cacheKey) {
        SCU_CACHE.remove(this.props.cacheKey)
      }
    } catch {}
    if (typeof this.props.onHardReset === 'function') {
      this.props.onHardReset()
    }
    this.setState((prev) => ({ hasError: false, error: null, retrySeq: prev.retrySeq + 1 }))
  }

  render() {
    if (this.state.hasError) {
      const errMsg = this.state.error?.message || String(this.state.error || '未知渲染错误')
      const canHardReset = Boolean(this.props.cacheKey || typeof this.props.onHardReset === 'function')
      return (
        <div className="scu-card" style={{ maxWidth: 540, margin: '28px auto', padding: '24px 22px' }} role="alert">
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 'var(--scu-radius-md)',
                background: 'var(--scu-red-soft)',
                color: 'var(--scu-red)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <AlertTriangleIcon size={17} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--scu-text)', marginBottom: 4 }}>
                {this.props.title || '当前视图遇到了意外错误'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', lineHeight: 1.55, marginBottom: 12 }}>
                组件渲染已被安全隔离，不会影响其他模块。你可以尝试重新加载当前视图{canHardReset ? '，或清除本地缓存后恢复' : ''}。
              </div>
              <div
                className="scu-card--flat scu-mono"
                style={{
                  fontSize: 11,
                  color: 'var(--scu-text-sub)',
                  marginBottom: 14,
                  wordBreak: 'break-word',
                  padding: '8px 10px',
                }}
              >
                {errMsg}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="scu-btn scu-btn--primary scu-btn--sm" onClick={this.handleRetry}>
                  <RefreshIcon size={13} />
                  {this.props.retryLabel || '重新加载视图'}
                </button>
                {canHardReset && (
                  <button type="button" className="scu-btn scu-btn--sm" onClick={this.handleHardReset}>
                    清除缓存并恢复
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )
    }
    return <React.Fragment key={this.state.retrySeq}>{this.props.children}</React.Fragment>
  }
}

/**
 * 全局轻提示（Toast）上下文与 Hook
 * 支持在 ToastProvider 外安全降级，所有定时器自动清理无内存泄露
 */
const DEFAULT_TOAST_DURATION = {
  success: 2800,
  info: 2800,
  warning: 3600,
  error: 4500,
}

const MAX_VISIBLE_TOASTS = 4

const FALLBACK_TOAST_CONTEXT = Object.freeze({
  toast: Object.freeze({
    success: () => {},
    error: () => {},
    info: () => {},
    warning: () => {},
    warn: () => {},
    dismiss: () => {},
  }),
})

const ToastContext = createContext(FALLBACK_TOAST_CONTEXT)

export function ToastProvider({ children }) {
  const [items, setItems] = useState([])
  const timersRef = useRef(new Map())

  const clearTimer = useCallback((id) => {
    const timer = timersRef.current.get(id)
    if (timer) {
      clearTimeout(timer)
      timersRef.current.delete(id)
    }
  }, [])

  const dismiss = useCallback(
    (id) => {
      clearTimer(id)
      setItems((prev) => prev.filter((item) => item.id !== id))
    },
    [clearTimer]
  )

  const push = useCallback(
    (type, message, options) => {
      const text = message == null ? '' : String(message).trim()
      if (!text) return null

      const id = ++toastIdSeq
      const rawDuration = typeof options === 'number' ? options : options?.duration
      const duration =
        typeof rawDuration === 'number' && Number.isFinite(rawDuration)
          ? rawDuration
          : DEFAULT_TOAST_DURATION[type] || 3000

      setItems((prev) => {
        const next = [...prev, { id, type, message: text }]
        if (next.length > MAX_VISIBLE_TOASTS) {
          const evicted = next.splice(0, next.length - MAX_VISIBLE_TOASTS)
          evicted.forEach((item) => clearTimer(item.id))
        }
        return next
      })

      if (duration > 0) {
        const timer = setTimeout(() => {
          timersRef.current.delete(id)
          setItems((prev) => prev.filter((item) => item.id !== id))
        }, duration)
        timersRef.current.set(id, timer)
      }

      return id
    },
    [clearTimer]
  )

  useEffect(() => {
    const timers = timersRef.current
    return () => {
      timers.forEach((timer) => clearTimeout(timer))
      timers.clear()
    }
  }, [])

  const contextValue = useMemo(() => {
    const toast = {
      success: (msg, opts) => push('success', msg, opts),
      error: (msg, opts) => push('error', msg, opts),
      info: (msg, opts) => push('info', msg, opts),
      warning: (msg, opts) => push('warning', msg, opts),
      warn: (msg, opts) => push('warning', msg, opts),
      dismiss,
    }
    return { toast }
  }, [push, dismiss])

  const renderToastIcon = (type) => {
    if (type === 'success') return <CheckCircleIcon size={15} />
    if (type === 'error' || type === 'warning') return <AlertTriangleIcon size={15} />
    return <InfoIcon size={15} />
  }

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      {items.length > 0 && (
        <div className="scu-toast-stack" role="status" aria-live="polite" aria-atomic="false">
          {items.map((item) => (
            <div
              key={item.id}
              className={`scu-toast scu-toast--${item.type}`}
              role={item.type === 'error' ? 'alert' : 'status'}
            >
              <span className="scu-toast-icon">{renderToastIcon(item.type)}</span>
              <span className="scu-toast-text">{item.message}</span>
              <button
                type="button"
                className="scu-toast-close"
                onClick={() => dismiss(item.id)}
                aria-label="关闭提示"
              >
                <XIcon size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </ToastContext.Provider>
  )
}

export function useToast() {
  return useContext(ToastContext) || FALLBACK_TOAST_CONTEXT
}

export function SkeletonCards({ count = 4, height = 96 }) {
  return (
    <div className="scu-kpi-grid" aria-busy="true" aria-label="内容加载中">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="scu-skeleton" style={{ height }} />
      ))}
    </div>
  )
}

export function ErrorBanner({ message, onRetry }) {
  if (!message) return null
  return (
    <div className="scu-alert scu-alert--error" role="alert">
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <AlertTriangleIcon size={15} />
        <span style={{ wordBreak: 'break-word' }}>{message}</span>
      </span>
      {onRetry && (
        <button type="button" className="scu-btn scu-btn--danger scu-btn--sm" onClick={onRetry}>
          <RefreshIcon size={12} /> 重试
        </button>
      )}
    </div>
  )
}

export function EmptyState({ icon, title, subtitle, action }) {
  return (
    <div className="scu-card scu-empty">
      {icon && <div className="scu-empty-icon">{icon}</div>}
      <div className="scu-empty-title">{title}</div>
      {subtitle && <div className="scu-empty-sub">{subtitle}</div>}
      {action}
    </div>
  )
}
