export const SCU_CSS_TEXT = `
.scu-root {
  --scu-bg: var(--dsw-alias-bg, transparent);
  --scu-surface: var(--dsw-alias-bg-card, rgba(127, 127, 127, 0.04));
  --scu-surface-elevated: var(--dsw-alias-bg-panel, var(--dsw-alias-bg-card, rgba(127, 127, 127, 0.06)));
  --scu-surface-sub: var(--dsw-alias-bg-sub, rgba(127, 127, 127, 0.07));
  --scu-surface-hover: var(--dsw-alias-bg-hover, rgba(127, 127, 127, 0.11));
  --scu-border: var(--dsw-alias-border, rgba(127, 127, 127, 0.16));
  --scu-border-strong: rgba(127, 127, 127, 0.28);
  --scu-text: var(--dsw-alias-text, var(--dsw-alias-label-primary, inherit));
  --scu-text-sub: var(--dsw-alias-text-sub, var(--dsw-alias-label-secondary, #71717a));
  --scu-accent: #2563eb;
  --scu-green: #10b981;
  --scu-amber: #f59e0b;
  --scu-red: #ef4444;
  --scu-radius-lg: 12px;
  --scu-radius-md: 8px;
  --scu-radius-sm: 6px;

  flex: 1;
  height: 100%;
  overflow-y: auto;
  background: var(--scu-bg);
  color: var(--scu-text);
  padding: 24px 32px 48px;
  box-sizing: border-box;
  font-family: inherit;
}

@media (max-width: 768px) {
  .scu-root {
    padding: 16px;
  }
}

.scu-shell {
  max-width: 1180px;
  margin: 0 auto;
}

.scu-num {
  font-variant-numeric: tabular-nums;
}

/* 顶部工作区头栏 */
.scu-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--scu-border);
  margin-bottom: 18px;
}

.scu-brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.scu-brand-mark {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border);
}

.scu-title {
  margin: 0;
  font-size: 19px;
  font-weight: 650;
  letter-spacing: -0.01em;
}

.scu-subtitle {
  font-size: 12px;
  color: var(--scu-text-sub);
  margin-top: 2px;
}

.scu-header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.scu-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 12px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border);
  color: var(--scu-text);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.scu-status-pill:hover {
  background: var(--scu-surface-hover);
  border-color: var(--scu-border-strong);
}

.scu-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #a1a1aa;
  flex-shrink: 0;
}

.scu-dot.is-online {
  background: var(--scu-green);
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.18);
}

.scu-dot.is-booting {
  background: var(--scu-amber);
  animation: scuPulse 1.4s ease-in-out infinite;
}

/* 导航栏 */
.scu-nav {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border);
  border-radius: 10px;
  margin-bottom: 22px;
  overflow-x: auto;
  scrollbar-width: none;
}

.scu-nav::-webkit-scrollbar {
  display: none;
}

.scu-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--scu-text-sub);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;
}

.scu-nav-btn:hover {
  color: var(--scu-text);
  background: var(--scu-surface-hover);
}

.scu-nav-btn.is-active {
  color: var(--scu-text);
  font-weight: 600;
  background: var(--scu-surface-elevated);
  border-color: var(--scu-border);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.06);
}

.scu-nav-divider {
  width: 1px;
  height: 18px;
  background: var(--scu-border);
  margin: 0 4px;
  flex-shrink: 0;
}

/* 内容入场动效 */
@keyframes scuFadeIn {
  from { opacity: 0; transform: translateY(5px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes scuPulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

@keyframes scuSpin {
  to { transform: rotate(360deg); }
}

@keyframes scuShimmer {
  0% { background-position: -200% 0; }
  100% { background-position: 200% 0; }
}

.scu-fade-in {
  animation: scuFadeIn 0.2s cubic-bezier(0.16, 1, 0.3, 1);
}

.scu-spin {
  animation: scuSpin 0.9s linear infinite;
}

/* 卡片与栅格 */
.scu-card {
  background: var(--scu-surface);
  border: 1px solid var(--scu-border);
  border-radius: var(--scu-radius-lg);
  padding: 16px 18px;
  box-sizing: border-box;
}

.scu-card--interactive {
  cursor: pointer;
  transition: transform 0.18s cubic-bezier(0.16, 1, 0.3, 1),
              border-color 0.18s ease,
              box-shadow 0.18s ease,
              background 0.18s ease;
}

.scu-card--interactive:hover {
  transform: translateY(-2px);
  border-color: var(--scu-border-strong);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.06);
}

.scu-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 16px;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border);
  border-radius: var(--scu-radius-lg);
  margin-bottom: 16px;
}

.scu-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 12px;
  margin-bottom: 18px;
}

.scu-kpi-card {
  background: var(--scu-surface);
  border: 1px solid var(--scu-border);
  border-radius: var(--scu-radius-lg);
  padding: 15px 18px;
}

.scu-kpi-label {
  font-size: 12px;
  color: var(--scu-text-sub);
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.scu-kpi-value {
  font-size: 24px;
  font-weight: 700;
  line-height: 1.2;
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
}

.scu-kpi-sub {
  font-size: 11px;
  color: var(--scu-text-sub);
  margin-top: 5px;
}

/* 按钮体系 */
.scu-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 13px;
  border-radius: var(--scu-radius-md);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--scu-border);
  background: var(--scu-surface-sub);
  color: var(--scu-text);
  transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
  white-space: nowrap;
}

.scu-btn:hover:not(:disabled) {
  background: var(--scu-surface-hover);
  border-color: var(--scu-border-strong);
}

.scu-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.scu-btn--primary {
  background: var(--scu-text);
  color: var(--dsw-alias-bg, #ffffff);
  border-color: transparent;
  font-weight: 600;
  padding: 8px 16px;
  font-size: 13px;
}

.scu-btn--primary:hover:not(:disabled) {
  opacity: 0.88;
  background: var(--scu-text);
}

.scu-btn--danger {
  color: var(--scu-red);
  border-color: rgba(239, 68, 68, 0.25);
  background: rgba(239, 68, 68, 0.06);
}

.scu-btn--danger:hover:not(:disabled) {
  background: rgba(239, 68, 68, 0.12);
}

.scu-btn--accent {
  background: var(--scu-accent);
  color: #ffffff;
  border-color: transparent;
  font-weight: 600;
}

.scu-btn--accent:hover:not(:disabled) {
  opacity: 0.9;
  background: var(--scu-accent);
}

/* 分段选择器 */
.scu-seg {
  display: inline-flex;
  align-items: center;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border);
  border-radius: var(--scu-radius-md);
  padding: 2px;
  gap: 2px;
}

.scu-seg-btn {
  padding: 5px 11px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--scu-text-sub);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.15s ease;
}

.scu-seg-btn.is-active {
  background: var(--scu-surface-elevated);
  color: var(--scu-text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

/* 表单输入 */
.scu-input, .scu-select {
  width: 100%;
  background: var(--dsw-alias-bg-input, var(--scu-surface-sub));
  border: 1px solid var(--scu-border);
  color: var(--scu-text);
  padding: 8px 12px;
  border-radius: var(--scu-radius-md);
  font-size: 13px;
  outline: none;
  box-sizing: border-box;
  transition: border-color 0.15s ease;
}

.scu-input:focus, .scu-select:focus {
  border-color: var(--scu-accent);
}

/* 徽章 */
.scu-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border);
  color: var(--scu-text-sub);
  white-space: nowrap;
}

.scu-badge--green {
  background: rgba(16, 185, 129, 0.1);
  border-color: rgba(16, 185, 129, 0.25);
  color: var(--scu-green);
}

.scu-badge--blue {
  background: rgba(37, 99, 235, 0.1);
  border-color: rgba(37, 99, 235, 0.25);
  color: var(--scu-accent);
}

.scu-badge--amber {
  background: rgba(245, 158, 11, 0.1);
  border-color: rgba(245, 158, 11, 0.25);
  color: var(--scu-amber);
}

.scu-badge--red {
  background: rgba(239, 68, 68, 0.1);
  border-color: rgba(239, 68, 68, 0.25);
  color: var(--scu-red);
}

/* 弹窗 */
.scu-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.scu-modal {
  width: 100%;
  max-width: 520px;
  max-height: 86vh;
  overflow-y: auto;
  background: var(--dsw-alias-bg-panel, var(--dsw-alias-bg, #18181b));
  color: var(--scu-text);
  border: 1px solid var(--scu-border-strong);
  border-radius: 14px;
  padding: 20px 22px;
  box-shadow: 0 20px 45px rgba(0, 0, 0, 0.25);
  animation: scuFadeIn 0.18s ease-out;
}

.scu-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.scu-modal-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}

/* 表格 */
.scu-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--scu-border);
  border-radius: var(--scu-radius-lg);
  background: var(--scu-surface);
}

.scu-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.scu-table th {
  text-align: left;
  padding: 10px 14px;
  font-size: 12px;
  font-weight: 600;
  color: var(--scu-text-sub);
  background: var(--scu-surface-sub);
  border-bottom: 1px solid var(--scu-border);
}

.scu-table td {
  padding: 10px 14px;
  border-bottom: 1px solid var(--scu-border);
}

.scu-table tr:last-child td {
  border-bottom: none;
}

.scu-table tr:hover td {
  background: var(--scu-surface-hover);
}

/* 骨架屏 */
.scu-skeleton {
  border-radius: 8px;
  background: linear-gradient(
    90deg,
    var(--scu-surface-sub) 25%,
    var(--scu-surface-hover) 50%,
    var(--scu-surface-sub) 75%
  );
  background-size: 200% 100%;
  animation: scuShimmer 1.4s infinite;
}

/* 提示横幅 */
.scu-alert {
  padding: 10px 14px;
  border-radius: var(--scu-radius-md);
  font-size: 13px;
  margin-bottom: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.scu-alert--error {
  background: rgba(239, 68, 68, 0.08);
  border: 1px solid rgba(239, 68, 68, 0.25);
  color: var(--scu-red);
}

.scu-alert--success {
  background: rgba(16, 185, 129, 0.08);
  border: 1px solid rgba(16, 185, 129, 0.25);
  color: var(--scu-green);
}

.scu-alert--info {
  background: rgba(37, 99, 235, 0.08);
  border: 1px solid rgba(37, 99, 235, 0.25);
  color: var(--scu-accent);
}

/* 课表周历网格 */
.scu-schedule-grid {
  display: grid;
  grid-template-columns: 58px repeat(7, minmax(110px, 1fr));
  border: 1px solid var(--scu-border);
  border-radius: var(--scu-radius-lg);
  overflow: hidden;
  background: var(--scu-surface);
}

.scu-schedule-wrap {
  overflow-x: auto;
}

.scu-schedule-cell {
  border-right: 1px solid var(--scu-border);
  border-bottom: 1px solid var(--scu-border);
  padding: 4px;
  min-height: 48px;
  box-sizing: border-box;
}

.scu-course-block {
  border-radius: 7px;
  padding: 6px 7px;
  font-size: 11px;
  line-height: 1.35;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  transition: transform 0.14s ease, filter 0.14s ease;
  overflow: hidden;
}

.scu-course-block:hover {
  transform: scale(1.015);
  filter: brightness(1.05);
}
`
