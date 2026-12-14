import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const distDir = path.join(__dirname, 'dist')
const outVideoRaw = path.join(distDir, 'video_silent.mp4')
const outSfxJson = path.join(distDir, 'sfx_events.json')

const FPS = Number(process.argv.find((a) => a.startsWith('--fps='))?.split('=')[1] || 60)
const STAGE_W = 1920
const STAGE_H = 1080

// 缓动函数库
const clamp01 = (v) => Math.max(0, Math.min(1, v))
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const easeOutQuart = (t) => 1 - Math.pow(1 - t, 4)
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3)
const easeOutBack = (t) => {
  const c1 = 1.70158
  const c3 = c1 + 1
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2)
}
const lerp = (a, b, t) => a + (b - a) * t

// 二次贝塞尔弧线路径（让鼠标移动优雅自然，绝不机械直线）
function quadBezier(p0, p1, t, arcBias = 0.16) {
  const dx = p1.x - p0.x
  const dy = p1.y - p0.y
  const dist = Math.hypot(dx, dy)
  const midX = (p0.x + p1.x) / 2
  const midY = (p0.y + p1.y) / 2
  const nx = dist > 1 ? -dy / dist : 0
  const ny = dist > 1 ? dx / dist : 0
  const offset = Math.min(125, dist * arcBias)
  const cx = midX + nx * offset
  const cy = midY + ny * offset
  const u = 1 - t
  return {
    x: u * u * p0.x + 2 * u * t * cx + t * t * p1.x,
    y: u * u * p0.y + 2 * u * t * cy + t * t * p1.y,
  }
}

function startStaticServer(rootDir) {
  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json',
  }
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || '/').split('?')[0]
      const rel = cleanUrl === '/' ? 'index.html' : cleanUrl.replace(/^\/+/, '')
      const fullPath = path.join(rootDir, rel)
      if (!fs.existsSync(fullPath)) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const ext = path.extname(fullPath)
      res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' })
      fs.createReadStream(fullPath).pipe(res)
    })
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port })
    })
  })
}

class PromoDirector {
  constructor(page, cdp, ffmpegStdin) {
    this.page = page
    this.cdp = cdp
    this.ffmpegStdin = ffmpegStdin

    this.frameIndex = 0
    this.time = 0
    this.sfxEvents = []
    this.ripples = []
    this.rippleSeq = 1

    this.state = {
      theme: 'light',
      activeApp: 'chat',
      hasTodoBadge: false,
      camera: { scale: 1, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
      cursor: { x: 1120, y: 580, visible: false, scale: 1, tilt: 0, grabbing: false },
      spotlight: null,
      caption: null,
      introProgress: 0,
      outroProgress: 0,
      beat: null,
      qqState: null,
    }
  }

  logSfx(type, extra = {}) {
    this.sfxEvents.push({ time: Number(this.time.toFixed(4)), type, ...extra })
  }

  spawnRipple(x, y, color = '#2563eb') {
    this.ripples.push({ id: this.rippleSeq++, x, y, color, bornAt: this.time, duration: 0.58 })
  }

  async renderSingleFrame() {
    const activeRipples = []
    for (const r of this.ripples) {
      const progress = (this.time - r.bornAt) / r.duration
      if (progress >= 0 && progress <= 1) {
        activeRipples.push({ id: r.id, x: r.x, y: r.y, color: r.color, progress })
      }
    }
    this.ripples = this.ripples.filter((r) => this.time - r.bornAt <= r.duration)

    const payload = {
      t: this.time,
      camera: this.state.camera,
      cursor: this.state.cursor,
      ripples: activeRipples,
      spotlight: this.state.spotlight,
      caption: this.state.caption,
      introProgress: this.state.introProgress,
      outroProgress: this.state.outroProgress,
      beat: this.state.beat,
      qqState: this.state.qqState,
      theme: this.state.theme,
      activeApp: this.state.activeApp,
      hasTodoBadge: this.state.hasTodoBadge,
    }

    await this.page.evaluate((st) => {
      window.__PROMO__.setFrame(st)
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, payload)

    const { data } = await this.cdp.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 95,
      fromSurface: true,
    })
    const buf = Buffer.from(data, 'base64')
    if (!this.ffmpegStdin.write(buf)) {
      await new Promise((resolve) => this.ffmpegStdin.once('drain', resolve))
    }

    this.frameIndex++
    this.time = this.frameIndex / FPS
    if (this.frameIndex % (FPS * 5) === 0) {
      console.log(`[Render] 已渲染 ${this.time.toFixed(1)}s (${this.frameIndex} 帧)`)
    }
  }

  async runSegment(durationSec, updater) {
    const totalFrames = Math.max(1, Math.round(durationSec * FPS))
    for (let i = 0; i < totalFrames; i++) {
      const p = totalFrames === 1 ? 1 : i / (totalFrames - 1)
      await updater(p, i, totalFrames)
      await this.renderSingleFrame()
    }
  }

  async hold(durationSec) {
    await this.runSegment(durationSec, () => {})
  }

  async setChapter(tag, title, sub) {
    this.state.caption = { tag, title, sub, opacity: 0 }
    await this.runSegment(0.28, (p) => {
      this.state.caption = { tag, title, sub, opacity: easeOutQuart(p) }
    })
  }

  async fadeOutChapter() {
    if (!this.state.caption) return
    const prev = { ...this.state.caption }
    await this.runSegment(0.24, (p) => {
      this.state.caption = { ...prev, opacity: Math.max(0, prev.opacity * (1 - p)) }
    })
    this.state.caption = null
  }

  // 动感大字过场卡（快速切换节奏）
  async playBeatCard({ badge, title, subtitle, duration = 1.35, onMidpoint }) {
    this.logSfx('whoosh', { dir: 'in' })
    let fired = false
    await this.runSegment(duration, async (p) => {
      this.state.beat = { badge, title, subtitle, progress: p }
      if (!fired && p >= 0.45) {
        fired = true
        if (onMidpoint) await onMidpoint()
      }
    })
    this.state.beat = null
  }

  // 电影级 3D 摄像机滑翔 / 推轨 / 俯冲（同时插值缩放、焦点与 3D 角度）
  async glideCamera({
    scale = 1.0,
    focusX = STAGE_W / 2,
    focusY = STAGE_H / 2,
    rotX = 0,
    rotY = 0,
    rotZ = 0,
    duration = 0.85,
    whoosh = false,
  }) {
    const sc = { ...this.state.camera }
    if (whoosh) this.logSfx('whoosh', { dir: scale >= sc.scale ? 'in' : 'out' })
    await this.runSegment(duration, (p) => {
      const e = easeInOutCubic(p)
      this.state.camera = {
        scale: lerp(sc.scale, scale, e),
        focusX: lerp(sc.focusX, focusX, e),
        focusY: lerp(sc.focusY, focusY, e),
        rotX: lerp(sc.rotX || 0, rotX, e),
        rotY: lerp(sc.rotY || 0, rotY, e),
        rotZ: lerp(sc.rotZ || 0, rotZ, e),
      }
    })
  }

  // 利落轻快点击（不重复大幅放大拉远，用于流畅衔接或已有构图内的点击）
  async briskClick({
    getRect,
    doClick,
    moveDur = 0.52,
    targetCam = null,
    spotlightLabel = '',
    spotlightColor = '#2563eb',
    holdAfter = 0.25,
    sound = 'click',
  }) {
    const rect = await getRect()
    if (!rect) return false
    const startCursor = { x: this.state.cursor.x, y: this.state.cursor.y }
    const startCam = { ...this.state.camera }
    this.state.cursor.visible = true

    await this.runSegment(moveDur, (p) => {
      const e = easeInOutCubic(p)
      const pt = quadBezier(startCursor, { x: rect.cx, y: rect.cy }, e, 0.12)
      const tilt = Math.sin(p * Math.PI) * (rect.cx >= startCursor.x ? 6 : -6)
      this.state.cursor = { ...this.state.cursor, x: pt.x, y: pt.y, tilt, scale: 1, grabbing: false }
      if (targetCam) {
        this.state.camera = {
          scale: lerp(startCam.scale, targetCam.scale ?? startCam.scale, e),
          focusX: lerp(startCam.focusX, targetCam.focusX ?? startCam.focusX, e),
          focusY: lerp(startCam.focusY, targetCam.focusY ?? startCam.focusY, e),
          rotX: lerp(startCam.rotX || 0, targetCam.rotX ?? 0, e),
          rotY: lerp(startCam.rotY || 0, targetCam.rotY ?? 0, e),
          rotZ: lerp(startCam.rotZ || 0, targetCam.rotZ ?? 0, e),
        }
      }
      if (spotlightLabel && p > 0.6) {
        this.state.spotlight = {
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          opacity: clamp01((p - 0.6) / 0.4),
          color: spotlightColor,
          label: spotlightLabel,
        }
      }
    })

    this.logSfx(sound)
    this.spawnRipple(rect.cx, rect.cy, spotlightColor)
    await this.runSegment(0.09, (p) => {
      this.state.cursor.scale = lerp(1, 0.8, easeOutQuart(p))
      this.state.cursor.tilt = 0
    })
    if (doClick) await doClick()
    await this.runSegment(0.14, (p) => {
      this.state.cursor.scale = lerp(0.8, 1.0, easeOutBack(p))
    })
    await this.runSegment(Math.max(0.15, holdAfter), (p) => {
      if (this.state.spotlight) {
        this.state.spotlight = { ...this.state.spotlight, opacity: Math.max(0, 1 - p * 2.0) }
      }
    })
    this.state.spotlight = null
    return true
  }

  // 招牌大特写运镜：鼠标跟随放大锁定 + 高亮波纹点击 + 可选拉远/切 3D 视角
  async zoomClick({
    getRect,
    doClick,
    moveDur = 0.8,
    zoomScale = 1.82,
    zoomRotX = 0,
    zoomRotY = 0,
    holdBefore = 0.18,
    holdAfter = 0.35,
    pullBack = true,
    pullBackDur = 0.72,
    pullBackCam = { scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel = '',
    spotlightColor = '#2563eb',
    arcBias = 0.14,
    sound = 'click',
  }) {
    const rect = await getRect()
    if (!rect) {
      console.warn('[Director] 未找到目标元素:', spotlightLabel)
      return false
    }

    const startCursor = { x: this.state.cursor.x, y: this.state.cursor.y }
    const startCam = { ...this.state.camera }
    this.state.cursor.visible = true

    if (zoomScale > startCam.scale + 0.12) {
      this.logSfx('whoosh', { dir: 'in' })
    }

    await this.runSegment(moveDur, (p) => {
      const e = easeInOutCubic(p)
      const pt = quadBezier(startCursor, { x: rect.cx, y: rect.cy }, e, arcBias)
      const tilt = Math.sin(p * Math.PI) * (rect.cx >= startCursor.x ? 7 : -7)
      this.state.cursor = { ...this.state.cursor, x: pt.x, y: pt.y, tilt, scale: 1, grabbing: false }
      this.state.camera = {
        scale: lerp(startCam.scale, zoomScale, e),
        focusX: lerp(startCam.focusX, rect.cx, e),
        focusY: lerp(startCam.focusY, rect.cy, e),
        rotX: lerp(startCam.rotX || 0, zoomRotX, e),
        rotY: lerp(startCam.rotY || 0, zoomRotY, e),
        rotZ: lerp(startCam.rotZ || 0, 0, e),
      }
      if (p > 0.55) {
        const sp = clamp01((p - 0.55) / 0.45)
        this.state.spotlight = {
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          opacity: easeOutQuart(sp),
          color: spotlightColor,
          label: spotlightLabel,
        }
      }
    })

    if (holdBefore > 0) {
      await this.runSegment(holdBefore, () => {
        this.state.cursor.tilt = 0
      })
    }

    this.logSfx(sound)
    this.spawnRipple(rect.cx, rect.cy, spotlightColor)
    await this.runSegment(0.1, (p) => {
      this.state.cursor.scale = lerp(1, 0.78, easeOutQuart(p))
    })

    if (doClick) await doClick()

    await this.runSegment(0.15, (p) => {
      this.state.cursor.scale = lerp(0.78, 1.0, easeOutBack(p))
    })

    await this.runSegment(Math.max(0.18, holdAfter), (p) => {
      if (this.state.spotlight) {
        this.state.spotlight = { ...this.state.spotlight, opacity: Math.max(0, 1 - p * 1.9) }
      }
    })
    this.state.spotlight = null

    if (pullBack) {
      await this.glideCamera({ ...pullBackCam, duration: pullBackDur, whoosh: true })
    }
    return true
  }

  // 鼠标沿真实 SVG 图表曲线/柱状图平滑扫镜，同步触发黑色 Tooltip 逐个弹出！
  async scanChart({ selector, sampleIndices, zoomScale = 1.38, rotX = 2.5, rotY = -2, stepDur = 0.62 }) {
    const nodes = await this.page.evaluate((sel) => window.__PROMO__.getChartNodes(sel), selector)
    if (!nodes || nodes.length === 0) return

    const targets = sampleIndices
      .map((i) => nodes[Math.min(nodes.length - 1, Math.max(0, i))])
      .filter(Boolean)
    if (targets.length === 0) return

    this.state.cursor.visible = true
    this.logSfx('whoosh', { dir: 'in' })

    for (let k = 0; k < targets.length; k++) {
      const node = targets[k]
      const startCur = { x: this.state.cursor.x, y: this.state.cursor.y }
      const startCam = { ...this.state.camera }
      const segDur = k === 0 ? 0.65 : stepDur
      const targetRotY = lerp(rotY, -rotY, targets.length > 1 ? k / (targets.length - 1) : 0.5)

      await this.runSegment(segDur, (p) => {
        const e = easeInOutCubic(p)
        const pt = quadBezier(startCur, { x: node.cx, y: node.cy }, e, 0.06)
        this.state.cursor = { ...this.state.cursor, x: pt.x, y: pt.y, tilt: 0, grabbing: false }
        this.state.camera = {
          scale: lerp(startCam.scale, zoomScale, e),
          focusX: lerp(startCam.focusX, node.cx, e),
          focusY: lerp(startCam.focusY, node.cy - 24, e),
          rotX: lerp(startCam.rotX || 0, rotX, e),
          rotY: lerp(startCam.rotY || 0, targetRotY, e),
          rotZ: 0,
        }
      })

      await this.page.evaluate(([sel, idx]) => window.__PROMO__.hoverChartNode(sel, idx), [selector, node.idx])
      this.logSfx('tick')
      await this.hold(0.45)
    }

    await this.page.evaluate((sel) => window.__PROMO__.clearChartHover(sel), selector)
  }

  // 同框拖动培养方案 What-If 滑块（顶部保研 GPA 卡片 + 下方滑块同屏实时联动！）
  async dragSliderInFrame({ sliderIndex, fromVal, toVal, moveDur = 0.55, dragDur = 0.95, camFocusY = 470, camScale = 1.25 }) {
    const startRect = await this.page.evaluate((idx) => window.__PROMO__.getRangeThumbStagePos(idx), sliderIndex)
    if (!startRect) return

    const startCur = { x: this.state.cursor.x, y: this.state.cursor.y }
    const startCam = { ...this.state.camera }
    this.state.cursor.visible = true

    await this.runSegment(moveDur, (p) => {
      const e = easeInOutCubic(p)
      const pt = quadBezier(startCur, { x: startRect.cx, y: startRect.cy }, e, 0.08)
      this.state.cursor = { ...this.state.cursor, x: pt.x, y: pt.y, tilt: 0, grabbing: false }
      this.state.camera = {
        scale: lerp(startCam.scale, camScale, e),
        focusX: lerp(startCam.focusX, STAGE_W / 2 + 70, e),
        focusY: lerp(startCam.focusY, camFocusY, e),
        rotX: lerp(startCam.rotX || 0, 1.5, e),
        rotY: lerp(startCam.rotY || 0, -2.0, e),
        rotZ: 0,
      }
    })

    this.logSfx('click')
    this.spawnRipple(startRect.cx, startRect.cy, '#10b981')
    this.state.cursor.grabbing = true

    let lastInt = fromVal
    await this.runSegment(dragDur, async (p) => {
      const e = easeInOutCubic(p)
      const curVal = Math.round(lerp(fromVal, toVal, e))
      if (curVal !== lastInt) {
        lastInt = curVal
        await this.page.evaluate(([idx, v]) => window.__PROMO__.setRangeValue(idx, v), [sliderIndex, curVal])
        if (curVal % 3 === 0) this.logSfx('tick')
      }
      const thumbPos = await this.page.evaluate((idx) => window.__PROMO__.getRangeThumbStagePos(idx), sliderIndex)
      if (thumbPos) {
        this.state.cursor.x = thumbPos.cx
        this.state.cursor.y = thumbPos.cy
      }
    })

    this.state.cursor.grabbing = false
    this.logSfx('chime')
    await this.hold(0.32)
  }

  async typeChatMessage(fullText, totalDur = 1.75) {
    const chars = Array.from(fullText)
    let prevLen = 0
    await this.runSegment(totalDur, async (p) => {
      const len = Math.min(chars.length, Math.max(1, Math.ceil(p * chars.length)))
      if (len !== prevLen) {
        prevLen = len
        const slice = chars.slice(0, len).join('')
        await this.page.evaluate((t) => window.__PROMO__.setChat({ inputText: t, inputFocused: true }), slice)
        if (len % 2 === 1) this.logSfx('key')
      }
    })
  }
}

async function run() {
  console.log(`[PromoDirector] 启动电影级 3D 运镜 1080p @ ${FPS}fps 渲染流水线...`)
  const { server, port } = await startStaticServer(distDir)
  const url = `http://127.0.0.1:${port}/index.html`

  const browser = await chromium.launch({
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
    args: [
      '--window-size=1920,1080',
      '--disable-gpu-sandbox',
      '--font-render-hinting=none',
      '--enable-font-antialiasing',
      '--force-device-scale-factor=1',
      '--hide-scrollbars',
    ],
  })

  const context = await browser.newContext({ viewport: { width: STAGE_W, height: STAGE_H }, deviceScaleFactor: 1 })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)

  await page.goto(url, { waitUntil: 'networkidle' })
  await page.waitForTimeout(800)

  const ffmpeg = spawn('ffmpeg', [
    '-y',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    '-r', String(FPS),
    '-i', '-',
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '17',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    outVideoRaw,
  ], { stdio: ['pipe', 'ignore', 'pipe'] })

  let ffmpegErr = ''
  ffmpeg.stderr.on('data', (chunk) => {
    ffmpegErr += chunk.toString()
  })

  const d = new PromoDirector(page, cdp, ffmpeg.stdin)

  await page.evaluate(() => {
    window.__PROMO__.setChat({
      messages: [
        {
          id: 'welcome',
          role: 'ai',
          card: '你好，林同学！已挂载「川大教务与微服务助手」全部 20 个工具。你可以直接提问查成绩、加待办、查宿舍电费或自习室。',
        },
      ],
      inputText: '',
      inputFocused: false,
    })
  })

  // =========================================================================
  // 🎬 SCENE 0: 片头 Hook 封面 (0.0s ~ 4.0s)
  // =========================================================================
  d.logSfx('chime')
  // 预先让底层窗口摆好 3D 斜角姿态，片头一散开直接俯冲拉正！
  d.state.camera = { scale: 0.90, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 11, rotY: -9, rotZ: -1.2 }
  await d.runSegment(4.0, (p) => {
    d.state.introProgress = p
  })
  d.state.introProgress = 0

  // =========================================================================
  // 🎬 SCENE 1 (运镜风格 A): 3D 俯冲入场 + 横向课表巡航扫镜 + 日历导出
  // =========================================================================
  await d.setChapter('01 · 插件工作台', '双校区高颜值课表 & 手机日历一键同步', '3D 流畅入场 · 0ms SWR 秒开')

  // 3D 斜角俯冲平滑回正
  await d.glideCamera({ scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0, duration: 0.95, whoosh: true })

  // 放大锁定左侧侧边栏「川大教务处」点开，随后拉入轻微 3D 左侧视野展示课表
  await d.zoomClick({
    getRect: () => page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="nav-scu"]')),
    doClick: () => {
      d.state.activeApp = 'scu'
      return page.evaluate(() => window.__PROMO__.clickSelector('[data-promo-id="nav-scu"]'))
    },
    moveDur: 0.78,
    zoomScale: 1.78,
    holdBefore: 0.16,
    holdAfter: 0.25,
    pullBack: true,
    pullBackDur: 0.8,
    pullBackCam: { scale: 1.18, focusX: 760, focusY: 540, rotX: 3.5, rotY: -5.0, rotZ: 0 },
    spotlightLabel: '一键展开川大教务插件',
  })

  // 运镜亮点：横向电影推轨巡航（从周一滑翔扫视到周五高颜值彩色课程卡片！）
  d.state.cursor.visible = false
  await d.glideCamera({ scale: 1.18, focusX: 1320, focusY: 540, rotX: 3.5, rotY: 5.0, rotZ: 0, duration: 1.85 })

  // 干脆右上角直接轻点「导出」→ 点击下载 .ics 日历文件（不再来回大幅拉远）
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '导出')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '导出')),
    moveDur: 0.55,
    targetCam: { scale: 1.28, focusX: STAGE_W / 2 + 80, focusY: 480, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: 'RFC 5545 手机日历导出',
    holdAfter: 0.28,
  })
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '下载 .ics 日历文件')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '下载 .ics 日历文件')),
    moveDur: 0.52,
    spotlightLabel: '一键生成 168 个课前提醒',
    spotlightColor: '#10b981',
    holdAfter: 0.55,
    sound: 'chime',
  })
  await page.keyboard.press('Escape')
  await d.hold(0.22)

  // =========================================================================
  // 🎬 SCENE 2 (运镜风格 B): 成绩大盘 + 鼠标真实扫过折线图弹出历学期 Tooltip！
  // =========================================================================
  await d.setChapter('02 · 成绩与绩点', '保研必修口径切换 & 历学期 GPA 曲线交互', '实时数据浮窗 · 一键导成绩单')

  // 利落切到【成绩】并直接以微 3D 全景展开
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('.scu-nav-btn', '成绩')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('.scu-nav-btn', '成绩')),
    moveDur: 0.58,
    targetCam: { scale: 1.03, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 3.2, rotY: 4.5, rotZ: 0 },
    holdAfter: 0.45,
  })

  // 点击「保研必修」口径切换（圆环与均分瞬间切换至 3.86 / 89.94）
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '保研必修')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '保研必修')),
    moveDur: 0.55,
    targetCam: { scale: 1.32, focusX: 860, focusY: 360, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: '一键切换保研必修口径 (3.86)',
    holdAfter: 0.55,
  })

  // 运镜亮点：鼠标直接滑到下方「历学期绩点走势」SVG 折线图 4 个节点，镜头沿曲线向右平推 + 弹出真实黑色 Tooltip！
  await d.scanChart({
    selector: 'svg g[style*="cursor: pointer"]',
    sampleIndices: [0, 1, 2, 3],
    zoomScale: 1.38,
    rotX: 2.2,
    rotY: -3.0,
    stepDur: 0.52,
  })

  // =========================================================================
  // 🎬 SCENE 3 (运镜风格 C): 动感大字过场卡 → What-If 滑块与顶部保研 GPA 同框实时飙升！
  // =========================================================================
  await d.fadeOutChapter()
  await d.playBeatCard({
    badge: '核心差异化亮点',
    title: 'What-If 保研均分实时预测',
    subtitle: '拖动在读课程预期成绩，同屏联动测算未来总均分与保研 GPA',
    duration: 1.45,
    onMidpoint: async () => {
      await page.evaluate(() => window.__PROMO__.clickByText('.scu-nav-btn', '培养方案'))
      d.state.camera = { scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 }
    },
  })

  await d.setChapter('03 · 培养方案', '165 学分全景大纲 & What-If 保研预测器', '拖动滑块 · 顶部保研 GPA 同屏跃升')
  await d.hold(0.65)

  // 同框运镜：同时框住顶部「预测必修 GPA (保研)」与下方滑块，直接看见数字与绿色 +Δ 同步暴涨！
  await d.dragSliderInFrame({ sliderIndex: 0, fromVal: 84, toVal: 96, moveDur: 0.55, dragDur: 0.95, camFocusY: 430, camScale: 1.24 })
  await d.dragSliderInFrame({ sliderIndex: 1, fromVal: 85, toVal: 95, moveDur: 0.42, dragDur: 0.85, camFocusY: 455, camScale: 1.24 })
  await d.hold(0.75)

  // =========================================================================
  // 🎬 SCENE 4 (运镜风格 D): 自习室 & 微服务快剪蒙太奇 + 电费/一卡通双图表扫镜
  // =========================================================================
  await d.setChapter('04 · 校园微服务', '自习室 12 节矩阵 · 宿舍电费折线 · 一卡通记账', '衣食住行全栈聚合')

  // 快剪 1：切【自习】，用 3D 俯视左倾视角利落点「全天空」
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('.scu-nav-btn', '自习')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('.scu-nav-btn', '自习')),
    moveDur: 0.52,
    targetCam: { scale: 1.04, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 4.5, rotY: -4.5, rotZ: 0 },
    holdAfter: 0.5,
  })
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('.scu-chip', '全天空')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('.scu-chip', '全天空')),
    moveDur: 0.48,
    targetCam: { scale: 1.12, focusX: STAGE_W / 2 + 50, focusY: 500, rotX: 2.5, rotY: 3.0, rotZ: 0 },
    spotlightLabel: '一键筛选全天空闲空调自习室',
    spotlightColor: '#10b981',
    holdAfter: 0.75,
  })

  // 快剪 2：切【微服务】大厅 → 进入【宿舍电费】→ 扫过 3 回路耗电折线图！
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('.scu-nav-btn', '微服务')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('.scu-nav-btn', '微服务')),
    moveDur: 0.48,
    targetCam: { scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
    holdAfter: 0.65,
  })
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('.scu-card', '宿舍电费')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('.scu-card', '宿舍电费')),
    moveDur: 0.52,
    targetCam: { scale: 1.04, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 3.0, rotY: -3.5, rotZ: 0 },
    spotlightLabel: '空调 + 照明双回路监控',
    spotlightColor: '#f59e0b',
    holdAfter: 0.45,
  })

  // 鼠标扫过宿舍电费 14 天 3 回路折线图的 3 个抄表日，弹出实时抄表 Tooltip！
  await d.scanChart({
    selector: 'svg rect[style*="cursor: crosshair"]',
    sampleIndices: [3, 8, 13],
    zoomScale: 1.32,
    rotX: 2.0,
    rotY: 2.5,
    stepDur: 0.48,
  })

  // 快剪 3：切【校园一卡通】→ 鼠标扫过每日食堂消费柱状图弹出当日流水 Tooltip！
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '返回大厅')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '返回大厅')),
    moveDur: 0.45,
    targetCam: { scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
    holdAfter: 0.22,
  })
  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('.scu-card', '校园一卡通')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('.scu-card', '校园一卡通')),
    moveDur: 0.48,
    targetCam: { scale: 1.04, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 2.5, rotY: 4.0, rotZ: 0 },
    spotlightLabel: '一卡通余额 & 每日食堂记账',
    spotlightColor: '#10b981',
    holdAfter: 0.42,
  })
  await d.scanChart({
    selector: 'svg rect[style*="cursor: pointer"]',
    sampleIndices: [4, 9, 13],
    zoomScale: 1.34,
    rotX: 2.0,
    rotY: -2.5,
    stepDur: 0.48,
  })

  // =========================================================================
  // 🎬 动感大字过场卡：切入下半场 AI Agent 双模联动高潮！
  // =========================================================================
  await d.fadeOutChapter()
  await d.playBeatCard({
    badge: 'Agent 双模联动',
    title: '不止看板，更是 20 大工具加持的 AI 助手',
    subtitle: '一句话查保研成绩 · 一句话添待办同步课表 · 跨端 QQ 机器人提醒',
    duration: 1.55,
    onMidpoint: async () => {
      d.state.activeApp = 'chat'
      d.state.cursor.visible = false
      await page.evaluate(() => window.__PROMO__.setFrame({ activeApp: 'chat' }))
      d.state.camera = { scale: 0.96, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 6, rotY: -6, rotZ: 0 }
    },
  })

  // =========================================================================
  // 🎬 SCENE 5: Agent 对话 ① —— 一句话查保研成绩
  // =========================================================================
  await d.setChapter('05 · Agent 联动', '一句话查保研成绩与 GPA', '自动调度 20 大川大 Cordis 工具')
  await d.glideCamera({ scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0, duration: 0.65 })

  await d.zoomClick({
    getRect: async () => {
      const r = await page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="chat-input"]'))
      return r ? { ...r, cx: r.x + 340 } : null
    },
    doClick: () => page.evaluate(() => window.__PROMO__.setChat({ inputFocused: true })),
    moveDur: 0.62,
    zoomScale: 1.40,
    holdBefore: 0.12,
    holdAfter: 0.12,
    pullBack: false,
    spotlightLabel: '自然语言一句话提问',
  })

  const q1 = '帮我查一下我的保研必修 GPA 和最近成绩'
  await d.typeChatMessage(q1, 1.65)

  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="chat-send"]')),
    doClick: async () => {
      await page.evaluate((text) => {
        window.__PROMO__.setChat({
          inputText: '',
          inputFocused: false,
          messages: [
            { id: 'u1', role: 'user', text },
            {
              id: 'a1',
              role: 'ai',
              toolCall: { name: 'scu_get_grades', argsText: '{ onlyRequired: true }', done: false },
            },
          ],
        })
      }, q1)
    },
    moveDur: 0.42,
    targetCam: { scale: 1.08, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
    holdAfter: 0.45,
  })

  d.logSfx('chime')
  await page.evaluate((text) => {
    window.__PROMO__.setChat({
      messages: [
        { id: 'u1', role: 'user', text },
        {
          id: 'a1',
          role: 'ai',
          toolCall: { name: 'scu_get_grades', argsText: '{ onlyRequired: true }', done: true, durationMs: 128 },
          cardType: 'grades',
        },
      ],
    })
  }, q1)

  const reply1Rect = await page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="reply-a1"]'))
  if (reply1Rect) {
    await d.glideCamera({ scale: 1.32, focusX: reply1Rect.cx, focusY: reply1Rect.cy, rotX: 1.5, rotY: -2, duration: 0.65, whoosh: true })
    await d.hold(1.4)
  }

  // =========================================================================
  // 🎬 SCENE 6: Agent 对话 ② —— 一句话添加待办 → 课表卡片实时同步亮标 & 勾选！
  // =========================================================================
  await d.setChapter('06 · 双向闭环', '一句话添待办 → 插件课表实时同步亮标', 'Agent 与可视化面板无缝联动')

  await d.zoomClick({
    getRect: async () => {
      const r = await page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="chat-input"]'))
      return r ? { ...r, cx: r.x + 360 } : null
    },
    doClick: () => page.evaluate(() => window.__PROMO__.setChat({ inputFocused: true })),
    moveDur: 0.58,
    zoomScale: 1.40,
    holdBefore: 0.1,
    holdAfter: 0.1,
    pullBack: false,
    spotlightLabel: '一句话给课程添加随堂待办',
    spotlightColor: '#f59e0b',
  })

  const q2 = '帮我给编译原理加一条待办：本周五前提交语法分析实验报告'
  await d.typeChatMessage(q2, 1.9)

  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="chat-send"]')),
    doClick: async () => {
      await page.evaluate(([t1, t2]) => {
        window.__PROMO__.setChat({
          inputText: '',
          inputFocused: false,
          messages: [
            { id: 'u1', role: 'user', text: t1 },
            {
              id: 'a1',
              role: 'ai',
              toolCall: { name: 'scu_get_grades', argsText: '{ onlyRequired: true }', done: true, durationMs: 128 },
              cardType: 'grades',
            },
            { id: 'u2', role: 'user', text: t2 },
            {
              id: 'a2',
              role: 'ai',
              toolCall: {
                name: 'scu_add_todo',
                argsText: '{ courseName: "编译原理", title: "本周五前提交语法分析实验报告" }',
                done: false,
              },
            },
          ],
        })
      }, [q1, q2])
    },
    moveDur: 0.4,
    targetCam: { scale: 1.04, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightColor: '#f59e0b',
    holdAfter: 0.45,
  })

  d.logSfx('chime')
  d.state.hasTodoBadge = true
  await page.evaluate(([t1, t2]) => {
    window.__PROMO__.addAgentTodo('编译原理', '本周五前提交语法分析实验报告')
    window.__PROMO__.setChat({
      messages: [
        { id: 'u1', role: 'user', text: t1 },
        {
          id: 'a1',
          role: 'ai',
          toolCall: { name: 'scu_get_grades', argsText: '{ onlyRequired: true }', done: true, durationMs: 128 },
          cardType: 'grades',
        },
        { id: 'u2', role: 'user', text: t2 },
        {
          id: 'a2',
          role: 'ai',
          toolCall: {
            name: 'scu_add_todo',
            argsText: '{ courseName: "编译原理", title: "本周五前提交语法分析实验报告" }',
            done: true,
            durationMs: 46,
          },
          cardType: 'todo',
        },
      ],
    })
  }, [q1, q2])
  await d.hold(1.4)

  // 放大锁定侧栏「川大教务处 (1新待办)」切回课表
  await d.zoomClick({
    getRect: () => page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="nav-scu"]')),
    doClick: async () => {
      d.state.activeApp = 'scu'
      d.state.hasTodoBadge = false
      await page.evaluate(() => {
        window.__PROMO__.setFrame({ activeApp: 'scu', hasTodoBadge: false })
        return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
      await page.evaluate(() => {
        window.__PROMO__.clickByText('.scu-nav-btn', '课表')
        window.__PROMO__.scrollPluginTo(0)
        window.__PROMO__.syncTodosNow()
      })
      await page.waitForTimeout(120)
    },
    moveDur: 0.72,
    zoomScale: 1.82,
    holdBefore: 0.16,
    holdAfter: 0.25,
    pullBack: true,
    pullBackDur: 0.65,
    spotlightLabel: '切回课表查看实时同步',
    spotlightColor: '#f59e0b',
  })

  // 放大锁定《编译原理》课程卡片「1待办」→ 打开详情弹窗 → 勾选完成！
  await d.zoomClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('.scu-course-block', '编译原理')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('.scu-course-block', '编译原理')),
    moveDur: 0.75,
    zoomScale: 1.88,
    holdBefore: 0.45,
    holdAfter: 0.3,
    pullBack: true,
    pullBackDur: 0.55,
    pullBackCam: { scale: 1.24, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: 'Agent 同步亮标 · 1待办',
    spotlightColor: '#f59e0b',
  })

  await d.briskClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('[role="button"]', '本周五前提交语法分析实验报告')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('[role="button"]', '本周五前提交语法分析实验报告')),
    moveDur: 0.62,
    targetCam: { scale: 1.52, focusX: STAGE_W / 2, focusY: 540, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: '一键勾选完成随堂待办',
    spotlightColor: '#10b981',
    holdAfter: 0.6,
    sound: 'chime',
  })
  await page.keyboard.press('Escape')
  await d.glideCamera({ scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0, duration: 0.5 })

  // =========================================================================
  // 🎬 SCENE 7: 生态延伸 · 连接 QQ 机器人（带每条消息弹性上浮动画！）
  // =========================================================================
  await d.setChapter('07 · 生态延伸', '连接 QQ 机器人 · 远程待办与考试提醒', '待办截止 · 早八课表 · 期末考位 · 远程查电费')
  d.state.cursor.visible = false

  d.logSfx('whoosh', { dir: 'in' })
  await d.runSegment(0.6, (p) => {
    const e = easeOutQuart(p)
    d.state.qqState = { opacity: e, slide: e, step: 0, stepProgress: 1 }
  })

  const pushQqStep = async (stepNo, holdSec, sfx) => {
    d.logSfx(sfx)
    await d.runSegment(0.36, (p) => {
      d.state.qqState = { opacity: 1, slide: 1, step: stepNo, stepProgress: easeOutCubic(p) }
    })
    d.state.qqState = { opacity: 1, slide: 1, step: stepNo, stepProgress: 1 }
    await d.hold(holdSec)
  }

  await pushQqStep(1, 1.05, 'chime')
  await pushQqStep(2, 1.05, 'click')
  await pushQqStep(3, 1.15, 'click')
  await pushQqStep(4, 0.72, 'key')
  await pushQqStep(5, 1.75, 'chime')

  d.logSfx('whoosh', { dir: 'out' })
  await d.runSegment(0.5, (p) => {
    const e = 1 - easeInOutCubic(p)
    d.state.qqState = { opacity: e, slide: e, step: 5, stepProgress: 1 }
  })
  d.state.qqState = null

  // =========================================================================
  // 🎬 SCENE 8: 原生浅/深双主题一键切换 + 3D 电影级暗黑滑翔谢幕
  // =========================================================================
  await d.setChapter('08 · 原生双主题', '100% 映射 DSH 官方设计 Token', '浅色 / 深色模式一键无缝融合')

  await d.zoomClick({
    getRect: () => page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="btn-theme"]')),
    doClick: () => {
      d.state.theme = 'dark'
      return page.evaluate(() => window.__PROMO__.clickSelector('[data-promo-id="btn-theme"]'))
    },
    moveDur: 0.72,
    zoomScale: 1.88,
    holdBefore: 0.18,
    holdAfter: 0.35,
    pullBack: true,
    pullBackDur: 0.85,
    pullBackCam: { scale: 1.02, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 5.5, rotY: -6.5, rotZ: 0 },
    spotlightLabel: '一键切换深色模式 Dark Mode',
    spotlightColor: '#60a5fa',
    sound: 'chime',
  })

  // 深色暗黑主题 3D 优雅滑翔环视谢幕！
  d.state.cursor.visible = false
  await d.glideCamera({ scale: 0.96, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 4.5, rotY: 6.5, rotZ: 0, duration: 2.1 })
  await d.fadeOutChapter()

  // =========================================================================
  // 🎬 SCENE 9: 片尾优势总结 & 收尾
  // =========================================================================
  d.logSfx('chime')
  await d.runSegment(5.0, (p) => {
    d.state.outroProgress = p
  })

  ffmpeg.stdin.end()
  await new Promise((resolve, reject) => {
    ffmpeg.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`FFmpeg exited with code ${code}\n${ffmpegErr.slice(-800)}`))
    })
  })

  fs.writeFileSync(
    outSfxJson,
    JSON.stringify({ fps: FPS, totalFrames: d.frameIndex, duration: Number(d.time.toFixed(3)), events: d.sfxEvents }, null, 2),
    'utf-8'
  )

  await browser.close()
  server.close()
  console.log(`[PromoDirector] 3D 电影运镜版母带渲染完成！总时长 ${d.time.toFixed(2)}s (${d.frameIndex} 帧) -> ${outVideoRaw}`)
}

run().catch((err) => {
  console.error('[PromoDirector] 渲染失败:', err)
  process.exit(1)
})
