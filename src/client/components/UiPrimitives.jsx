import React, { useEffect } from 'react'
import { XIcon, RefreshIcon } from '../icons.jsx'

export function Modal({ open, onClose, title, maxWidth = 520, children }) {
  useEffect(() => {
    if (!open) return
    const handleKey = (e) => {
      if (e.key === 'Escape') onClose?.()
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="scu-modal-backdrop"
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.()
      }}
    >
      <div className="scu-modal" style={{ maxWidth }}>
        <div className="scu-modal-header">
          <h3 className="scu-modal-title">{title}</h3>
          <button
            type="button"
            className="scu-btn"
            style={{ padding: '4px 7px' }}
            onClick={onClose}
            aria-label="关闭"
          >
            <XIcon size={14} />
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

export function SkeletonCards({ count = 4, height = 96 }) {
  return (
    <div className="scu-kpi-grid">
      {Array.from({ length: count }).map((_, idx) => (
        <div key={idx} className="scu-skeleton" style={{ height }} />
      ))}
    </div>
  )
}

export function ErrorBanner({ message, onRetry }) {
  if (!message) return null
  return (
    <div className="scu-alert scu-alert--error">
      <span>{message}</span>
      {onRetry && (
        <button type="button" className="scu-btn scu-btn--danger" onClick={onRetry}>
          <RefreshIcon size={12} /> 重试
        </button>
      )}
    </div>
  )
}

export function EmptyState({ icon, title, subtitle, action }) {
  return (
    <div className="scu-card" style={{ textAlign: 'center', padding: '48px 20px' }}>
      {icon && (
        <div style={{ marginBottom: 10, color: 'var(--scu-text-sub)' }}>
          {icon}
        </div>
      )}
      <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>{title}</div>
      {subtitle && <div style={{ fontSize: 12, color: 'var(--scu-text-sub)', marginBottom: 14 }}>{subtitle}</div>}
      {action}
    </div>
  )
}
