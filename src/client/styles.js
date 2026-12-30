export const SCU_CSS_TEXT = `
/* ==========================================================================
   SCU URP 工作台设计系统 —— 100% 映射 DeepSeek Harness (DSH) 官方主题 Token
   严格遵循浅/深双主题原生融合，零伪造变量、零强品牌色覆盖
   ========================================================================== */

.scu-root {
  /* 画布与表面层级 */
  --scu-bg: var(--dsw-alias-bg-base, #ffffff);
  --scu-surface: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1, #fafafa));
  --scu-surface-layer: var(--dsw-alias-bg-layer-1, #f8f9fa);
  --scu-surface-elevated: var(--dsw-alias-bg-layer-2, #ffffff);
  --scu-surface-popover: var(--dsw-alias-bg-layer-3, #ffffff);
  --scu-surface-sub: var(--dsw-alias-bg-module-platform, rgba(127, 127, 127, 0.06));
  --scu-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.08));
  --scu-surface-active: var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.13));
  --scu-surface-input: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1, #ffffff));
  --scu-surface-selector: var(--dsw-specific-selector, var(--dsw-alias-bg-layer-1, #ffffff));
  --scu-menu-bg: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-3, #ffffff));
  --scu-tooltip-bg: var(--dsw-alias-tooltip-bg, var(--dsw-alias-bg-layer-3, #18181b));
  --scu-mask: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.42));
  --scu-skeleton: var(--dsw-alias-bg-skeleton, rgba(127, 127, 127, 0.12));

  /* 边框层级 */
  --scu-border-subtle: var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.10));
  --scu-border: var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.14));
  --scu-border-card: var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.16)));
  --scu-border-strong: var(--dsw-alias-border-l4, rgba(127, 127, 127, 0.24));

  /* 文本层级 */
  --scu-text: var(--dsw-alias-label-primary, #111827);
  --scu-text-sub: var(--dsw-alias-label-secondary, #6b7280);
  --scu-text-tertiary: var(--dsw-alias-label-tertiary, #9ca3af);
  --scu-text-on-primary: var(--dsw-alias-label-primary-foreground, #ffffff);

  /* 按钮与链接交互色 */
  --scu-btn-primary-bg: var(--dsw-alias-button-primary-fill, #111827);
  --scu-btn-primary-hover: var(--dsw-alias-button-primary-hover, #1f2937);
  --scu-btn-elevated-bg: var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-2, #ffffff));
  --scu-btn-info-bg: var(--dsw-alias-button-info-fill, var(--dsw-alias-state-business-primary, #2563eb));
  --scu-btn-info-hover: var(--dsw-alias-button-info-hover, #1d4ed8);
  --scu-danger-hover-bg: var(--dsw-alias-interactive-bg-hover-danger, rgba(239, 68, 68, 0.14));
  --scu-link: var(--dsw-alias-link, var(--dsw-alias-state-business-primary, #2563eb));

  /* 语义状态色 */
  --scu-accent: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #2563eb));
  --scu-accent-soft: var(--dsw-alias-state-business-tertiary, color-mix(in srgb, var(--scu-accent) 11%, transparent));
  --scu-accent-border: color-mix(in srgb, var(--scu-accent) 26%, transparent);

  --scu-green: var(--dsw-alias-state-success-primary, #10b981);
  --scu-green-soft: var(--dsw-alias-state-success-tertiary, color-mix(in srgb, var(--scu-green) 11%, transparent));
  --scu-green-border: color-mix(in srgb, var(--scu-green) 26%, transparent);

  --scu-amber: var(--dsw-alias-state-warn-primary, #f59e0b);
  --scu-amber-label: var(--dsw-alias-state-warn-label, var(--scu-amber));
  --scu-amber-soft: var(--dsw-alias-state-warn-tertiary, color-mix(in srgb, var(--scu-amber) 12%, transparent));
  --scu-amber-border: color-mix(in srgb, var(--scu-amber) 28%, transparent);

  --scu-red: var(--dsw-alias-state-error-primary, #ef4444);
  --scu-red-soft: color-mix(in srgb, var(--scu-red) 10%, transparent);
  --scu-red-border: color-mix(in srgb, var(--scu-red) 26%, transparent);

  --scu-idle: var(--dsw-alias-state-idle-primary, #a1a1aa);

  /* 阴影与浮层高度 */
  --scu-shadow-sm: var(--dsw-shadow-lv1, 0 1px 2px rgba(0, 0, 0, 0.05));
  --scu-shadow-md: var(--dsw-shadow-lv2, 0 4px 12px rgba(0, 0, 0, 0.08));
  --scu-shadow-lg: var(--dsw-shadow-lv3, 0 12px 28px rgba(0, 0, 0, 0.14));
  --scu-elevation: var(--dsw-elevation-panel, var(--scu-shadow-lg));

  /* 圆角与字体 */
  --scu-radius-xs: var(--dsw-radius-xs, 4px);
  --scu-radius-sm: 6px;
  --scu-radius-md: var(--dsw-radius-sm, 8px);
  --scu-radius-lg: var(--dsw-radius-md, 12px);
  --scu-radius-xl: var(--dsw-radius-lg, 16px);

  --scu-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  --scu-font-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace);

  /* 统一字号阶梯 (11 / 12 / 13 / 14 / 16 / 20 / 26) */
  --scu-text-xs: 11px;
  --scu-text-sm: 12px;
  --scu-text-base: 13px;
  --scu-text-md: 14px;
  --scu-text-lg: 16px;
  --scu-text-xl: 20px;
  --scu-text-2xl: 26px;

  flex: 1;
  height: 100%;
  overflow-y: auto;
  background: var(--scu-bg);
  color: var(--scu-text);
  padding: calc(16px + var(--dsh-frame-top-clearance, 0px)) 28px 40px;
  box-sizing: border-box;
  font-family: var(--scu-font);
  font-size: var(--scu-text-base);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.scu-root[data-scu-theme="auto"]:not([data-scu-runtime="dsh"]),
.scu-root:not([data-scu-theme]):not([data-scu-runtime="dsh"]) {
  color-scheme: light;
}

.scu-root[data-scu-theme="light"] {
  color-scheme: light;
  --scu-bg: #ffffff;
  --scu-surface: #fafafa;
  --scu-surface-layer: #f8f9fa;
  --scu-surface-elevated: #ffffff;
  --scu-surface-popover: #ffffff;
  --scu-surface-sub: rgba(127, 127, 127, 0.06);
  --scu-surface-hover: rgba(127, 127, 127, 0.08);
  --scu-surface-active: rgba(127, 127, 127, 0.13);
  --scu-surface-input: #ffffff;
  --scu-surface-selector: #ffffff;
  --scu-menu-bg: #ffffff;
  --scu-tooltip-bg: #18181b;
  --scu-mask: rgba(0, 0, 0, 0.42);
  --scu-skeleton: rgba(127, 127, 127, 0.12);
  --scu-border-subtle: rgba(127, 127, 127, 0.10);
  --scu-border: rgba(127, 127, 127, 0.14);
  --scu-border-card: rgba(127, 127, 127, 0.16);
  --scu-border-strong: rgba(127, 127, 127, 0.24);
  --scu-text: #111827;
  --scu-text-sub: #6b7280;
  --scu-text-tertiary: #9ca3af;
  --scu-text-on-primary: #ffffff;
  --scu-btn-primary-bg: #111827;
  --scu-btn-primary-hover: #1f2937;
  --scu-btn-elevated-bg: #ffffff;
  --scu-btn-info-bg: #2563eb;
  --scu-btn-info-hover: #1d4ed8;
  --scu-danger-hover-bg: rgba(239, 68, 68, 0.14);
  --scu-link: #2563eb;
  --scu-accent: #2563eb;
  --scu-accent-soft: color-mix(in srgb, var(--scu-accent) 11%, transparent);
  --scu-accent-border: color-mix(in srgb, var(--scu-accent) 26%, transparent);
  --scu-green: #10b981;
  --scu-green-soft: color-mix(in srgb, var(--scu-green) 11%, transparent);
  --scu-green-border: color-mix(in srgb, var(--scu-green) 26%, transparent);
  --scu-amber: #f59e0b;
  --scu-amber-label: #d97706;
  --scu-amber-soft: color-mix(in srgb, var(--scu-amber) 12%, transparent);
  --scu-amber-border: color-mix(in srgb, var(--scu-amber) 28%, transparent);
  --scu-red: #ef4444;
  --scu-red-soft: color-mix(in srgb, var(--scu-red) 10%, transparent);
  --scu-red-border: color-mix(in srgb, var(--scu-red) 26%, transparent);
  --scu-idle: #a1a1aa;
  --scu-shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.05);
  --scu-shadow-md: 0 4px 12px rgba(0, 0, 0, 0.08);
  --scu-shadow-lg: 0 12px 28px rgba(0, 0, 0, 0.14);
  --scu-elevation: var(--scu-shadow-lg);
}

.scu-root[data-scu-theme="dark"] {
  color-scheme: dark;
  --scu-bg: #111318;
  --scu-surface: #181b22;
  --scu-surface-layer: #161920;
  --scu-surface-elevated: #1e222b;
  --scu-surface-popover: #242934;
  --scu-surface-sub: rgba(255, 255, 255, 0.05);
  --scu-surface-hover: rgba(255, 255, 255, 0.08);
  --scu-surface-active: rgba(255, 255, 255, 0.13);
  --scu-surface-input: #14171d;
  --scu-surface-selector: #1a1e26;
  --scu-menu-bg: #242934;
  --scu-tooltip-bg: #272c38;
  --scu-mask: rgba(0, 0, 0, 0.65);
  --scu-skeleton: rgba(255, 255, 255, 0.09);
  --scu-border-subtle: rgba(255, 255, 255, 0.08);
  --scu-border: rgba(255, 255, 255, 0.12);
  --scu-border-card: rgba(255, 255, 255, 0.11);
  --scu-border-strong: rgba(255, 255, 255, 0.22);
  --scu-text: #f1f3f7;
  --scu-text-sub: #a0a8b8;
  --scu-text-tertiary: #6f7787;
  --scu-text-on-primary: #111318;
  --scu-btn-primary-bg: #eef1f6;
  --scu-btn-primary-hover: #ffffff;
  --scu-btn-elevated-bg: #222631;
  --scu-btn-info-bg: #3b82f6;
  --scu-btn-info-hover: #2563eb;
  --scu-danger-hover-bg: rgba(248, 113, 113, 0.18);
  --scu-link: #60a5fa;
  --scu-accent: #60a5fa;
  --scu-accent-soft: color-mix(in srgb, var(--scu-accent) 16%, transparent);
  --scu-accent-border: color-mix(in srgb, var(--scu-accent) 34%, transparent);
  --scu-green: #34d399;
  --scu-green-soft: color-mix(in srgb, var(--scu-green) 15%, transparent);
  --scu-green-border: color-mix(in srgb, var(--scu-green) 32%, transparent);
  --scu-amber: #fbbf24;
  --scu-amber-label: #fbbf24;
  --scu-amber-soft: color-mix(in srgb, var(--scu-amber) 15%, transparent);
  --scu-amber-border: color-mix(in srgb, var(--scu-amber) 34%, transparent);
  --scu-red: #f87171;
  --scu-red-soft: color-mix(in srgb, var(--scu-red) 15%, transparent);
  --scu-red-border: color-mix(in srgb, var(--scu-red) 34%, transparent);
  --scu-idle: #71717a;
  --scu-shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28);
  --scu-shadow-md: 0 6px 16px rgba(0, 0, 0, 0.36);
  --scu-shadow-lg: 0 14px 32px rgba(0, 0, 0, 0.48);
  --scu-elevation: var(--scu-shadow-lg);
}

@media (prefers-color-scheme: dark) {
  .scu-root[data-scu-theme="auto"]:not([data-scu-runtime="dsh"]),
  .scu-root:not([data-scu-theme]):not([data-scu-runtime="dsh"]) {
    color-scheme: dark;
  }

  .scu-root[data-scu-theme="auto"],
  .scu-root:not([data-scu-theme]) {
    --scu-bg: var(--dsw-alias-bg-base, #111318);
    --scu-surface: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1, #181b22));
    --scu-surface-layer: var(--dsw-alias-bg-layer-1, #161920);
    --scu-surface-elevated: var(--dsw-alias-bg-layer-2, #1e222b);
    --scu-surface-popover: var(--dsw-alias-bg-layer-3, #242934);
    --scu-surface-sub: var(--dsw-alias-bg-module-platform, rgba(255, 255, 255, 0.05));
    --scu-surface-hover: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
    --scu-surface-active: var(--dsw-alias-interactive-bg-active, rgba(255, 255, 255, 0.13));
    --scu-surface-input: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-1, #14171d));
    --scu-surface-selector: var(--dsw-specific-selector, var(--dsw-alias-bg-layer-1, #1a1e26));
    --scu-menu-bg: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-3, #242934));
    --scu-tooltip-bg: var(--dsw-alias-tooltip-bg, var(--dsw-alias-bg-layer-3, #272c38));
    --scu-mask: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.65));
    --scu-skeleton: var(--dsw-alias-bg-skeleton, rgba(255, 255, 255, 0.09));
    --scu-border-subtle: var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.08));
    --scu-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
    --scu-border-card: var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.11)));
    --scu-border-strong: var(--dsw-alias-border-l4, rgba(255, 255, 255, 0.22));
    --scu-text: var(--dsw-alias-label-primary, #f1f3f7);
    --scu-text-sub: var(--dsw-alias-label-secondary, #a0a8b8);
    --scu-text-tertiary: var(--dsw-alias-label-tertiary, #6f7787);
    --scu-text-on-primary: var(--dsw-alias-label-primary-foreground, #111318);
    --scu-btn-primary-bg: var(--dsw-alias-button-primary-fill, #eef1f6);
    --scu-btn-primary-hover: var(--dsw-alias-button-primary-hover, #ffffff);
    --scu-btn-elevated-bg: var(--dsw-alias-button-elevated-fill, var(--dsw-alias-bg-layer-2, #222631));
    --scu-btn-info-bg: var(--dsw-alias-button-info-fill, var(--dsw-alias-state-business-primary, #3b82f6));
    --scu-btn-info-hover: var(--dsw-alias-button-info-hover, #2563eb);
    --scu-danger-hover-bg: var(--dsw-alias-interactive-bg-hover-danger, rgba(248, 113, 113, 0.18));
    --scu-link: var(--dsw-alias-link, var(--dsw-alias-state-business-primary, #60a5fa));
    --scu-accent: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, #60a5fa));
    --scu-accent-soft: var(--dsw-alias-state-business-tertiary, color-mix(in srgb, var(--scu-accent) 16%, transparent));
    --scu-accent-border: color-mix(in srgb, var(--scu-accent) 34%, transparent);
    --scu-green: var(--dsw-alias-state-success-primary, #34d399);
    --scu-green-soft: var(--dsw-alias-state-success-tertiary, color-mix(in srgb, var(--scu-green) 15%, transparent));
    --scu-green-border: color-mix(in srgb, var(--scu-green) 32%, transparent);
    --scu-amber: var(--dsw-alias-state-warn-primary, #fbbf24);
    --scu-amber-label: var(--dsw-alias-state-warn-label, var(--scu-amber));
    --scu-amber-soft: var(--dsw-alias-state-warn-tertiary, color-mix(in srgb, var(--scu-amber) 15%, transparent));
    --scu-amber-border: color-mix(in srgb, var(--scu-amber) 34%, transparent);
    --scu-red: var(--dsw-alias-state-error-primary, #f87171);
    --scu-red-soft: color-mix(in srgb, var(--scu-red) 15%, transparent);
    --scu-red-border: color-mix(in srgb, var(--scu-red) 34%, transparent);
    --scu-idle: var(--dsw-alias-state-idle-primary, #71717a);
    --scu-shadow-sm: var(--dsw-shadow-lv1, 0 1px 2px rgba(0, 0, 0, 0.28));
    --scu-shadow-md: var(--dsw-shadow-lv2, 0 6px 16px rgba(0, 0, 0, 0.36));
    --scu-shadow-lg: var(--dsw-shadow-lv3, 0 14px 32px rgba(0, 0, 0, 0.48));
    --scu-elevation: var(--dsw-elevation-panel, var(--scu-shadow-lg));
  }
}

.scu-root *,
.scu-root *::before,
.scu-root *::after {
  box-sizing: border-box;
}

.scu-root code {
  font-family: var(--scu-font-mono);
  font-size: 0.92em;
  padding: 1px 5px;
  border-radius: var(--scu-radius-xs);
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border-subtle);
}

.scu-root :is(button, a, input, select, textarea, [tabindex]):focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--scu-accent));
  outline-offset: 2px;
}

.scu-root :is(.scu-input, .scu-select):focus-visible {
  outline: none;
  border-color: var(--dsw-focus-ring-color, var(--scu-accent));
  box-shadow: 0 0 0 var(--dsw-focus-ring-width, 2px) color-mix(in srgb, var(--dsw-focus-ring-color, var(--scu-accent)) 22%, transparent);
}

@media (max-width: 768px) {
  .scu-root {
    padding: calc(12px + var(--dsh-frame-top-clearance, 0px)) 16px 32px;
  }
}

.scu-shell {
  max-width: 1180px;
  margin: 0 auto;
}

.scu-num {
  font-variant-numeric: tabular-nums;
}

.scu-mono {
  font-family: var(--scu-font-mono);
}

/* ==========================================================================
   紧凑 DSH 原生工作台顶栏（单行融合导航，最大化首屏内容视野）
   ========================================================================== */

.scu-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--scu-border-subtle);
  margin-bottom: 16px;
}

.scu-topbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.scu-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--scu-border-subtle);
  margin-bottom: 16px;
}

.scu-brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  padding-left: var(--dsh-frame-leading-clearance, 0px);
}

.scu-brand-mark {
  width: 28px;
  height: 28px;
  border-radius: var(--scu-radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border-subtle);
  color: var(--scu-text);
  flex-shrink: 0;
}

.scu-title {
  margin: 0;
  font-size: var(--scu-text-md);
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.25;
  color: var(--scu-text);
  white-space: nowrap;
}

.scu-subtitle {
  font-size: var(--scu-text-xs);
  color: var(--scu-text-sub);
  margin-top: 1px;
}

.scu-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.scu-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: 999px;
  corner-shape: round;
  font-size: var(--scu-text-sm);
  font-weight: 500;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border);
  color: var(--scu-text);
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.scu-status-pill:hover {
  background: var(--scu-surface-hover);
  border-color: var(--scu-border-strong);
}

.scu-status-pill.is-active {
  background: var(--scu-btn-elevated-bg);
  border-color: var(--scu-border-strong);
  box-shadow: var(--scu-shadow-sm);
}

.scu-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--scu-idle);
  flex-shrink: 0;
}

.scu-dot.is-online {
  background: var(--scu-green);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--scu-green) 22%, transparent);
}

.scu-dot.is-booting {
  background: var(--scu-amber);
  animation: scuPulse 1.4s ease-in-out infinite;
}

/* 精简导航栏（可嵌入 topbar 单行，也可独立占位） */
.scu-nav {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border-subtle);
  border-radius: 10px;
  overflow-x: auto;
  scrollbar-width: none;
  min-width: 0;
}

.scu-nav::-webkit-scrollbar {
  display: none;
}

.scu-nav-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--scu-text-sub);
  font-size: var(--scu-text-base);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.14s ease, background 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}

.scu-nav-btn:hover {
  color: var(--scu-text);
  background: var(--scu-surface-hover);
}

.scu-nav-btn.is-active {
  color: var(--scu-text);
  font-weight: 600;
  background: var(--scu-btn-elevated-bg);
  border-color: var(--scu-border-subtle);
  box-shadow: var(--scu-shadow-sm);
}

.scu-nav-divider {
  width: 1px;
  height: 14px;
  background: var(--scu-border);
  margin: 0 4px;
  flex-shrink: 0;
}

@media (max-width: 900px) {
  .scu-topbar {
    flex-wrap: wrap;
    row-gap: 10px;
  }
  .scu-topbar-left {
    display: contents;
  }
  .scu-brand {
    order: 1;
  }
  .scu-header-actions {
    order: 2;
  }
  .scu-topbar .scu-nav {
    order: 3;
    flex: 1 0 100%;
    width: 100%;
  }
}

/* ==========================================================================
   微动效
   ========================================================================== */

@keyframes scuFadeIn {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes scuToastIn {
  from { opacity: 0; transform: translateY(8px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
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
  animation: scuFadeIn 0.18s cubic-bezier(0.16, 1, 0.3, 1);
}

.scu-spin {
  animation: scuSpin 0.9s linear infinite;
}

@media (prefers-reduced-motion: reduce) {
  .scu-fade-in,
  .scu-toast,
  .scu-modal {
    animation: none !important;
  }
}

/* ==========================================================================
   表面层级与布局原语（清晰层级，消灭“框套框”）
   ========================================================================== */

.scu-card {
  background: var(--scu-surface);
  border: 1px solid var(--scu-border-card);
  border-radius: var(--scu-radius-lg);
  padding: 16px 18px;
}

.scu-card--interactive {
  cursor: pointer;
  transition: transform 0.16s cubic-bezier(0.16, 1, 0.3, 1),
              border-color 0.16s ease,
              box-shadow 0.16s ease,
              background 0.16s ease;
}

.scu-card--interactive:hover {
  transform: translateY(-1px);
  border-color: var(--scu-border-strong);
  box-shadow: var(--scu-shadow-md);
}

/* 无实线框的轻量次级底块：用于卡片内部次级信息分组 */
.scu-card--flat {
  background: var(--scu-surface-sub);
  border: 1px solid transparent;
  border-radius: var(--scu-radius-md);
  padding: 12px 14px;
}

/* 简洁列表与列表分割行 */
.scu-list {
  display: flex;
  flex-direction: column;
}

.scu-list-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--scu-border-subtle);
  border-radius: var(--scu-radius-sm);
  transition: background 0.14s ease;
}

.scu-list-row:last-child {
  border-bottom: none;
}

.scu-list-row:hover {
  background: var(--scu-surface-hover);
}

/* 分区标题 */
.scu-section-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0 0 10px;
  font-size: var(--scu-text-base);
  font-weight: 600;
  color: var(--scu-text);
  letter-spacing: -0.005em;
}

/* 工具栏与工具栏分组 */
.scu-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 14px;
  background: var(--scu-surface);
  border: 1px solid var(--scu-border-card);
  border-radius: var(--scu-radius-lg);
  margin-bottom: 14px;
}

.scu-toolbar-group {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

/* KPI 指标卡 */
.scu-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}

.scu-kpi-card {
  background: var(--scu-surface);
  border: 1px solid var(--scu-border-card);
  border-radius: var(--scu-radius-lg);
  padding: 14px 16px;
}

.scu-kpi-label {
  font-size: var(--scu-text-sm);
  color: var(--scu-text-sub);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
}

.scu-kpi-value {
  font-size: var(--scu-text-2xl);
  font-weight: 650;
  line-height: 1.18;
  letter-spacing: -0.025em;
  font-variant-numeric: tabular-nums;
  color: var(--scu-text);
}

.scu-kpi-sub {
  font-size: var(--scu-text-xs);
  color: var(--scu-text-sub);
  margin-top: 5px;
}

/* ==========================================================================
   按钮体系（完全遵循 DSH 浅/深双主题对比度）
   ========================================================================== */

.scu-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--scu-radius-md);
  font-family: inherit;
  font-size: var(--scu-text-sm);
  font-weight: 500;
  line-height: 1.35;
  cursor: pointer;
  border: 1px solid var(--scu-border);
  background: var(--scu-btn-elevated-bg);
  color: var(--scu-text);
  box-shadow: var(--scu-shadow-sm);
  text-decoration: none;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, opacity 0.14s ease;
  white-space: nowrap;
}

.scu-btn:hover:not(:disabled) {
  background: var(--scu-surface-hover);
  border-color: var(--scu-border-strong);
}

.scu-btn:active:not(:disabled) {
  background: var(--scu-surface-active);
}

.scu-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.scu-btn--primary {
  background: var(--scu-btn-primary-bg);
  color: var(--scu-text-on-primary);
  border-color: transparent;
  font-weight: 600;
  padding: 7px 15px;
  font-size: var(--scu-text-base);
}

.scu-btn--primary:hover:not(:disabled) {
  background: var(--scu-btn-primary-hover);
  border-color: transparent;
}

.scu-btn--primary:active:not(:disabled) {
  background: var(--scu-btn-primary-hover);
  opacity: 0.92;
}

.scu-btn--accent {
  background: var(--scu-btn-info-bg);
  color: #ffffff;
  border-color: transparent;
  font-weight: 600;
}

.scu-btn--accent:hover:not(:disabled) {
  background: var(--scu-btn-info-hover);
  border-color: transparent;
}

.scu-btn--accent:active:not(:disabled) {
  opacity: 0.92;
}

.scu-btn--ghost {
  background: transparent;
  border-color: transparent;
  color: var(--scu-text-sub);
  box-shadow: none;
}

.scu-btn--ghost:hover:not(:disabled) {
  background: var(--scu-surface-hover);
  border-color: transparent;
  color: var(--scu-text);
}

.scu-btn--ghost:active:not(:disabled) {
  background: var(--scu-surface-active);
}

.scu-btn--danger {
  color: var(--scu-red);
  border-color: var(--scu-red-border);
  background: var(--scu-red-soft);
  box-shadow: none;
}

.scu-btn--danger:hover:not(:disabled) {
  background: var(--scu-danger-hover-bg);
  border-color: var(--scu-red-border);
}

.scu-btn--sm {
  padding: 4px 9px;
  font-size: var(--scu-text-sm);
  gap: 4px;
  border-radius: var(--scu-radius-sm);
}

/* ==========================================================================
   分段控件与筛选胶囊 (Chip)
   ========================================================================== */

.scu-seg {
  display: inline-flex;
  align-items: center;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border-subtle);
  border-radius: var(--scu-radius-md);
  padding: 2px;
  gap: 2px;
}

.scu-seg-btn {
  padding: 5px 10px;
  border-radius: var(--scu-radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--scu-text-sub);
  font-family: inherit;
  font-size: var(--scu-text-sm);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: color 0.14s ease, background 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}

.scu-seg-btn:hover {
  color: var(--scu-text);
}

.scu-seg-btn.is-active {
  background: var(--scu-btn-elevated-bg);
  border-color: var(--scu-border-subtle);
  color: var(--scu-text);
  font-weight: 600;
  box-shadow: var(--scu-shadow-sm);
}

.scu-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 11px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--scu-border);
  background: transparent;
  color: var(--scu-text-sub);
  font-family: inherit;
  font-size: var(--scu-text-sm);
  font-weight: 500;
  line-height: 1.35;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}

.scu-chip:hover:not(:disabled) {
  background: var(--scu-surface-hover);
  border-color: var(--scu-border-strong);
  color: var(--scu-text);
}

.scu-chip.is-active {
  background: var(--scu-accent-soft);
  border-color: var(--scu-accent-border);
  color: var(--scu-accent);
  font-weight: 600;
}

/* ==========================================================================
   表单输入与定制滑块 (.scu-range)
   ========================================================================== */

.scu-input,
.scu-select {
  width: 100%;
  background: var(--scu-surface-input);
  border: 1px solid var(--scu-border);
  color: var(--scu-text);
  padding: 7px 11px;
  border-radius: var(--scu-radius-md);
  font-family: inherit;
  font-size: var(--scu-text-base);
  line-height: 1.4;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease, background 0.14s ease;
}

.scu-select {
  background: var(--scu-surface-selector);
}

.scu-input::placeholder {
  color: var(--scu-text-tertiary);
}

.scu-input:hover:not(:disabled),
.scu-select:hover:not(:disabled) {
  border-color: var(--scu-border-strong);
}

.scu-input:focus,
.scu-select:focus {
  border-color: var(--scu-accent);
}

.scu-range {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 20px;
  background: transparent;
  cursor: pointer;
  margin: 0;
}

.scu-range:focus-visible {
  outline: none;
}

.scu-range::-webkit-slider-runnable-track {
  height: 5px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--scu-border-strong);
}

.scu-range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 15px;
  height: 15px;
  margin-top: -5px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--scu-accent);
  border: 2px solid var(--scu-surface-elevated);
  box-shadow: var(--scu-shadow-sm);
  transition: transform 0.14s ease, box-shadow 0.14s ease;
}

.scu-range:hover::-webkit-slider-thumb {
  transform: scale(1.1);
}

.scu-range:focus-visible::-webkit-slider-thumb {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-focus-ring-color, var(--scu-accent)) 28%, transparent);
}

.scu-range::-moz-range-track {
  height: 5px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--scu-border-strong);
}

.scu-range::-moz-range-thumb {
  width: 15px;
  height: 15px;
  border-radius: 50%;
  corner-shape: round;
  background: var(--scu-accent);
  border: 2px solid var(--scu-surface-elevated);
  box-shadow: var(--scu-shadow-sm);
  transition: transform 0.14s ease, box-shadow 0.14s ease;
}

.scu-range:hover::-moz-range-thumb {
  transform: scale(1.1);
}

.scu-range:focus-visible::-moz-range-thumb {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-focus-ring-color, var(--scu-accent)) 28%, transparent);
}

/* ==========================================================================
   徽章 (严格 corner-shape: round)
   ========================================================================== */

.scu-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--scu-text-xs);
  font-weight: 500;
  line-height: 1.35;
  padding: 2px 8px;
  border-radius: 999px;
  corner-shape: round;
  background: var(--scu-surface-sub);
  border: 1px solid var(--scu-border-subtle);
  color: var(--scu-text-sub);
  white-space: nowrap;
}

.scu-badge--green {
  background: var(--scu-green-soft);
  border-color: var(--scu-green-border);
  color: var(--scu-green);
}

.scu-badge--blue {
  background: var(--scu-accent-soft);
  border-color: var(--scu-accent-border);
  color: var(--scu-accent);
}

.scu-badge--amber {
  background: var(--scu-amber-soft);
  border-color: var(--scu-amber-border);
  color: var(--scu-amber-label);
}

.scu-badge--red {
  background: var(--scu-red-soft);
  border-color: var(--scu-red-border);
  color: var(--scu-red);
}

/* ==========================================================================
   弹窗 (DSH 无模糊遮罩 + 桌面顶栏避让)
   ========================================================================== */

.scu-modal-backdrop {
  position: fixed;
  top: var(--dsh-frame-chrome-top, 0px);
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 9999;
  background: var(--scu-mask);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 16px;
}

.scu-modal {
  width: 100%;
  max-width: 520px;
  max-height: calc(100vh - var(--dsh-frame-chrome-top, 0px) - 40px);
  overflow-y: auto;
  background: var(--scu-surface-elevated);
  color: var(--scu-text);
  border: 1px solid var(--scu-border-strong);
  border-radius: var(--scu-radius-xl);
  padding: 18px 20px;
  box-shadow: var(--scu-elevation);
  outline: none;
  animation: scuFadeIn 0.16s cubic-bezier(0.16, 1, 0.3, 1);
}

.scu-modal-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.scu-modal-title-group {
  min-width: 0;
}

.scu-modal-title {
  margin: 0;
  font-size: var(--scu-text-lg);
  font-weight: 600;
  line-height: 1.35;
  color: var(--scu-text);
}

.scu-modal-subtitle {
  margin-top: 3px;
  font-size: var(--scu-text-sm);
  color: var(--scu-text-sub);
  line-height: 1.45;
}

.scu-modal-body {
  min-width: 0;
}

.scu-modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--scu-border-subtle);
}

/* ==========================================================================
   表格与可排序表头
   ========================================================================== */

.scu-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--scu-border-card);
  border-radius: var(--scu-radius-lg);
  background: var(--scu-surface);
}

.scu-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--scu-text-base);
}

.scu-table th {
  text-align: left;
  padding: 10px 14px;
  font-size: var(--scu-text-sm);
  font-weight: 600;
  color: var(--scu-text-sub);
  background: var(--scu-surface-sub);
  border-bottom: 1px solid var(--scu-border);
  white-space: nowrap;
}

.scu-th-sortable {
  cursor: pointer;
  user-select: none;
  transition: color 0.14s ease, background 0.14s ease;
}

.scu-th-sortable:hover {
  color: var(--scu-text);
  background: var(--scu-surface-hover);
}

.scu-th-sortable.is-sorted {
  color: var(--scu-accent);
}

.scu-table td {
  padding: 10px 14px;
  border-bottom: 1px solid var(--scu-border-subtle);
}

.scu-table tr:last-child td {
  border-bottom: none;
}

.scu-table tbody tr:hover td {
  background: var(--scu-surface-hover);
}

/* ==========================================================================
   图表悬浮卡片 (.scu-tooltip)
   ========================================================================== */

.scu-tooltip {
  position: absolute;
  z-index: 40;
  pointer-events: none;
  background: var(--scu-surface-popover);
  color: var(--scu-text);
  border: 1px solid var(--scu-border-strong);
  border-radius: var(--scu-radius-md);
  padding: 8px 11px;
  font-size: var(--scu-text-sm);
  line-height: 1.5;
  box-shadow: var(--scu-elevation);
  white-space: nowrap;
}

/* ==========================================================================
   全局轻提示 (.scu-toast-stack & .scu-toast)
   ========================================================================== */

.scu-toast-stack {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 10020;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  max-width: min(360px, calc(100vw - 32px));
  pointer-events: none;
}

.scu-toast {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 9px;
  width: fit-content;
  max-width: 100%;
  padding: 9px 12px;
  border-radius: var(--scu-radius-md);
  background: var(--scu-surface-popover);
  color: var(--scu-text);
  border: 1px solid var(--scu-border-strong);
  box-shadow: var(--scu-elevation);
  font-size: var(--scu-text-base);
  line-height: 1.4;
  animation: scuToastIn 0.18s cubic-bezier(0.16, 1, 0.3, 1);
}

.scu-toast-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.scu-toast--success .scu-toast-icon { color: var(--scu-green); }
.scu-toast--error .scu-toast-icon { color: var(--scu-red); }
.scu-toast--warning .scu-toast-icon { color: var(--scu-amber-label); }
.scu-toast--info .scu-toast-icon { color: var(--scu-accent); }

.scu-toast--success { border-color: var(--scu-green-border); }
.scu-toast--error { border-color: var(--scu-red-border); }
.scu-toast--warning { border-color: var(--scu-amber-border); }
.scu-toast--info { border-color: var(--scu-accent-border); }

.scu-toast-text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.scu-toast-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 3px;
  border: none;
  border-radius: var(--scu-radius-xs);
  background: transparent;
  color: var(--scu-text-tertiary);
  cursor: pointer;
  flex-shrink: 0;
  transition: color 0.14s ease, background 0.14s ease;
}

.scu-toast-close:hover {
  color: var(--scu-text);
  background: var(--scu-surface-hover);
}

/* ==========================================================================
   骨架屏、空态与提示横幅
   ========================================================================== */

.scu-skeleton {
  border-radius: var(--scu-radius-md);
  background: linear-gradient(
    90deg,
    var(--scu-skeleton) 25%,
    var(--scu-surface-hover) 50%,
    var(--scu-skeleton) 75%
  );
  background-size: 200% 100%;
  animation: scuShimmer 1.4s ease-in-out infinite;
}

.scu-empty {
  text-align: center;
  padding: 44px 20px;
}

.scu-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: var(--scu-radius-lg);
  background: var(--scu-surface-sub);
  color: var(--scu-text-sub);
  margin-bottom: 12px;
}

.scu-empty-title {
  font-size: var(--scu-text-md);
  font-weight: 600;
  color: var(--scu-text);
  margin-bottom: 4px;
}

.scu-empty-sub {
  font-size: var(--scu-text-sm);
  color: var(--scu-text-sub);
  margin-bottom: 14px;
}

.scu-alert {
  padding: 10px 14px;
  border-radius: var(--scu-radius-md);
  font-size: var(--scu-text-base);
  margin-bottom: 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.scu-alert--error {
  background: var(--scu-red-soft);
  border: 1px solid var(--scu-red-border);
  color: var(--scu-red);
}

.scu-alert--success {
  background: var(--scu-green-soft);
  border: 1px solid var(--scu-green-border);
  color: var(--scu-green);
}

.scu-alert--info {
  background: var(--scu-accent-soft);
  border: 1px solid var(--scu-accent-border);
  color: var(--scu-accent);
}

.scu-alert--warn {
  background: var(--scu-amber-soft);
  border: 1px solid var(--scu-amber-border);
  color: var(--scu-amber-label);
}

/* ==========================================================================
   课表周历网格与当前课程高亮
   ========================================================================== */

.scu-schedule-wrap {
  overflow-x: auto;
}

.scu-schedule-grid {
  display: grid;
  grid-template-columns: 58px repeat(7, minmax(112px, 1fr));
  border: 1px solid var(--scu-border-card);
  border-radius: var(--scu-radius-lg);
  overflow: hidden;
  background: var(--scu-surface);
}

.scu-schedule-cell {
  border-right: 1px solid var(--scu-border-subtle);
  border-bottom: 1px solid var(--scu-border-subtle);
  padding: 4px;
  min-height: 48px;
}

.scu-schedule-break {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  height: 24px;
  padding: 0 12px;
  font-size: var(--scu-text-xs);
  font-weight: 500;
  letter-spacing: 0.04em;
  color: var(--scu-text-tertiary);
  background: var(--scu-surface-sub);
  border-bottom: 1px solid var(--scu-border-subtle);
}

.scu-course-block {
  border-radius: var(--scu-radius-md);
  padding: 6px 8px;
  font-size: var(--scu-text-xs);
  line-height: 1.38;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  transition: transform 0.14s ease, box-shadow 0.14s ease, filter 0.14s ease;
  overflow: hidden;
}

.scu-course-block:hover {
  transform: translateY(-1px);
  box-shadow: var(--scu-shadow-sm);
}

.scu-course-block.is-now {
  box-shadow: 0 0 0 1.5px var(--scu-accent), var(--scu-shadow-sm);
}

.scu-code-block {
  margin: 0;
  padding: 12px 14px;
  border-radius: var(--scu-radius-md);
  background: var(--scu-surface-input);
  border: 1px solid var(--scu-border);
  color: var(--scu-text);
  font-family: var(--scu-font-mono);
  font-size: 11.5px;
  line-height: 1.55;
  overflow-x: auto;
  white-space: pre;
  tab-size: 2;
}

/* ==========================================================================
   智能抢课左右联动工作区与实时选课结果课表预览（固定尺寸与工整对齐）
   ========================================================================== */

.scu-grab-workspace {
  display: grid;
  grid-template-columns: 1fr;
  gap: 16px;
  align-items: start;
}

.scu-grab-left-col {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.scu-grab-panel {
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
  min-width: 0;
}

.scu-grab-panel-head {
  height: 46px;
  padding: 0 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, var(--scu-border));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
  box-sizing: border-box;
}

.scu-grab-panel-subbar {
  height: 38px;
  padding: 0 14px;
  border-bottom: 1px solid var(--scu-border-subtle);
  background: var(--scu-surface-sub);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
  box-sizing: border-box;
}

.scu-grab-panel-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.scu-grab-search-card {
  padding: 12px 14px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-sizing: border-box;
}

.scu-grab-search-row {
  display: grid;
  grid-template-columns: 116px minmax(0, 1fr) 88px;
  gap: 8px;
  align-items: center;
}

.scu-grab-search-row .scu-select,
.scu-grab-search-row .scu-input,
.scu-grab-search-row .scu-btn,
.scu-grab-tool-line .scu-input,
.scu-grab-tool-line .scu-btn {
  height: 32px;
  box-sizing: border-box;
}

.scu-grab-subtools {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--scu-border-subtle);
}

.scu-grab-tool-line {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr) 92px;
  gap: 6px;
  align-items: center;
}

@media (max-width: 600px) {
  .scu-grab-search-row {
    grid-template-columns: 1fr;
  }
  .scu-grab-tool-line {
    grid-template-columns: 1fr;
  }
}

.scu-grab-results-card {
  height: 380px;
}

.scu-grab-schedule-card {
  min-width: 0;
}

@media (min-width: 1020px) {
  .scu-grab-workspace {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.18fr);
    align-items: stretch;
  }
  .scu-grab-left-col {
    height: 680px;
  }
  .scu-grab-results-card {
    height: auto;
    flex: 1;
    min-height: 0;
  }
  .scu-grab-schedule-card {
    height: 680px;
  }
}

.scu-grab-bottom-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 16px;
  align-items: stretch;
}

@media (min-width: 900px) {
  .scu-grab-bottom-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.scu-grab-bottom-panel {
  height: 360px;
}

.scu-grab-clamp-1 {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.scu-grab-result-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  flex-wrap: nowrap;
  border-left: 3px solid transparent;
  transition: background 0.14s ease, border-color 0.14s ease;
}

.scu-grab-task-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  flex-wrap: nowrap;
}

.scu-grab-result-row.is-hovered {
  background: var(--scu-surface-hover);
  border-left-color: var(--scu-accent);
}

.scu-grab-result-row.is-conflict {
  border-left-color: var(--scu-red);
}

.scu-grab-result-row.is-conflict.is-hovered {
  background: color-mix(in srgb, var(--scu-red) 7%, var(--scu-surface-hover));
}

.scu-grab-tt-wrap {
  height: 520px;
  overflow-x: auto;
  overflow-y: hidden;
  flex-shrink: 0;
}

.scu-grab-list-wrap {
  height: 520px;
  overflow-y: auto;
  border: 1px solid var(--scu-border-subtle);
  border-radius: var(--scu-radius-md);
  box-sizing: border-box;
  flex-shrink: 0;
}

.scu-grab-tt-grid {
  display: grid;
  grid-template-columns: 32px repeat(7, minmax(0, 1fr));
  grid-template-rows: 28px repeat(4, 38px) 18px repeat(5, 38px) 18px repeat(3, 38px);
  height: 520px;
  min-width: 420px;
  box-sizing: border-box;
  border: 1px solid var(--scu-border-card);
  border-radius: var(--scu-radius-md);
  overflow: hidden;
  background: var(--scu-surface);
}

.scu-grab-tt-cell {
  height: 38px;
  min-height: 0;
  min-width: 0;
  box-sizing: border-box;
  overflow: hidden;
  border-right: 1px solid var(--scu-border-subtle);
  border-bottom: 1px solid var(--scu-border-subtle);
  padding: 2px;
}

.scu-grab-tt-head {
  height: 28px;
  box-sizing: border-box;
  overflow: hidden;
  background: var(--scu-surface-sub);
  font-size: 11px;
  font-weight: 600;
  color: var(--scu-text-sub);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 2px;
  border-right: 1px solid var(--scu-border-subtle);
  border-bottom: 1px solid var(--scu-border);
}

.scu-grab-tt-axis {
  height: 38px;
  min-height: 0;
  min-width: 0;
  box-sizing: border-box;
  overflow: hidden;
  background: var(--scu-surface-sub);
  font-size: 11px;
  font-weight: 600;
  color: var(--scu-text-sub);
  display: flex;
  align-items: center;
  justify-content: center;
  border-right: 1px solid var(--scu-border-subtle);
  border-bottom: 1px solid var(--scu-border-subtle);
}

.scu-grab-tt-break {
  grid-column: 1 / -1;
  height: 18px;
  box-sizing: border-box;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  letter-spacing: 0.04em;
  color: var(--scu-text-tertiary);
  background: var(--scu-surface-sub);
  border-bottom: 1px solid var(--scu-border-subtle);
}

.scu-grab-tt-course {
  border-radius: var(--scu-radius-xs);
  padding: 3px 4px;
  font-size: 10.5px;
  line-height: 1.25;
  min-width: 0;
  min-height: 0;
  max-height: 100%;
  overflow: hidden;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  transition: box-shadow 0.14s ease, border-color 0.14s ease, background 0.14s ease, opacity 0.14s ease;
}

.scu-grab-tt-course.is-tentative {
  border-style: dashed !important;
}

.scu-grab-tt-course.is-conflict {
  background: color-mix(in srgb, var(--scu-red) 18%, var(--scu-surface-elevated)) !important;
  border: 1.5px solid var(--scu-red) !important;
  border-left: 3px solid var(--scu-red) !important;
  color: var(--scu-red) !important;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--scu-red) 28%, transparent);
}

.scu-grab-preview-block {
  border-radius: var(--scu-radius-xs);
  padding: 3px 5px;
  font-size: 10.5px;
  line-height: 1.25;
  min-width: 0;
  min-height: 0;
  max-height: 100%;
  overflow: hidden;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  pointer-events: none;
  background: color-mix(in srgb, var(--scu-accent) 16%, var(--scu-surface-elevated));
  border: 1.5px dashed var(--scu-accent);
  color: var(--scu-accent);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--scu-accent) 18%, transparent);
}

.scu-grab-conflict-block {
  border-radius: var(--scu-radius-xs);
  padding: 3px 5px;
  font-size: 10.5px;
  line-height: 1.25;
  min-width: 0;
  min-height: 0;
  max-height: 100%;
  overflow: hidden;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  pointer-events: none;
  background: repeating-linear-gradient(
    -45deg,
    color-mix(in srgb, var(--scu-red) 24%, transparent),
    color-mix(in srgb, var(--scu-red) 24%, transparent) 5px,
    color-mix(in srgb, var(--scu-red) 12%, transparent) 5px,
    color-mix(in srgb, var(--scu-red) 12%, transparent) 10px
  );
  background-color: color-mix(in srgb, var(--scu-red) 14%, var(--scu-surface-elevated));
  border: 1.5px solid var(--scu-red);
  color: var(--scu-red);
  box-shadow: 0 2px 10px color-mix(in srgb, var(--scu-red) 26%, transparent);
}

.scu-grab-preview-banner {
  height: 44px;
  min-height: 44px;
  max-height: 44px;
  padding: 0 11px;
  box-sizing: border-box;
  overflow: hidden;
  flex-shrink: 0;
  border-radius: var(--scu-radius-md);
  font-size: 12px;
  line-height: 1.35;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  border: 1px solid var(--scu-border-subtle);
  background: var(--scu-surface-sub);
  color: var(--scu-text-sub);
}

.scu-grab-preview-banner-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  line-height: 1.35;
  font-size: 11.5px;
  min-width: 0;
}

.scu-grab-preview-banner--conflict {
  background: var(--scu-red-soft);
  border-color: var(--scu-red-border);
  color: var(--scu-red);
}

.scu-grab-preview-banner--ok {
  background: var(--scu-accent-soft);
  border-color: var(--scu-accent-border);
  color: var(--scu-accent);
}

.scu-grab-preview-banner--selected {
  background: var(--scu-green-soft);
  border-color: var(--scu-green-border);
  color: var(--scu-green);
}

.scu-grab-preview-banner--warn {
  background: var(--scu-amber-soft);
  border-color: var(--scu-amber-border);
  color: var(--scu-amber-label);
}

/* 选课组别（多选一抢课）色板与行内胶囊选择器 */
.scu-grab-task-row--grouped {
  border-left: 3px solid var(--scu-group-color, var(--scu-accent));
  padding-left: 11px;
}

.scu-group-tone-0 { --scu-group-color: #2563eb; }
.scu-group-tone-1 { --scu-group-color: #7c3aed; }
.scu-group-tone-2 { --scu-group-color: #0d9488; }
.scu-group-tone-3 { --scu-group-color: #d97706; }
.scu-group-tone-4 { --scu-group-color: #db2777; }
.scu-group-tone-5 { --scu-group-color: #0284c7; }

.scu-group-pill {
  appearance: auto;
  height: 21px;
  padding: 0 6px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--scu-border-strong);
  background: var(--scu-surface-sub);
  color: var(--scu-text-sub);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
  max-width: 148px;
  outline: none;
  transition: border-color 0.14s ease, background 0.14s ease, opacity 0.14s ease;
}

.scu-group-pill:hover:not(:disabled) {
  border-color: var(--scu-accent);
  color: var(--scu-text);
}

.scu-group-pill:disabled {
  cursor: not-allowed;
  opacity: 0.72;
}

.scu-group-pill--0,
.scu-group-pill--1,
.scu-group-pill--2,
.scu-group-pill--3,
.scu-group-pill--4,
.scu-group-pill--5 {
  font-weight: 600;
  color: var(--scu-group-pill-fg, var(--scu-accent));
  background: color-mix(in srgb, var(--scu-group-pill-fg, var(--scu-accent)) 13%, transparent);
  border-color: color-mix(in srgb, var(--scu-group-pill-fg, var(--scu-accent)) 36%, transparent);
}

.scu-group-pill--0 { --scu-group-pill-fg: #2563eb; }
.scu-group-pill--1 { --scu-group-pill-fg: #7c3aed; }
.scu-group-pill--2 { --scu-group-pill-fg: #0d9488; }
.scu-group-pill--3 { --scu-group-pill-fg: #d97706; }
.scu-group-pill--4 { --scu-group-pill-fg: #db2777; }
.scu-group-pill--5 { --scu-group-pill-fg: #0284c7; }

.scu-group-pill.is-locked {
  opacity: 0.85;
}

.scu-group-pill option {
  background: var(--scu-menu-bg);
  color: var(--scu-text);
}

/* 选课课程属性与课程类别混合筛选 */
.scu-grab-cat-row {
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
}

.scu-grab-cat-label {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, var(--scu-text-sub));
  white-space: nowrap;
}

.scu-grab-cat-select {
  height: 30px;
  padding: 0 8px;
  font-size: 12px;
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
}

.scu-grab-filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 7px 14px;
  border-bottom: 1px solid var(--scu-border-subtle);
  background: var(--scu-surface-sub);
  flex-shrink: 0;
  box-sizing: border-box;
}

.scu-grab-filter-chips {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
  flex: 1 1 180px;
}

.scu-grab-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  corner-shape: round;
  border: 1px solid var(--scu-border);
  background: var(--scu-surface);
  color: var(--scu-text-sub);
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 0.14s ease, background 0.14s ease, color 0.14s ease;
}

.scu-grab-filter-chip:hover {
  border-color: var(--scu-accent-border);
  color: var(--scu-text);
}

.scu-grab-filter-chip.is-active {
  border-color: var(--scu-accent-border);
  background: var(--scu-accent-soft);
  color: var(--scu-accent);
  font-weight: 600;
}

.scu-grab-filter-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  max-width: 100%;
}

.scu-grab-filter-select {
  height: 26px;
  padding: 0 8px;
  font-size: 11.5px;
  max-width: 170px;
  min-width: 116px;
  box-sizing: border-box;
}

.scu-grab-cat-badge {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scu-badge--teal {
  color: #0f766e;
  background: color-mix(in srgb, #0d9488 12%, transparent);
  border-color: color-mix(in srgb, #0d9488 28%, transparent);
}

.scu-root[data-scu-theme="dark"] .scu-badge--teal {
  color: #5eead4;
  background: color-mix(in srgb, #14b8a6 16%, transparent);
  border-color: color-mix(in srgb, #14b8a6 34%, transparent);
}

@media (prefers-color-scheme: dark) {
  .scu-root[data-scu-theme="auto"] .scu-badge--teal,
  .scu-root:not([data-scu-theme]) .scu-badge--teal {
    color: #5eead4;
    background: color-mix(in srgb, #14b8a6 16%, transparent);
    border-color: color-mix(in srgb, #14b8a6 34%, transparent);
  }
}

@media (max-width: 600px) {
  .scu-grab-cat-row {
    grid-template-columns: 1fr;
    gap: 4px;
  }
  .scu-grab-filter-right {
    width: 100%;
  }
  .scu-grab-filter-select {
    flex: 1;
    max-width: none;
  }
}
`
