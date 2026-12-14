import React from 'react'
import { ScuMainView } from '../../src/client/index.jsx'
import { ScuIcon } from '../../src/client/icons.jsx'

export const DSH_THEME_CSS = `
.dsh-frame {
  /* 浅色主题 —— 贴近 DeepSeek Harness 克制极简中性灰阶 Token */
  --dsw-alias-bg-base: #ffffff;
  --dsw-alias-bg-layer-1: #f9fafb;
  --dsw-alias-bg-layer-2: #ffffff;
  --dsw-alias-bg-layer-3: #ffffff;
  --dsw-alias-settings-card-fill: #fafafa;
  --dsw-alias-bg-module-platform: rgba(17, 24, 39, 0.045);
  --dsw-alias-interactive-bg-hover: rgba(17, 24, 39, 0.055);
  --dsw-alias-interactive-bg-active: rgba(17, 24, 39, 0.09);
  --dsw-specific-input-major: #ffffff;
  --dsw-specific-selector: #ffffff;
  --dsw-specific-menu: #ffffff;
  --dsw-alias-tooltip-bg: #18181b;
  --dsw-alias-bg-mask-1: rgba(0, 0, 0, 0.42);
  --dsw-alias-bg-skeleton: rgba(17, 24, 39, 0.08);

  --dsw-alias-border-l1: rgba(17, 24, 39, 0.075);
  --dsw-alias-border-l2: rgba(17, 24, 39, 0.11);
  --dsw-alias-border-l3: rgba(17, 24, 39, 0.15);
  --dsw-alias-border-l4: rgba(17, 24, 39, 0.22);
  --dsw-alias-settings-card-stroke: rgba(17, 24, 39, 0.10);

  --dsw-alias-label-primary: #111827;
  --dsw-alias-label-secondary: #6b7280;
  --dsw-alias-label-tertiary: #9ca3af;
  --dsw-alias-label-primary-foreground: #ffffff;

  --dsw-alias-button-primary-fill: #111827;
  --dsw-alias-button-primary-hover: #1f2937;
  --dsw-alias-button-elevated-fill: #ffffff;
  --dsw-alias-button-info-fill: #2563eb;
  --dsw-alias-button-info-hover: #1d4ed8;
  --dsw-alias-link: #2563eb;

  --dsw-alias-brand-primary: #4d6bfe;
  --dsw-alias-state-business-primary: #2563eb;
  --dsw-alias-state-business-tertiary: rgba(37, 99, 235, 0.09);
  --dsw-alias-state-success-primary: #10b981;
  --dsw-alias-state-success-tertiary: rgba(16, 185, 129, 0.10);
  --dsw-alias-state-warn-primary: #f59e0b;
  --dsw-alias-state-warn-label: #d97706;
  --dsw-alias-state-warn-tertiary: rgba(245, 158, 11, 0.11);
  --dsw-alias-state-error-primary: #ef4444;
  --dsw-alias-state-idle-primary: #9ca3af;

  --dsw-shadow-lv1: 0 1px 2px rgba(0, 0, 0, 0.04);
  --dsw-shadow-lv2: 0 4px 12px rgba(0, 0, 0, 0.07);
  --dsw-shadow-lv3: 0 12px 28px rgba(0, 0, 0, 0.12);

  --dsh-sidebar-bg: #f7f7f8;
  --dsh-sidebar-item-active: rgba(17, 24, 39, 0.075);
  --dsh-chat-user-bg: #f3f4f6;
  --dsh-chat-user-fg: #111827;
  --dsh-tool-bg: #f9fafb;
  --dsh-frame-border: rgba(17, 24, 39, 0.12);
}

.dsh-frame.is-dark {
  /* 深色主题 —— 贴近 DeepSeek Harness 官方中性暗灰 Token */
  --dsw-alias-bg-base: #18181b;
  --dsw-alias-bg-layer-1: #1f1f23;
  --dsw-alias-bg-layer-2: #242429;
  --dsw-alias-bg-layer-3: #2a2a30;
  --dsw-alias-settings-card-fill: #1f1f23;
  --dsw-alias-bg-module-platform: rgba(255, 255, 255, 0.055);
  --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.075);
  --dsw-alias-interactive-bg-active: rgba(255, 255, 255, 0.12);
  --dsw-specific-input-major: #1f1f23;
  --dsw-specific-selector: #242429;
  --dsw-specific-menu: #2a2a30;
  --dsw-alias-tooltip-bg: #2e2e36;
  --dsw-alias-bg-mask-1: rgba(0, 0, 0, 0.62);
  --dsw-alias-bg-skeleton: rgba(255, 255, 255, 0.08);

  --dsw-alias-border-l1: rgba(255, 255, 255, 0.07);
  --dsw-alias-border-l2: rgba(255, 255, 255, 0.105);
  --dsw-alias-border-l3: rgba(255, 255, 255, 0.15);
  --dsw-alias-border-l4: rgba(255, 255, 255, 0.22);
  --dsw-alias-settings-card-stroke: rgba(255, 255, 255, 0.095);

  --dsw-alias-label-primary: #f4f4f5;
  --dsw-alias-label-secondary: #a1a1aa;
  --dsw-alias-label-tertiary: #71717a;
  --dsw-alias-label-primary-foreground: #18181b;

  --dsw-alias-button-primary-fill: #f4f4f5;
  --dsw-alias-button-primary-hover: #ffffff;
  --dsw-alias-button-elevated-fill: #27272d;
  --dsw-alias-button-info-fill: #3b82f6;
  --dsw-alias-button-info-hover: #60a5fa;
  --dsw-alias-link: #60a5fa;

  --dsw-alias-brand-primary: #60a5fa;
  --dsw-alias-state-business-primary: #60a5fa;
  --dsw-alias-state-business-tertiary: rgba(96, 165, 250, 0.14);
  --dsw-alias-state-success-primary: #34d399;
  --dsw-alias-state-success-tertiary: rgba(52, 211, 153, 0.14);
  --dsw-alias-state-warn-primary: #fbbf24;
  --dsw-alias-state-warn-label: #fbbf24;
  --dsw-alias-state-warn-tertiary: rgba(251, 191, 36, 0.14);
  --dsw-alias-state-error-primary: #f87171;
  --dsw-alias-state-idle-primary: #71717a;

  --dsw-shadow-lv1: 0 1px 3px rgba(0, 0, 0, 0.24);
  --dsw-shadow-lv2: 0 6px 18px rgba(0, 0, 0, 0.34);
  --dsw-shadow-lv3: 0 18px 42px rgba(0, 0, 0, 0.50);

  --dsh-sidebar-bg: #121215;
  --dsh-sidebar-item-active: rgba(255, 255, 255, 0.09);
  --dsh-chat-user-bg: #27272c;
  --dsh-chat-user-fg: #f4f4f5;
  --dsh-tool-bg: #1f1f24;
  --dsh-frame-border: rgba(255, 255, 255, 0.11);
}

.dsh-frame {
  width: 1560px;
  height: 896px;
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  flex-direction: row;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsh-frame-border);
  box-shadow:
    0 30px 75px rgba(15, 23, 42, 0.22),
    0 8px 22px rgba(15, 23, 42, 0.10);
  transition: background 0.35s ease, color 0.35s ease, border-color 0.35s ease;
}

/* 贴近真实桌面端可展开左侧工作区栏 (224px) */
.dsh-sidebar {
  width: 224px;
  background: var(--dsh-sidebar-bg);
  border-right: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 12px 10px 12px;
  flex-shrink: 0;
  transition: background 0.35s ease, border-color 0.35s ease;
}

.dsh-sidebar-top {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dsh-win-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 6px 4px;
}

.dsh-traffic {
  display: flex;
  align-items: center;
  gap: 7px;
}

.dsh-traffic span {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  display: inline-block;
}

.dsh-new-chat-btn {
  width: 100%;
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  font-weight: 550;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 10px;
  cursor: pointer;
  box-shadow: var(--dsw-shadow-lv1);
}

.dsh-sidebar-section-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-tertiary);
  padding: 4px 8px 2px;
  letter-spacing: 0.02em;
}

.dsh-panel-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.dsh-panel-item {
  position: relative;
  width: 100%;
  height: 35px;
  border-radius: 8px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 0 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.16s ease, color 0.16s ease;
}

.dsh-panel-item:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.dsh-panel-item.is-active {
  background: var(--dsh-sidebar-item-active);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}

.dsh-thread-item {
  width: 100%;
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dsh-thread-item.is-current {
  background: var(--dsh-sidebar-item-active);
  color: var(--dsw-alias-label-primary);
  font-weight: 550;
}

.dsh-sidebar-footer {
  border-top: 1px solid var(--dsw-alias-border-l1);
  padding-top: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.dsh-footer-icon-btn {
  height: 32px;
  padding: 0 9px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.16s ease, color 0.16s ease;
}

.dsh-footer-icon-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}

.dsh-main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  position: relative;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base);
  transition: background 0.35s ease;
}

/* 覆盖插件容器内边距 */
.dsh-main .scu-root {
  padding: 16px 26px 28px !important;
  height: 100%;
  overflow-y: auto;
}

/* 对话 Agent 界面（极简桌面端风格） */
.dsh-chat-pane {
  flex: 1;
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--dsw-alias-bg-base);
  transition: background 0.35s ease;
}

.dsh-chat-header {
  height: 48px;
  padding: 0 22px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
}

.dsh-chat-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 24px 96px 18px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.dsh-msg-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dsh-msg-user {
  align-self: flex-end;
  max-width: 74%;
  padding: 10px 16px;
  border-radius: 14px;
  background: var(--dsh-chat-user-bg);
  color: var(--dsh-chat-user-fg);
  border: 1px solid var(--dsw-alias-border-l1);
  font-size: 14.2px;
  font-weight: 500;
  line-height: 1.55;
}

.dsh-msg-ai-wrap {
  align-self: flex-start;
  width: 100%;
  max-width: 820px;
  display: flex;
  gap: 12px;
  align-items: flex-start;
}

.dsh-ai-avatar {
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-brand-primary);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  font-size: 11px;
  flex-shrink: 0;
  margin-top: 2px;
}

.dsh-ai-content {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

/* 极简紧凑工具调用折叠行 */
.dsh-tool-card {
  background: var(--dsh-tool-bg);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 8px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.dsh-ai-bubble {
  padding: 4px 2px;
  font-size: 14px;
  line-height: 1.65;
  color: var(--dsw-alias-label-primary);
}

.dsh-chat-composer {
  padding: 12px 96px 18px;
  flex-shrink: 0;
}

.dsh-composer-card {
  border-radius: 14px;
  background: var(--dsw-specific-input-major);
  border: 1px solid var(--dsw-alias-border-l3);
  box-shadow: var(--dsw-shadow-lv2);
  padding: 12px 14px 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: border-color 0.2s ease, box-shadow 0.2s ease;
}

.dsh-composer-card.is-focused {
  border-color: var(--dsw-alias-state-business-primary);
  box-shadow: 0 0 0 3px var(--dsw-alias-state-business-tertiary), var(--dsw-shadow-lv2);
}

.dsh-composer-dock {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  padding: 6px 4px 0;
}
`

function ChatIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  )
}

function PuzzleIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19.439 7.85c-.049.322.059.648.289.878l1.568 1.568c.47.47.706 1.087.706 1.704s-.235 1.233-.706 1.704l-1.611 1.611a.98.98 0 0 1-.837.276c-.47-.07-.802-.48-.968-.925a2.501 2.501 0 1 0-3.214 3.214c.446.166.855.497.925.968a.979.979 0 0 1-.276.837l-1.61 1.61a2.404 2.404 0 0 1-1.705.707 2.402 2.402 0 0 1-1.704-.706l-1.568-1.568a1.026 1.026 0 0 0-.877-.29c-.493.074-.84.504-1.02.968a2.5 2.5 0 1 1-3.237-3.237c.464-.18.894-.527.967-1.02a1.026 1.026 0 0 0-.289-.877l-1.568-1.568A2.402 2.402 0 0 1 1.998 12c0-.617.236-1.234.706-1.704L4.315 8.685a.98.98 0 0 1 .837-.276c.47.07.802.48.968.925a2.501 2.501 0 1 0 3.214-3.214c-.446-.166-.855-.497-.925-.968a.979.979 0 0 1 .276-.837l1.61-1.61a2.404 2.404 0 0 1 1.705-.707 2.402 2.402 0 0 1 1.704.706l1.568 1.568c.23.23.556.338.877.29.493-.074.84-.504 1.02-.968a2.5 2.5 0 1 1 3.237 3.237c-.464.18-.894.527-.967 1.02Z" />
    </svg>
  )
}

function PlusSmallIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  )
}

function SunMoonIcon({ dark, size = 15 }) {
  if (dark) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
      </svg>
    )
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  )
}

function ToolIcon({ size = 13 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="16 18 22 12 16 6" />
      <polyline points="8 6 2 12 8 18" />
    </svg>
  )
}

function ArrowUpIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="19" x2="12" y2="5" />
      <polyline points="5 12 12 5 19 12" />
    </svg>
  )
}

function AgentChatView({ chatState }) {
  const { messages = [], inputText = '', inputFocused = false, scrollRef } = chatState || {}

  return (
    <div className="dsh-chat-pane">
      {/* conversation.session.header */}
      <div className="dsh-chat-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>川大教务助手会话</span>
          <span
            style={{
              fontSize: 11.5,
              padding: '2px 8px',
              borderRadius: 6,
              background: 'var(--dsw-alias-bg-module-platform)',
              color: 'var(--dsw-alias-label-secondary)',
              fontWeight: 500,
            }}
          >
            dsh-plugin-scu-urp · 20 Tools
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-state-success-primary)' }} />
            本地桥接服务已连接
          </span>
        </div>
      </div>

      <div className="dsh-chat-scroll" ref={scrollRef}>
        {messages.map((msg) => (
          <div key={msg.id} className="dsh-msg-row">
            {msg.role === 'user' ? (
              <div className="dsh-msg-user">{msg.text}</div>
            ) : (
              <div className="dsh-msg-ai-wrap">
                <div className="dsh-ai-avatar">DS</div>
                <div className="dsh-ai-content">
                  {msg.toolCall && (
                    <div className="dsh-tool-card" data-promo-id={`tool-${msg.id}`}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <span style={{ color: 'var(--dsw-alias-label-secondary)', display: 'inline-flex' }}>
                          <ToolIcon size={13} />
                        </span>
                        <span style={{ fontSize: 12.2, color: 'var(--dsw-alias-label-secondary)' }}>工具调用</span>
                        <code
                          style={{
                            fontSize: 12,
                            padding: '1px 6px',
                            borderRadius: 5,
                            background: 'var(--dsw-alias-bg-module-platform)',
                            color: 'var(--dsw-alias-label-primary)',
                            fontWeight: 600,
                          }}
                        >
                          {msg.toolCall.name}
                        </code>
                        {msg.toolCall.argsText && (
                          <span
                            style={{
                              fontSize: 11.5,
                              color: 'var(--dsw-alias-label-tertiary)',
                              fontFamily: 'ui-monospace, monospace',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {msg.toolCall.argsText}
                          </span>
                        )}
                      </div>
                      <span
                        style={{
                          fontSize: 11.5,
                          fontWeight: 600,
                          flexShrink: 0,
                          color: msg.toolCall.done
                            ? 'var(--dsw-alias-state-success-primary)'
                            : 'var(--dsw-alias-state-warn-primary)',
                        }}
                      >
                        {msg.toolCall.done ? `✓ ${msg.toolCall.durationMs}ms` : '执行中...'}
                      </span>
                    </div>
                  )}

                  {msg.card && (
                    <div className="dsh-ai-bubble" data-promo-id={`reply-${msg.id}`}>
                      {msg.card}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* 极简悬浮 Composer 卡片 + composer.dock */}
      <div className="dsh-chat-composer">
        <div
          className={`dsh-composer-card ${inputFocused ? 'is-focused' : ''}`}
          data-promo-id="chat-input"
        >
          <div
            style={{
              minHeight: 28,
              fontSize: 14.5,
              color: inputText ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)',
              display: 'flex',
              alignItems: 'center',
            }}
          >
            <span>{inputText || '输入消息，直接调用川大教务与校园微服务工具...'}</span>
            {inputFocused && (
              <span
                style={{
                  display: 'inline-block',
                  width: 2,
                  height: 18,
                  marginLeft: 2,
                  background: 'var(--dsw-alias-state-business-primary)',
                }}
              />
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span
                style={{
                  padding: '3px 9px',
                  borderRadius: 7,
                  fontSize: 11.5,
                  fontWeight: 550,
                  background: 'var(--dsw-alias-bg-module-platform)',
                  color: 'var(--dsw-alias-label-secondary)',
                }}
              >
                DeepSeek Harness Agent
              </span>
              <span
                style={{
                  padding: '3px 9px',
                  borderRadius: 7,
                  fontSize: 11.5,
                  fontWeight: 550,
                  background: 'var(--dsw-alias-state-business-tertiary)',
                  color: 'var(--dsw-alias-state-business-primary)',
                }}
              >
                SCU 插件已启用
              </span>
            </div>
            <button
              type="button"
              data-promo-id="chat-send"
              style={{
                width: 30,
                height: 30,
                borderRadius: '50%',
                border: 'none',
                background: inputText ? 'var(--dsw-alias-button-primary-fill)' : 'var(--dsw-alias-bg-module-platform)',
                color: inputText ? 'var(--dsw-alias-label-primary-foreground)' : 'var(--dsw-alias-label-tertiary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                cursor: 'pointer',
              }}
            >
              <ArrowUpIcon size={15} />
            </button>
          </div>
        </div>
        <div className="dsh-composer-dock">
          <span>Slot: conversation.composer.dock · 已挂载 20 个川大教务/微服务工具</span>
          <span>宿主界面为演示模拟，请以官方版本为准</span>
        </div>
      </div>
    </div>
  )
}

export function DshShell({ theme = 'light', activeApp = 'scu', onSelectApp, onToggleTheme, chatState, hasTodoBadge = false }) {
  const isDark = theme === 'dark'

  return (
    <div className={`dsh-frame ${isDark ? 'is-dark' : ''}`} data-promo-id="dsh-window">
      <style>{DSH_THEME_CSS}</style>

      {/* 贴近真实 DSH 结构的左侧可展开侧栏 */}
      <aside className="dsh-sidebar">
        <div className="dsh-sidebar-top">
          <div className="dsh-win-bar">
            <div className="dsh-traffic">
              <span style={{ background: '#ff5f57' }} />
              <span style={{ background: '#febc2e' }} />
              <span style={{ background: '#28c840' }} />
            </div>
            <span style={{ fontSize: 12, fontWeight: 650, color: 'var(--dsw-alias-label-secondary)' }}>
              DeepSeek Harness
            </span>
          </div>

          <button type="button" className="dsh-new-chat-btn" onClick={() => onSelectApp?.('chat')}>
            <span>新建会话</span>
            <PlusSmallIcon size={14} />
          </button>

          {/* sidebar.panellist 全局面板入口 */}
          <div>
            <div className="dsh-sidebar-section-title">工作台面板</div>
            <div className="dsh-panel-list">
              <button
                type="button"
                data-promo-id="nav-chat"
                className={`dsh-panel-item ${activeApp === 'chat' ? 'is-active' : ''}`}
                onClick={() => onSelectApp?.('chat')}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9 }}>
                  <ChatIcon size={15} />
                  <span>AI 对话</span>
                </span>
              </button>

              <button
                type="button"
                data-promo-id="nav-scu"
                className={`dsh-panel-item ${activeApp === 'scu' ? 'is-active' : ''}`}
                onClick={() => onSelectApp?.('scu')}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9 }}>
                  <ScuIcon size={16} />
                  <span>川大教务处</span>
                </span>
                {hasTodoBadge && activeApp !== 'scu' ? (
                  <span
                    style={{
                      padding: '1px 6px',
                      borderRadius: 999,
                      fontSize: 10.5,
                      fontWeight: 700,
                      background: 'var(--dsw-alias-state-warn-tertiary)',
                      color: 'var(--dsw-alias-state-warn-label)',
                    }}
                  >
                    1新待办
                  </span>
                ) : (
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'var(--dsw-alias-state-success-primary)',
                    }}
                  />
                )}
              </button>

              <div className="dsh-panel-item" style={{ opacity: 0.65, cursor: 'default' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9 }}>
                  <PuzzleIcon size={15} />
                  <span>扩展与插件</span>
                </span>
              </div>
            </div>
          </div>

          {/* 最近会话列表（还原真实 DSH 侧栏层次） */}
          <div style={{ marginTop: 4 }}>
            <div className="dsh-sidebar-section-title">最近会话</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <div className={`dsh-thread-item ${activeApp === 'chat' ? 'is-current' : ''}`}>
                川大保研 GPA 与随堂待办
              </div>
              <div className="dsh-thread-item">QQ 机器人早八与考试提醒</div>
              <div className="dsh-thread-item">江安一教空闲自习室查询</div>
              <div className="dsh-thread-item">宿舍电费与校园卡账单分析</div>
            </div>
          </div>
        </div>

        {/* sidebar.footer.action */}
        <div className="dsh-sidebar-footer">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 4 }}>
            <div
              style={{
                width: 26,
                height: 26,
                borderRadius: '50%',
                background: 'var(--dsw-alias-button-primary-fill)',
                color: 'var(--dsw-alias-label-primary-foreground)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 11.5,
                fontWeight: 700,
              }}
            >
              林
            </div>
            <span style={{ fontSize: 12.5, fontWeight: 550 }}>林星遥</span>
          </div>

          <button
            type="button"
            data-promo-id="btn-theme"
            className="dsh-footer-icon-btn"
            onClick={() => onToggleTheme?.()}
            title="切换浅色/深色主题"
          >
            <SunMoonIcon dark={isDark} size={15} />
            <span>{isDark ? '浅色' : '深色'}</span>
          </button>
        </div>
      </aside>

      {/* 主内容区：真实插件 UI 常驻保活 + Agent 对话层 */}
      <div className="dsh-main">
        <div
          style={{
            display: activeApp === 'scu' ? 'flex' : 'none',
            flex: 1,
            minWidth: 0,
            minHeight: 0,
          }}
          data-promo-id="scu-plugin-container"
        >
          <ScuMainView />
        </div>

        {activeApp === 'chat' && <AgentChatView chatState={chatState} />}
      </div>
    </div>
  )
}
