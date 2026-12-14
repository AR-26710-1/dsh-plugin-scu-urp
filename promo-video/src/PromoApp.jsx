import React, { useState, useEffect, useRef } from 'react'
import { DshShell } from './DshShell.jsx'
import { ScuIcon } from '../../src/client/icons.jsx'
import { mockDb } from './mockFetch.js'

const STAGE_W = 1920
const STAGE_H = 1080

// 精致 Screen Studio 风格矢量鼠标指针
function StudioCursor({ x, y, visible, scale = 1, tilt = 0, grabbing = false }) {
  if (!visible) return null
  return (
    <div
      style={{
        position: 'fixed',
        left: 0,
        top: 0,
        transform: `translate3d(${x}px, ${y}px, 0) scale(${scale}) rotate(${tilt}deg)`,
        transformOrigin: '4px 4px',
        pointerEvents: 'none',
        zIndex: 9999,
        filter: 'drop-shadow(0 8px 16px rgba(15, 23, 42, 0.36)) drop-shadow(0 2px 4px rgba(15, 23, 42, 0.25))',
      }}
    >
      {grabbing ? (
        <svg width="38" height="38" viewBox="0 0 36 36" fill="none">
          <circle cx="18" cy="18" r="13" fill="#2563eb" fillOpacity="0.18" stroke="#2563eb" strokeWidth="2.2" />
          <circle cx="18" cy="18" r="5" fill="#2563eb" stroke="#ffffff" strokeWidth="2" />
        </svg>
      ) : (
        <svg width="40" height="44" viewBox="0 0 32 36" fill="none">
          <path
            d="M4.5 3.2L26.5 18.8C27.5 19.5 27.1 21.1 25.9 21.3L16.4 22.8L11.5 31.1C10.9 32.1 9.4 31.8 9.2 30.6L3.2 4.8C2.9 3.6 3.5 2.5 4.5 3.2Z"
            fill="#0f172a"
            stroke="#ffffff"
            strokeWidth="2.4"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </div>
  )
}

// 点击涟漪波纹 + 高亮脉冲光圈
function ClickRipples({ ripples }) {
  if (!ripples || ripples.length === 0) return null
  return (
    <>
      {ripples.map((r) => {
        const p = Math.max(0, Math.min(1, r.progress))
        const ease = 1 - Math.pow(1 - p, 3)
        const outerSize = 24 + ease * 110
        const innerSize = 14 + ease * 58
        const opacity = Math.max(0, (1 - p) * 0.9)
        const color = r.color || '#2563eb'
        return (
          <React.Fragment key={r.id}>
            <div
              style={{
                position: 'fixed',
                left: r.x - outerSize / 2,
                top: r.y - outerSize / 2,
                width: outerSize,
                height: outerSize,
                borderRadius: '50%',
                border: `3px solid ${color}`,
                background: `${color}22`,
                opacity,
                pointerEvents: 'none',
                zIndex: 9990,
              }}
            />
            <div
              style={{
                position: 'fixed',
                left: r.x - innerSize / 2,
                top: r.y - innerSize / 2,
                width: innerSize,
                height: innerSize,
                borderRadius: '50%',
                background: color,
                opacity: Math.max(0, (1 - p * 1.45) * 0.55),
                pointerEvents: 'none',
                zIndex: 9991,
              }}
            />
          </React.Fragment>
        )
      })}
    </>
  )
}

// 聚焦元素高亮外框（在点击前或放大展示时柔和圈出关键区域）
function SpotlightRing({ spotlight }) {
  if (!spotlight || spotlight.opacity <= 0.01) return null
  const { x, y, w, h, opacity, color = '#2563eb', radius = 12, label = '' } = spotlight
  return (
    <div
      style={{
        position: 'fixed',
        left: x - 6,
        top: y - 6,
        width: w + 12,
        height: h + 12,
        borderRadius: radius + 4,
        border: `2.5px solid ${color}`,
        boxShadow: `0 0 0 6px ${color}24, 0 0 28px ${color}45`,
        opacity,
        pointerEvents: 'none',
        zIndex: 9980,
      }}
    >
      {label && (
        <div
          style={{
            position: 'absolute',
            top: -34,
            left: '50%',
            transform: 'translateX(-50%)',
            whiteSpace: 'nowrap',
            padding: '4px 12px',
            borderRadius: 999,
            background: color,
            color: '#fff',
            fontSize: 12.5,
            fontWeight: 650,
            boxShadow: '0 6px 16px rgba(15, 23, 42, 0.22)',
          }}
        >
          {label}
        </div>
      )}
    </div>
  )
}

// 顶部极简苹果风格章节胶囊
function ChapterPill({ caption, isDark }) {
  if (!caption || caption.opacity <= 0.01) return null
  return (
    <div
      style={{
        position: 'fixed',
        top: 24,
        left: '50%',
        transform: `translate3d(-50%, ${(1 - caption.opacity) * -14}px, 0)`,
        opacity: caption.opacity,
        zIndex: 9950,
        pointerEvents: 'none',
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '10px 22px',
        borderRadius: 999,
        background: isDark ? 'rgba(15, 23, 42, 0.82)' : 'rgba(255, 255, 255, 0.88)',
        backdropFilter: 'blur(18px)',
        border: isDark ? '1px solid rgba(255, 255, 255, 0.14)' : '1px solid rgba(15, 23, 42, 0.10)',
        boxShadow: '0 12px 32px rgba(15, 23, 42, 0.16)',
      }}
    >
      {caption.tag && (
        <span
          style={{
            padding: '3px 10px',
            borderRadius: 999,
            fontSize: 12,
            fontWeight: 700,
            background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
            color: '#fff',
            letterSpacing: '0.02em',
          }}
        >
          {caption.tag}
        </span>
      )}
      <span
        style={{
          fontSize: 16,
          fontWeight: 700,
          color: isDark ? '#f8fafc' : '#0f172a',
          letterSpacing: '-0.01em',
        }}
      >
        {caption.title}
      </span>
      {caption.sub && (
        <span
          style={{
            fontSize: 13.5,
            fontWeight: 500,
            color: isDark ? '#94a3b8' : '#64748b',
            paddingLeft: 8,
            borderLeft: isDark ? '1px solid rgba(255,255,255,0.16)' : '1px solid rgba(15,23,42,0.12)',
          }}
        >
          {caption.sub}
        </span>
      )}
    </div>
  )
}

// 片头 Hook 封面层（支持主宣传片 & 选课抢课番外续集双模式）
function IntroOverlay({ progress, episode = 'main' }) {
  if (progress <= 0 || progress >= 1) return null
  const fadeIn = Math.min(1, progress / 0.18)
  const fadeOut = progress > 0.78 ? Math.max(0, 1 - (progress - 0.78) / 0.22) : 1
  const opacity = fadeIn * fadeOut
  const scale = 0.94 + Math.min(1, progress / 0.3) * 0.06 + (progress > 0.78 ? (progress - 0.78) * 0.25 : 0)

  const isGrab = episode === 'grab'
  const topTag = isGrab ? '川大教务 DSH 插件 · 隐藏王牌篇 (番外续集)' : 'DeepSeek Harness 官方生态插件 · v1.2.0'
  const mainTitle = isGrab ? '智能选课与自动抢课引擎' : '四川大学教务与微服务助手'
  const subTitle = isGrab
    ? '多批次课程检索 × 定时卡点开抢 × SSE 实时日志流'
    : '高颜值可视化插件工作台 × 自然语言 Agent 双模联动'
  const pills = isGrab
    ? ['多阶段快速检索 / 课程号直添', '优先级任务队列', '随机抖动防风控', 'SSE 实时余量日志终端']
    : ['DSH 原生双主题工作台', 'What-If 保研 GPA 模拟', '20 大 Agent 工具联动', '竹云免密扫码保活']

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9970,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background:
          'radial-gradient(circle at 22% 20%, rgba(59, 130, 246, 0.22), transparent 44%), radial-gradient(circle at 78% 78%, rgba(99, 102, 241, 0.22), transparent 46%), linear-gradient(135deg, #f8fafc 0%, #eef2ff 50%, #f1f5f9 100%)',
        opacity,
        pointerEvents: 'none',
      }}
    >
      <div
        style={{
          transform: `scale(${scale})`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          textAlign: 'center',
          maxWidth: 1120,
        }}
      >
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 10,
            padding: '8px 18px',
            borderRadius: 999,
            background: 'rgba(255, 255, 255, 0.85)',
            border: '1px solid rgba(37, 99, 235, 0.20)',
            boxShadow: '0 8px 24px rgba(37, 99, 235, 0.10)',
            marginBottom: 28,
            fontSize: 15,
            fontWeight: 650,
            color: '#2563eb',
          }}
        >
          <span>{topTag}</span>
        </div>

        <div
          style={{
            width: 96,
            height: 96,
            borderRadius: 26,
            background: isGrab ? 'linear-gradient(135deg, #1d4ed8, #4f46e5)' : 'linear-gradient(135deg, #0f172a, #1e293b)',
            color: '#ffffff',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: '0 24px 50px rgba(15, 23, 42, 0.26), 0 0 0 8px rgba(37, 99, 235, 0.10)',
            marginBottom: 28,
          }}
        >
          <ScuIcon size={54} />
        </div>

        <h1
          style={{
            fontSize: 64,
            fontWeight: 800,
            letterSpacing: '-0.03em',
            lineHeight: 1.15,
            color: '#0f172a',
            marginBottom: 18,
          }}
        >
          {mainTitle}
        </h1>

        <p
          style={{
            fontSize: 28,
            fontWeight: 500,
            color: '#475569',
            marginBottom: 38,
          }}
        >
          {subTitle}
        </p>

        <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', justifyContent: 'center' }}>
          {pills.map((p, idx) => {
            const pOp = Math.max(0, Math.min(1, (progress - 0.16 - idx * 0.06) / 0.14))
            return (
              <div
                key={p}
                style={{
                  padding: '10px 20px',
                  borderRadius: 14,
                  background: 'rgba(255, 255, 255, 0.90)',
                  border: '1px solid rgba(15, 23, 42, 0.08)',
                  boxShadow: '0 8px 20px rgba(15, 23, 42, 0.06)',
                  fontSize: 16,
                  fontWeight: 650,
                  color: '#1e293b',
                  opacity: pOp,
                  transform: `translateY(${(1 - pOp) * 14}px)`,
                }}
              >
                {p}
              </div>
            )
          })}
        </div>

        <div
          style={{
            marginTop: 42,
            fontSize: 13.5,
            color: '#64748b',
            fontWeight: 500,
            opacity: Math.max(0, Math.min(1, (progress - 0.25) / 0.2)),
          }}
        >
          声明：本视频中川大插件面板为真实前端组件渲染；宿主（DeepSeek Harness）及 QQ 等界面为模拟演示，请以官方实际版本为准
        </div>
      </div>
    </div>
  )
}

// 片尾 Outro 优势全景总结层
function OutroOverlay({ progress, episode = 'main' }) {
  if (progress <= 0) return null
  const op = Math.min(1, progress / 0.22)
  const isGrab = episode === 'grab'
  const cards = isGrab
    ? [
        { badge: '精准检索', title: '多选课批次检索 & 课程号直添', desc: '覆盖补退选、培养方案、院系与公选课，支持实时余量查看与一键入队' },
        { badge: '智能队列', title: '多课优先级排序 & 自动切换', desc: '自由调整心仪课程优先级，命中即刻绿标锁定并自动续抢后续目标' },
        { badge: '安全策略', title: '定时卡点开抢 & 随机抖动间隔', desc: '精准倒计时自动出击，自定义轮询频率与拟人随机抖动降低风控风险' },
        { badge: '全程可视', title: 'SSE 实时日志流 & 异常熔断', desc: '毫秒级滚动展示每次余量探测与选课回执，深浅双主题原生适配' },
      ]
    : [
        { badge: 'UI 工作台', title: '7 大核心模块 0ms 秒开', desc: '双校区课表、保研 GPA 模拟、自习室矩阵、电费与一卡通全栈集成' },
        { badge: 'Agent 联动', title: '20 个 Cordis 智能工具', desc: '一句话查成绩、添待办、查电费与自习室，与左侧看板实时同步' },
        { badge: '跨端延伸', title: '联动 QQ 机器人远程提醒', desc: '接入 QQ 机器人自动推送待办截止、早八课程、考试倒计时与远程查询' },
        { badge: '原生体验', title: '100% 映射 DSH 官方 Token', desc: '浅/深双主题零违和融合，竹云微信扫码免密登录与后台心跳保活' },
      ]

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9970,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background:
          'radial-gradient(circle at 25% 22%, rgba(59, 130, 246, 0.28), transparent 45%), radial-gradient(circle at 75% 75%, rgba(16, 185, 129, 0.20), transparent 45%), rgba(10, 14, 24, 0.92)',
        backdropFilter: 'blur(20px)',
        opacity: op,
        color: '#f8fafc',
        pointerEvents: 'none',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 16 }}>
        <div
          style={{
            width: 54,
            height: 54,
            borderRadius: 16,
            background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: '#fff',
            boxShadow: '0 12px 30px rgba(37, 99, 235, 0.45)',
          }}
        >
          <ScuIcon size={32} />
        </div>
        <div style={{ textAlign: 'left' }}>
          <div style={{ fontSize: 38, fontWeight: 800, letterSpacing: '-0.02em', lineHeight: 1.1 }}>
            dsh-plugin-scu-urp
          </div>
          <div style={{ fontSize: 16, color: '#94a3b8', marginTop: 4 }}>
            把整座四川大学教务与校园服务，装进 DeepSeek Harness
          </div>
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, 490px)',
          gap: 18,
          marginTop: 26,
          marginBottom: 34,
        }}
      >
        {cards.map((c, idx) => {
          const cOp = Math.max(0, Math.min(1, (progress - 0.12 - idx * 0.08) / 0.18))
          return (
            <div
              key={c.title}
              style={{
                padding: '22px 24px',
                borderRadius: 18,
                background: 'rgba(255, 255, 255, 0.06)',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                opacity: cOp,
                transform: `translateY(${(1 - cOp) * 18}px)`,
              }}
            >
              <span
                style={{
                  display: 'inline-block',
                  padding: '3px 10px',
                  borderRadius: 999,
                  fontSize: 12,
                  fontWeight: 700,
                  background: 'rgba(96, 165, 250, 0.18)',
                  color: '#60a5fa',
                  marginBottom: 10,
                }}
              >
                {c.badge}
              </span>
              <div style={{ fontSize: 20, fontWeight: 700, marginBottom: 6, color: '#ffffff' }}>{c.title}</div>
              <div style={{ fontSize: 14, color: '#cbd5e1', lineHeight: 1.55 }}>{c.desc}</div>
            </div>
          )
        })}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 18,
          padding: '12px 26px',
          borderRadius: 999,
          background: 'rgba(255, 255, 255, 0.08)',
          border: '1px solid rgba(255, 255, 255, 0.15)',
          fontSize: 15,
          color: '#e2e8f0',
          fontWeight: 600,
        }}
      >
        <span>MIT Open Source</span>
        <span style={{ opacity: 0.4 }}>·</span>
        <span style={{ color: '#60a5fa' }}>github.com/AR-26710-1/dsh-plugin-scu-urp</span>
        <span style={{ opacity: 0.4 }}>·</span>
        <span>v1.2.0 现已可用</span>
      </div>

      <div style={{ marginTop: 18, fontSize: 12.5, color: '#94a3b8' }}>
        ※ 演示数据已脱敏；DeepSeek Harness 宿主及 QQ 等第三方界面为模拟示意，一切请以官方实际界面为准
      </div>
    </div>
  )
}

// 动感节奏过场卡（Apple Keynote 风格极简大字呼吸转场，打破节奏单调）
function BeatCardOverlay({ beat, isDark }) {
  if (!beat || beat.progress <= 0 || beat.progress >= 1) return null
  const p = beat.progress
  const fadeIn = Math.min(1, p / 0.22)
  const fadeOut = p > 0.76 ? Math.max(0, 1 - (p - 0.76) / 0.24) : 1
  const op = fadeIn * fadeOut
  const sc = 0.92 + Math.min(1, p / 0.35) * 0.08 + (p > 0.76 ? (p - 0.76) * 0.16 : 0)

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9960,
        pointerEvents: 'none',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        background: isDark ? 'rgba(10, 14, 24, 0.80)' : 'rgba(244, 247, 252, 0.82)',
        backdropFilter: 'blur(24px)',
        opacity: op,
      }}
    >
      <div
        style={{
          transform: `scale(${sc})`,
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: 14,
        }}
      >
        {beat.badge && (
          <span
            style={{
              padding: '5px 15px',
              borderRadius: 999,
              fontSize: 13.5,
              fontWeight: 700,
              background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
              color: '#ffffff',
              letterSpacing: '0.04em',
              boxShadow: '0 8px 24px rgba(37, 99, 235, 0.30)',
            }}
          >
            {beat.badge}
          </span>
        )}
        <div
          style={{
            fontSize: 54,
            fontWeight: 800,
            letterSpacing: '-0.03em',
            color: isDark ? '#f8fafc' : '#0f172a',
            lineHeight: 1.15,
          }}
        >
          {beat.title}
        </div>
        {beat.subtitle && (
          <div style={{ fontSize: 22, fontWeight: 500, color: isDark ? '#94a3b8' : '#475569' }}>
            {beat.subtitle}
          </div>
        )}
      </div>
    </div>
  )
}

// 生态延伸：DSH Agent × QQ 机器人跨端远程提醒演示浮层
function QqBotExtensionOverlay({ qqState, isDark }) {
  if (!qqState || qqState.opacity <= 0.01) return null
  const { opacity = 0, slide = 0, step = 0, stepProgress = 1 } = qqState
  const easeSlide = 1 - Math.pow(1 - Math.max(0, Math.min(1, slide)), 3)

  const qqMessages = [
    {
      minStep: 1,
      role: 'bot',
      tag: '待办截止提醒',
      tagColor: '#f59e0b',
      time: '08:00',
      title: '🔔 随堂作业待办提醒',
      lines: [
        '课程：《编译原理》',
        '内容：本周五前提交语法分析实验报告',
        '状态：待完成 · 已与 DSH 课表实时同步',
      ],
    },
    {
      minStep: 2,
      role: 'bot',
      tag: '早八课程提醒',
      tagColor: '#2563eb',
      time: '08:00',
      title: '📅 今日首节上课指引',
      lines: [
        '课程：编译原理 (第 1-2 节 · 08:15-09:55)',
        '教室：江安校区 一教A座 A204 · 陈志远',
        '提示：距离上课还有 15 分钟，别忘带电脑',
      ],
    },
    {
      minStep: 3,
      role: 'bot',
      tag: '期末考试倒计时',
      tagColor: '#ef4444',
      time: '08:01',
      title: '📝 近期考试安排预警',
      lines: [
        '《编译原理》 · 12/28 09:00 · A204 · 18号座 (剩21天)',
        '《操作系统》 · 12/30 14:30 · B305 · 09号座 (剩23天)',
      ],
    },
    {
      minStep: 4,
      role: 'user',
      time: '08:02',
      text: '顺便查下我们宿舍现在还剩多少电费？',
    },
    {
      minStep: 5,
      role: 'bot',
      tag: '远程工具反查',
      tagColor: '#10b981',
      time: '08:02',
      title: '⚡ 西园12舍 3单元 402室 · 实时电费',
      lines: [
        '空调动力电：68.40 度 (约 ¥37.37)',
        '宿舍照明电：42.15 度 (约 ¥23.03) · 预计可用 32 天',
      ],
    },
  ]

  const visibleMsgs = qqMessages.filter((m) => step >= m.minStep)

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9930,
        pointerEvents: 'none',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        opacity,
        background: isDark
          ? 'rgba(9, 13, 22, 0.72)'
          : 'rgba(15, 23, 42, 0.34)',
        backdropFilter: 'blur(10px)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 38,
          transform: `translate3d(0, ${(1 - easeSlide) * 32}px, 0) scale(${0.95 + easeSlide * 0.05})`,
        }}
      >
        {/* 左侧：DSH 插件数据桥接与定时策略卡片 */}
        <div
          data-promo-id="qq-bridge-card"
          style={{
            width: 520,
            borderRadius: 22,
            padding: '28px 28px',
            background: isDark ? 'rgba(20, 24, 34, 0.96)' : 'rgba(255, 255, 255, 0.96)',
            border: isDark ? '1px solid rgba(255,255,255,0.14)' : '1px solid rgba(15,23,42,0.10)',
            boxShadow: '0 28px 70px rgba(15, 23, 42, 0.28)',
            color: isDark ? '#f1f5f9' : '#0f172a',
            display: 'flex',
            flexDirection: 'column',
            gap: 18,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 13,
                  background: 'linear-gradient(135deg, #2563eb, #4f46e5)',
                  color: '#fff',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 8px 20px rgba(37, 99, 235, 0.35)',
                }}
              >
                <ScuIcon size={24} />
              </div>
              <div>
                <div style={{ fontSize: 18, fontWeight: 750 }}>DSH Agent × QQ 机器人桥接</div>
                <div style={{ fontSize: 12.5, color: isDark ? '#94a3b8' : '#64748b', marginTop: 2 }}>
                  接入 NapCat / QQ Bot MCP · 离开电脑也能实时掌控
                </div>
              </div>
            </div>
            <span
              style={{
                padding: '4px 10px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: 700,
                background: 'rgba(16, 185, 129, 0.14)',
                color: '#10b981',
                border: '1px solid rgba(16, 185, 129, 0.28)',
              }}
            >
              ● 在线推送中
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              padding: '16px',
              borderRadius: 14,
              background: isDark ? 'rgba(255,255,255,0.04)' : '#f8fafc',
              border: isDark ? '1px solid rgba(255,255,255,0.08)' : '1px solid rgba(15,23,42,0.07)',
            }}
          >
            <div style={{ fontSize: 12.5, fontWeight: 700, color: '#2563eb' }}>已激活的跨端自动化触发器</div>
            {[
              { name: '随堂待办截止预警', tool: 'scu_get_todos → send_private_msg', active: step >= 1, color: '#f59e0b' },
              { name: '每日早八课表与教室推送', tool: 'scu_get_schedule → 提前 15 分钟', active: step >= 2, color: '#2563eb' },
              { name: '期末考试倒计时 & 考位提醒', tool: 'scu_get_exams → 自动播报', active: step >= 3, color: '#ef4444' },
              { name: '手机 QQ 对话远程查电费/成绩', tool: 'QQ 指令 → DSH Agent 实时执行', active: step >= 4, color: '#10b981' },
            ].map((rule) => (
              <div
                key={rule.name}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: rule.active
                    ? isDark ? 'rgba(37,99,235,0.14)' : '#ffffff'
                    : 'transparent',
                  border: rule.active
                    ? `1px solid ${rule.color}44`
                    : '1px solid transparent',
                  boxShadow: rule.active ? '0 4px 14px rgba(15, 23, 42, 0.06)' : 'none',
                  transition: 'all 0.25s ease',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span
                    style={{
                      width: 9,
                      height: 9,
                      borderRadius: '50%',
                      background: rule.active ? rule.color : '#94a3b8',
                      boxShadow: rule.active ? `0 0 10px ${rule.color}` : 'none',
                    }}
                  />
                  <div>
                    <div style={{ fontSize: 13.5, fontWeight: 650 }}>{rule.name}</div>
                    <div style={{ fontSize: 11.5, color: isDark ? '#94a3b8' : '#64748b', fontFamily: 'ui-monospace, monospace' }}>
                      {rule.tool}
                    </div>
                  </div>
                </div>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: rule.active ? rule.color : '#94a3b8' }}>
                  {rule.active ? '已触发 ✓' : '待命'}
                </span>
              </div>
            ))}
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              borderRadius: 12,
              background: 'linear-gradient(135deg, rgba(37,99,235,0.10), rgba(79,70,229,0.10))',
              border: '1px solid rgba(37,99,235,0.20)',
              fontSize: 13,
              fontWeight: 600,
              color: isDark ? '#93c5fd' : '#1d4ed8',
            }}
          >
            <span>🔌 即插即用 · 无需额外开发客户端</span>
            <span>数据全程本地加密流转</span>
          </div>
        </div>

        {/* 中间动态连接数据流箭头 */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
          <div
            style={{
              padding: '6px 14px',
              borderRadius: 999,
              background: 'linear-gradient(135deg, #0099ff, #2563eb)',
              color: '#fff',
              fontSize: 12.5,
              fontWeight: 700,
              boxShadow: '0 8px 24px rgba(0, 153, 255, 0.40)',
            }}
          >
            实时双向同步 ⇄
          </div>
          <svg width="78" height="24" viewBox="0 0 78 24" fill="none">
            <path d="M4 12H72" stroke="#38bdf8" strokeWidth="3" strokeDasharray="6 5" strokeLinecap="round" />
            <path d="M64 5L73 12L64 19" stroke="#38bdf8" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>

        {/* 右侧：高拟真手机端 QQ 9 / NTQQ 极简风格聊天预览框 */}
        <div
          data-promo-id="qq-phone-frame"
          style={{
            width: 448,
            height: 756,
            borderRadius: 42,
            padding: 11,
            background: '#111827',
            boxShadow: '0 34px 80px rgba(15, 23, 42, 0.45), 0 0 0 2px rgba(255,255,255,0.14) inset',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <div
            style={{
              flex: 1,
              borderRadius: 32,
              overflow: 'hidden',
              background: '#f1f2f5',
              display: 'flex',
              flexDirection: 'column',
              color: '#111827',
            }}
          >
            {/* 贴近真实 QQ 9 极简纯白导航顶栏 */}
            <div
              style={{
                background: '#ffffff',
                borderBottom: '1px solid rgba(0, 0, 0, 0.06)',
                padding: '12px 16px 11px',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 11.5, fontWeight: 600, color: '#111827', marginBottom: 10 }}>
                <span>08:02</span>
                <div style={{ width: 78, height: 18, borderRadius: 999, background: '#111827' }} />
                <span>5G · 98%</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#111827', fontSize: 14, fontWeight: 600 }}>
                  <span style={{ fontSize: 18, lineHeight: 1 }}>‹</span>
                  <span style={{ padding: '1px 7px', borderRadius: 999, background: '#f1f2f5', fontSize: 11.5, color: '#4b5563' }}>3</span>
                </div>
                <div style={{ textAlign: 'center' }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: '#111827', lineHeight: 1.2 }}>川大教务小助手</div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10.5, color: '#6b7280', marginTop: 2 }}>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#22c55e' }} />
                    <span>QQ 机器人在线 · 已桥接 DSH</span>
                  </div>
                </div>
                <div style={{ fontSize: 17, color: '#374151', letterSpacing: 1, fontWeight: 700 }}>···</div>
              </div>
            </div>

            {/* 真实 QQ 风格双侧头像气泡流 */}
            <div
              style={{
                flex: 1,
                padding: '12px 12px',
                display: 'flex',
                flexDirection: 'column',
                gap: 11,
                overflowY: 'hidden',
              }}
            >
              <div style={{ textAlign: 'center', fontSize: 10.5, color: '#9ca3af', marginBottom: -2 }}>今天 08:00</div>

              {visibleMsgs.map((m, idx) => {
                const isLatest = m.minStep === step
                const mp = isLatest ? Math.max(0, Math.min(1, stepProgress)) : 1
                const mEase = 1 - Math.pow(1 - mp, 3)
                const animStyle = {
                  opacity: mEase,
                  transform: `translate3d(0, ${(1 - mEase) * 18}px, 0) scale(${0.96 + mEase * 0.04})`,
                }
                return m.role === 'user' ? (
                  <div key={idx} style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'flex-start', gap: 8, ...animStyle }}>
                    <div
                      style={{
                        maxWidth: '78%',
                        padding: '9px 13px',
                        borderRadius: '14px 4px 14px 14px',
                        background: '#0099ff',
                        color: '#ffffff',
                        fontSize: 13,
                        lineHeight: 1.48,
                        boxShadow: '0 2px 8px rgba(0, 153, 255, 0.22)',
                      }}
                    >
                      {m.text}
                    </div>
                    <div
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: '50%',
                        background: '#1f2937',
                        color: '#fff',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 12.5,
                        fontWeight: 700,
                        flexShrink: 0,
                      }}
                    >
                      林
                    </div>
                  </div>
                ) : (
                  <div key={idx} style={{ display: 'flex', justifyContent: 'flex-start', alignItems: 'flex-start', gap: 8, ...animStyle }}>
                    <div
                      style={{
                        width: 32,
                        height: 32,
                        borderRadius: '50%',
                        background: 'linear-gradient(135deg, #2563eb, #1d4ed8)',
                        color: '#ffffff',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                        boxShadow: '0 2px 6px rgba(37, 99, 235, 0.25)',
                      }}
                    >
                      <ScuIcon size={18} />
                    </div>
                    <div
                      style={{
                        maxWidth: '82%',
                        background: '#ffffff',
                        borderRadius: '4px 14px 14px 14px',
                        padding: '9px 12px',
                        boxShadow: '0 1px 4px rgba(0, 0, 0, 0.05)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                        <span
                          style={{
                            padding: '1px 6px',
                            borderRadius: 4,
                            fontSize: 10,
                            fontWeight: 700,
                            background: `${m.tagColor}18`,
                            color: m.tagColor,
                          }}
                        >
                          {m.tag}
                        </span>
                        <span style={{ fontSize: 12.5, fontWeight: 700, color: '#111827' }}>{m.title}</span>
                      </div>
                      {m.lines.map((ln, li) => (
                        <div key={li} style={{ fontSize: 11.8, color: '#374151', lineHeight: 1.5 }}>
                          {ln}
                        </div>
                      ))}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* 贴近真实手机 QQ 底部输入栏 */}
            <div
              style={{
                padding: '9px 12px 14px',
                background: '#f7f8fa',
                borderTop: '1px solid rgba(0, 0, 0, 0.06)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <div
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: '50%',
                  border: '1.5px solid #6b7280',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 12,
                  color: '#4b5563',
                }}
              >
                🎙
              </div>
              <div
                style={{
                  flex: 1,
                  height: 34,
                  borderRadius: 999,
                  background: '#ffffff',
                  border: '1px solid rgba(0, 0, 0, 0.06)',
                  padding: '0 13px',
                  display: 'flex',
                  alignItems: 'center',
                  fontSize: 12,
                  color: '#9ca3af',
                }}
              >
                发消息查课表、电费、成绩...
              </div>
              <div style={{ fontSize: 18, color: '#4b5563' }}>☺</div>
              <div
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: '50%',
                  border: '1.5px solid #6b7280',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 16,
                  color: '#4b5563',
                  lineHeight: 1,
                }}
              >
                +
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

// 供 Agent 对话展示用的精美富文本回复卡片
function buildGradesReplyCard() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ fontWeight: 700, fontSize: 15 }}>川大成绩与保研 GPA 统计分析</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--dsw-alias-state-business-tertiary)',
            border: '1px solid rgba(37, 99, 235, 0.22)',
          }}
        >
          <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' }}>必修加权 GPA (保研)</div>
          <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--dsw-alias-state-business-primary)', marginTop: 2 }}>3.86</div>
          <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>16 门必修 · 59.5 学分</div>
        </div>
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--dsw-alias-bg-module-platform)',
            border: '1px solid var(--dsw-alias-border-l2)',
          }}
        >
          <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' }}>全科综合 GPA</div>
          <div style={{ fontSize: 24, fontWeight: 800, marginTop: 2 }}>3.83</div>
          <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>20 门修读 · 67.5 学分</div>
        </div>
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--dsw-alias-state-success-tertiary)',
            border: '1px solid rgba(16, 185, 129, 0.22)',
          }}
        >
          <div style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-secondary)' }}>保研必修均分</div>
          <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--dsw-alias-state-success-primary)', marginTop: 2 }}>89.94</div>
          <div style={{ fontSize: 11, color: 'var(--dsw-alias-label-secondary)' }}>近 4 学期持续攀升 ↗</div>
        </div>
      </div>
      <div style={{ fontSize: 13, color: 'var(--dsw-alias-label-secondary)' }}>
        最近学期亮点：<strong>算法设计与分析 95 (A)</strong> · <strong>数据结构与算法 94 (A)</strong> · <strong>计算机组成原理 93 (A)</strong>。已自动生成一次性 Excel/CSV 成绩单下载链接。
      </div>
    </div>
  )
}

function buildTodoReplyCard() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 15, color: 'var(--dsw-alias-state-success-primary)' }}>
        <span>✓ 已添加课程随堂待办并实时同步至插件课表</span>
      </div>
      <div
        style={{
          padding: '11px 14px',
          borderRadius: 10,
          background: 'var(--dsw-alias-state-warn-tertiary)',
          border: '1px solid rgba(245, 158, 11, 0.28)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div>
          <span
            style={{
              display: 'inline-block',
              padding: '2px 8px',
              borderRadius: 6,
              background: 'rgba(245, 158, 11, 0.18)',
              color: 'var(--dsw-alias-state-warn-label)',
              fontSize: 12,
              fontWeight: 700,
              marginRight: 8,
            }}
          >
            编译原理
          </span>
          <strong style={{ fontSize: 13.8 }}>本周五前提交语法分析实验报告</strong>
        </div>
        <span style={{ fontSize: 12, fontWeight: 650, color: 'var(--dsw-alias-state-warn-label)' }}>
          课表卡片角标已亮起 →
        </span>
      </div>
      <div style={{ fontSize: 12.8, color: 'var(--dsw-alias-label-secondary)' }}>
        已自动对齐课表课程名并写入本地持久化仓库 <code>data/todos.json</code>，切回左侧「川大教务 → 课表」即可直接查看与勾选。
      </div>
    </div>
  )
}

export function PromoApp() {
  const [theme, setTheme] = useState('light')
  const [activeApp, setActiveApp] = useState('chat')
  const [hasTodoBadge, setHasTodoBadge] = useState(false)
  const [camera, setCamera] = useState({ scale: 1, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 })
  const [cursor, setCursor] = useState({ x: 960, y: 540, visible: false, scale: 1, tilt: 0, grabbing: false })
  const [ripples, setRipples] = useState([])
  const [spotlight, setSpotlight] = useState(null)
  const [caption, setCaption] = useState(null)
  const [introProgress, setIntroProgress] = useState(0)
  const [outroProgress, setOutroProgress] = useState(0)
  const [episode, setEpisode] = useState('main')
  const [beat, setBeat] = useState(null)
  const [clockSec, setClockSec] = useState(0)
  const [qqState, setQqState] = useState(null)
  const [chatState, setChatState] = useState({ messages: [], inputText: '', inputFocused: false })
  const chatScrollRef = useRef(null)

  // 将真实控制接口暴露给 Playwright 导演引擎
  useEffect(() => {
    window.__PROMO__ = {
      setFrame(frameState) {
        if (frameState.t !== undefined) setClockSec(frameState.t)
        if (frameState.camera) setCamera(frameState.camera)
        if (frameState.cursor) setCursor(frameState.cursor)
        if (frameState.ripples !== undefined) setRipples(frameState.ripples)
        if (frameState.spotlight !== undefined) setSpotlight(frameState.spotlight)
        if (frameState.caption !== undefined) setCaption(frameState.caption)
        if (frameState.introProgress !== undefined) setIntroProgress(frameState.introProgress)
        if (frameState.outroProgress !== undefined) setOutroProgress(frameState.outroProgress)
        if (frameState.episode !== undefined) setEpisode(frameState.episode)
        if (frameState.beat !== undefined) setBeat(frameState.beat)
        if (frameState.qqState !== undefined) setQqState(frameState.qqState)
        if (frameState.theme !== undefined) setTheme(frameState.theme)
        if (frameState.activeApp !== undefined) setActiveApp(frameState.activeApp)
        if (frameState.hasTodoBadge !== undefined) setHasTodoBadge(frameState.hasTodoBadge)
      },
      setChat(next) {
        setChatState((prev) => {
          const merged = { ...prev, ...next }
          if (merged.messages) {
            merged.messages = merged.messages.map((m) => {
              if (m.cardType === 'grades') return { ...m, card: buildGradesReplyCard() }
              if (m.cardType === 'todo') return { ...m, card: buildTodoReplyCard() }
              return m
            })
          }
          return merged
        })
        requestAnimationFrame(() => {
          if (chatScrollRef.current) {
            chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight
          }
        })
      },
      addAgentTodo(courseName, title) {
        mockDb.addTodo(courseName, title)
        setHasTodoBadge(true)
        window.dispatchEvent(new Event('scu-todos-updated'))
      },
      syncTodosNow() {
        window.dispatchEvent(new Event('scu-todos-updated'))
      },
      // 在未缩放坐标系下查询任意元素的精准中心点与包围盒
      getStageRect(selectorOrFn) {
        let el = null
        if (typeof selectorOrFn === 'string') {
          el = document.querySelector(selectorOrFn)
        }
        if (!el) return null
        const stageEl = document.getElementById('promo-camera-stage')
        const prevTransform = stageEl ? stageEl.style.transform : ''
        if (stageEl) stageEl.style.transform = 'translate3d(0px, 0px, 0px) scale(1)'
        const r = el.getBoundingClientRect()
        if (stageEl) stageEl.style.transform = prevTransform
        return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }
      },
      // 按文本内容查找按钮或元素（返回未缩放坐标系包围盒）
      findByText(selector, textContains) {
        const list = Array.from(document.querySelectorAll(selector))
        const el = list.find((node) => {
          const rect = node.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && (node.textContent || '').includes(textContains)
        })
        if (!el) return null
        const stageEl = document.getElementById('promo-camera-stage')
        const prevTransform = stageEl ? stageEl.style.transform : ''
        if (stageEl) stageEl.style.transform = 'translate3d(0px, 0px, 0px) scale(1)'
        const r = el.getBoundingClientRect()
        if (stageEl) stageEl.style.transform = prevTransform
        return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }
      },
      clickByText(selector, textContains) {
        const list = Array.from(document.querySelectorAll(selector))
        const el = list.find((node) => {
          const rect = node.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && (node.textContent || '').includes(textContains)
        })
        if (el) {
          el.click()
          return true
        }
        return false
      },
      clickSelector(selector) {
        const el = document.querySelector(selector)
        if (el) {
          el.click()
          return true
        }
        return false
      },
      setInputValue(selector, val) {
        const el = document.querySelector(selector)
        if (!el) return false
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        nativeSetter.call(el, String(val))
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      },
      // 真实操作培养方案中的 range slider，触发 React onChange
      setRangeValue(index, val) {
        const sliders = Array.from(document.querySelectorAll('input[type="range"]')).filter(
          (el) => el.getBoundingClientRect().width > 0
        )
        const el = sliders[index]
        if (!el) return false
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
        nativeSetter.call(el, String(val))
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      },
      getRangeThumbStagePos(index) {
        const sliders = Array.from(document.querySelectorAll('input[type="range"]')).filter(
          (el) => el.getBoundingClientRect().width > 0
        )
        const el = sliders[index]
        if (!el) return null
        const stageEl = document.getElementById('promo-camera-stage')
        const prevTransform = stageEl ? stageEl.style.transform : ''
        if (stageEl) stageEl.style.transform = 'translate3d(0px, 0px, 0px) scale(1)'
        const r = el.getBoundingClientRect()
        if (stageEl) stageEl.style.transform = prevTransform
        const min = Number(el.min || 0)
        const max = Number(el.max || 100)
        const val = Number(el.value || 85)
        const ratio = (val - min) / (max - min || 1)
        const cx = r.left + 8 + ratio * Math.max(10, r.width - 16)
        const cy = r.top + r.height / 2
        return { x: r.left, y: r.top, w: r.width, h: r.height, cx, cy }
      },
      scrollPluginTo(topPx) {
        const root = document.querySelector('.dsh-main .scu-root')
        if (root) root.scrollTop = topPx
      },
      // 查询可见 SVG 图表热区在未缩放坐标系下的精确位置列表
      getChartNodes(selector) {
        const stageEl = document.getElementById('promo-camera-stage')
        const prevTransform = stageEl ? stageEl.style.transform : ''
        if (stageEl) stageEl.style.transform = 'translate3d(0px, 0px, 0px) scale(1)'
        const nodes = Array.from(document.querySelectorAll(selector))
          .map((el, idx) => {
            const r = el.getBoundingClientRect()
            return { idx, x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }
          })
          .filter((item) => item.w > 0 && item.h > 0)
        if (stageEl) stageEl.style.transform = prevTransform
        return nodes
      },
      // 真实触发 SVG 图表热区的 mouseover 事件，弹出原版交互 Tooltip
      hoverChartNode(selector, idx) {
        const nodes = Array.from(document.querySelectorAll(selector)).filter((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.height > 0
        })
        const target = nodes[idx]
        if (!target) return false
        target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }))
        return true
      },
      clearChartHover(selector) {
        const nodes = Array.from(document.querySelectorAll(selector))
        const first = nodes[0]
        if (first && first.closest('div')) {
          first.closest('div').dispatchEvent(new MouseEvent('mouseout', { bubbles: true }))
        }
      },
    }
  }, [])

  // 摄像机几何映射：支持缩放 + 聚焦 + 电影级 3D 透视倾斜
  const s = camera.scale || 1
  const rotX = camera.rotX || 0
  const rotY = camera.rotY || 0
  const rotZ = camera.rotZ || 0
  const rawTx = (STAGE_W / 2 - (camera.focusX ?? STAGE_W / 2)) * s
  const rawTy = (STAGE_H / 2 - (camera.focusY ?? STAGE_H / 2)) * s
  const maxTx = ((Math.max(1, s) - 1) * STAGE_W) / 2
  const maxTy = ((Math.max(1, s) - 1) * STAGE_H) / 2
  const tx = Math.max(-maxTx, Math.min(maxTx, rawTx))
  const ty = Math.max(-maxTy, Math.min(maxTy, rawTy))

  // 动态流动极光坐标（让静态舞台背景充满柔和生命力）
  const orb1X = 18 + Math.sin(clockSec * 0.25) * 9
  const orb1Y = 18 + Math.cos(clockSec * 0.21) * 7
  const orb2X = 82 + Math.cos(clockSec * 0.22) * 9
  const orb2Y = 80 + Math.sin(clockSec * 0.19) * 8

  // 将舞台坐标映射到当前屏幕可视坐标（供 Spotlight、Cursor、Ripple 与放大画面 100% 精准锁死）
  const toScreen = (px, py) => ({
    x: STAGE_W / 2 + (px - STAGE_W / 2) * s + tx,
    y: STAGE_H / 2 + (py - STAGE_H / 2) * s + ty,
  })

  const screenCursor = toScreen(cursor.x, cursor.y)
  const screenRipples = (ripples || []).map((r) => {
    const p = toScreen(r.x, r.y)
    return { ...r, x: p.x, y: p.y }
  })
  const screenSpotlight = spotlight
    ? (() => {
        const tl = toScreen(spotlight.x, spotlight.y)
        return {
          ...spotlight,
          x: tl.x,
          y: tl.y,
          w: spotlight.w * s,
          h: spotlight.h * s,
        }
      })()
    : null

  const isDark = theme === 'dark'

  return (
    <div
      style={{
        position: 'relative',
        width: STAGE_W,
        height: STAGE_H,
        overflow: 'hidden',
        perspective: '2200px',
        background: isDark
          ? `radial-gradient(circle at ${orb1X.toFixed(1)}% ${orb1Y.toFixed(1)}%, rgba(37, 99, 235, 0.30), transparent 46%), radial-gradient(circle at ${orb2X.toFixed(1)}% ${orb2Y.toFixed(1)}%, rgba(124, 58, 237, 0.24), transparent 48%), linear-gradient(135deg, #090d16 0%, #0f172a 55%, #111827 100%)`
          : `radial-gradient(circle at ${orb1X.toFixed(1)}% ${orb1Y.toFixed(1)}%, rgba(59, 130, 246, 0.22), transparent 46%), radial-gradient(circle at ${orb2X.toFixed(1)}% ${orb2Y.toFixed(1)}%, rgba(99, 102, 241, 0.20), transparent 48%), linear-gradient(135deg, #e7eef9 0%, #f2f5fc 48%, #e4eaf7 100%)`,
        transition: 'background 0.45s ease',
      }}
    >
      {/* 精致背景微点阵纹理 */}
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage: isDark
            ? 'radial-gradient(rgba(255,255,255,0.06) 1px, transparent 1px)'
            : 'radial-gradient(rgba(15,23,42,0.055) 1px, transparent 1px)',
          backgroundSize: '28px 28px',
          pointerEvents: 'none',
        }}
      />

      {/* 电影级 3D 透视 + 缩放摄像机舞台 */}
      <div
        id="promo-camera-stage"
        style={{
          width: STAGE_W,
          height: STAGE_H,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          paddingTop: 26,
          transformOrigin: '50% 50%',
          transformStyle: 'preserve-3d',
          transform: `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(4)}) rotateX(${rotX.toFixed(2)}deg) rotateY(${rotY.toFixed(2)}deg) rotateZ(${rotZ.toFixed(2)}deg)`,
          willChange: 'transform',
        }}
      >
        <DshShell
          theme={theme}
          activeApp={activeApp}
          onSelectApp={setActiveApp}
          onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
          chatState={{ ...chatState, scrollRef: chatScrollRef }}
          hasTodoBadge={hasTodoBadge}
        />
      </div>

      {/* 屏幕空间叠加层：QQ 生态延伸、聚焦光环、点击波纹、鼠标指针、章节浮标、片头片尾 */}
      <QqBotExtensionOverlay qqState={qqState} isDark={isDark} />
      <SpotlightRing spotlight={screenSpotlight} />
      <ClickRipples ripples={screenRipples} />
      <StudioCursor
        x={screenCursor.x}
        y={screenCursor.y}
        visible={cursor.visible}
        scale={cursor.scale}
        tilt={cursor.tilt}
        grabbing={cursor.grabbing}
      />
      <ChapterPill caption={caption} isDark={isDark} />

      {/* 全程常驻极简规范声明角标 */}
      {introProgress === 0 && outroProgress === 0 && (
        <div
          style={{
            position: 'fixed',
            right: 26,
            bottom: 16,
            zIndex: 9945,
            pointerEvents: 'none',
            padding: '5px 13px',
            borderRadius: 999,
            fontSize: 11.5,
            fontWeight: 550,
            letterSpacing: '0.01em',
            background: isDark ? 'rgba(15, 23, 42, 0.72)' : 'rgba(255, 255, 255, 0.78)',
            backdropFilter: 'blur(12px)',
            border: isDark ? '1px solid rgba(255, 255, 255, 0.10)' : '1px solid rgba(15, 23, 42, 0.08)',
            color: isDark ? '#94a3b8' : '#64748b',
          }}
        >
          ※ 演示画面为模拟运行环境，DeepSeek Harness 及 QQ 等界面请以官方实际版本为准
        </div>
      )}

      <BeatCardOverlay beat={beat} isDark={isDark} />
      <IntroOverlay progress={introProgress} episode={episode} />
      <OutroOverlay progress={outroProgress} episode={episode} />
    </div>
  )
}
