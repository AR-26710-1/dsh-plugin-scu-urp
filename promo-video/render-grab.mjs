import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const distDir = path.join(__dirname, 'dist')
const outVideoRaw = path.join(distDir, 'grab_silent.mp4')
const outSfxJson = path.join(distDir, 'grab_sfx.json')

const FPS = Number(process.argv.find((a) => a.startsWith('--fps='))?.split('=')[1] || 60)
const STAGE_W = 1920
const STAGE_H = 1080

const clamp01 = (v) => Math.max(0, Math.min(1, v))
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const easeOutQuart = (t) => 1 - Math.pow(1 - t, 4)
const easeOutBack = (t) => {
  const c1 = 1.70158
  const c3 = c1 + 1
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2)
}
const lerp = (a, b, t) => a + (b - a) * t

function quadBezier(p0, p1, t, arcBias = 0.14) {
  const dx = p1.x - p0.x
  const dy = p1.y - p0.y
  const dist = Math.hypot(dx, dy)
  const midX = (p0.x + p1.x) / 2
  const midY = (p0.y + p1.y) / 2
  const nx = dist > 1 ? -dy / dist : 0
  const ny = dist > 1 ? dx / dist : 0
  const offset = Math.min(115, dist * arcBias)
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
      res.writeHead(200, { 'Content-Type': mimeMap[path.extname(fullPath)] || 'application/octet-stream' })
      fs.createReadStream(fullPath).pipe(res)
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

class GrabDirector {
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
      episode: 'grab',
      theme: 'light',
      activeApp: 'scu',
      hasTodoBadge: false,
      camera: { scale: 0.90, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 11, rotY: -9, rotZ: -1.2 },
      cursor: { x: 960, y: 540, visible: false, scale: 1, tilt: 0, grabbing: false },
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
    this.ripples.push({ id: this.rippleSeq++, x, y, color, bornAt: this.time, duration: 0.56 })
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

    const payload = { t: this.time, ...this.state, ripples: activeRipples }
    await this.page.evaluate((st) => {
      window.__PROMO__.setFrame(st)
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    }, payload)

    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 95, fromSurface: true })
    const buf = Buffer.from(data, 'base64')
    if (!this.ffmpegStdin.write(buf)) {
      await new Promise((r) => this.ffmpegStdin.once('drain', r))
    }
    this.frameIndex++
    this.time = this.frameIndex / FPS
    if (this.frameIndex % (FPS * 5) === 0) {
      console.log(`[GrabRender] 已渲染 ${this.time.toFixed(1)}s (${this.frameIndex} 帧)`)
    }
  }

  async runSegment(dur, updater) {
    const total = Math.max(1, Math.round(dur * FPS))
    for (let i = 0; i < total; i++) {
      const p = total === 1 ? 1 : i / (total - 1)
      await updater(p, i, total)
      await this.renderSingleFrame()
    }
  }

  async hold(dur) {
    await this.runSegment(dur, () => {})
  }

  async setChapter(tag, title, sub) {
    this.state.caption = { tag, title, sub, opacity: 0 }
    await this.runSegment(0.24, (p) => {
      this.state.caption = { tag, title, sub, opacity: easeOutQuart(p) }
    })
  }

  async fadeOutChapter() {
    if (!this.state.caption) return
    const prev = { ...this.state.caption }
    await this.runSegment(0.22, (p) => {
      this.state.caption = { ...prev, opacity: Math.max(0, prev.opacity * (1 - p)) }
    })
    this.state.caption = null
  }

  async glideCamera({ scale = 1, focusX = STAGE_W / 2, focusY = STAGE_H / 2, rotX = 0, rotY = 0, rotZ = 0, duration = 0.72, whoosh = false }) {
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

  async moveAndClick({
    getRect,
    doClick,
    moveDur = 0.58,
    targetCam = null,
    holdBefore = 0.12,
    holdAfter = 0.28,
    spotlightLabel = '',
    spotlightColor = '#2563eb',
    sound = 'click',
  }) {
    const rect = await getRect()
    if (!rect) {
      console.warn('[GrabDirector] 未找到目标元素:', spotlightLabel)
      return false
    }
    const startCur = { x: this.state.cursor.x, y: this.state.cursor.y }
    const startCam = { ...this.state.camera }
    this.state.cursor.visible = true
    if (targetCam && (targetCam.scale ?? startCam.scale) > startCam.scale + 0.14) {
      this.logSfx('whoosh', { dir: 'in' })
    }

    await this.runSegment(moveDur, (p) => {
      const e = easeInOutCubic(p)
      const pt = quadBezier(startCur, { x: rect.cx, y: rect.cy }, e, 0.13)
      const tilt = Math.sin(p * Math.PI) * (rect.cx >= startCur.x ? 7 : -7)
      this.state.cursor = { ...this.state.cursor, x: pt.x, y: pt.y, tilt, scale: 1, grabbing: false }
      if (targetCam) {
        this.state.camera = {
          scale: lerp(startCam.scale, targetCam.scale ?? startCam.scale, e),
          focusX: lerp(startCam.focusX, targetCam.focusX ?? rect.cx, e),
          focusY: lerp(startCam.focusY, targetCam.focusY ?? rect.cy, e),
          rotX: lerp(startCam.rotX || 0, targetCam.rotX ?? 0, e),
          rotY: lerp(startCam.rotY || 0, targetCam.rotY ?? 0, e),
          rotZ: lerp(startCam.rotZ || 0, targetCam.rotZ ?? 0, e),
        }
      }
      if (spotlightLabel && p > 0.55) {
        this.state.spotlight = {
          x: rect.x,
          y: rect.y,
          w: rect.w,
          h: rect.h,
          opacity: clamp01((p - 0.55) / 0.45),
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
    await this.runSegment(0.09, (p) => {
      this.state.cursor.scale = lerp(1, 0.78, easeOutQuart(p))
    })
    if (doClick) await doClick()
    await this.runSegment(0.14, (p) => {
      this.state.cursor.scale = lerp(0.78, 1.0, easeOutBack(p))
    })
    await this.runSegment(Math.max(0.16, holdAfter), (p) => {
      if (this.state.spotlight) {
        this.state.spotlight = { ...this.state.spotlight, opacity: Math.max(0, 1 - p * 2.0) }
      }
    })
    this.state.spotlight = null
    return true
  }

  async typeInInput(selector, fullText, totalDur = 0.8) {
    const chars = Array.from(fullText)
    let prev = 0
    await this.runSegment(totalDur, async (p) => {
      const len = Math.min(chars.length, Math.max(1, Math.ceil(p * chars.length)))
      if (len !== prev) {
        prev = len
        const slice = chars.slice(0, len).join('')
        await this.page.evaluate(([sel, v]) => window.__PROMO__.setInputValue(sel, v), [selector, slice])
        this.logSfx('key')
      }
    })
  }
}

async function run() {
  console.log(`[GrabDirector] 启动 28s 选课抢课番外续集 1080p @ ${FPS}fps 渲染...`)
  const { server, port } = await startStaticServer(distDir)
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

  await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'networkidle' })
  await page.waitForTimeout(700)

  // 预先切入川大教务插件 -> 选课 Tab，保证片头散开即刻直入「智能选课与抢课引擎」
  await page.evaluate(() => {
    window.__PROMO__.setFrame({ episode: 'grab', activeApp: 'scu' })
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  await page.evaluate(() => window.__PROMO__.clickByText('.scu-nav-btn', '选课'))
  await page.waitForTimeout(350)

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
  ffmpeg.stderr.on('data', (c) => {
    ffmpegErr += c.toString()
  })

  const d = new GrabDirector(page, cdp, ffmpeg.stdin)

  // =========================================================================
  // 🎬 0.0s ~ 3.4s: 抢课番外续集高燃片头
  // =========================================================================
  d.logSfx('chime')
  await d.runSegment(3.4, (p) => {
    d.state.introProgress = p
  })
  d.state.introProgress = 0

  // =========================================================================
  // 🎬 3.4s ~ 5.2s: 3D 斜角俯冲直入【选课】引擎面板
  // =========================================================================
  await d.setChapter('隐藏王牌 · 选课引擎', '多批次搜课 · 队列优先级 · 定时防风控', '补退选全自动捡漏')
  await d.glideCamera({ scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0, duration: 0.9, whoosh: true })
  await d.hold(0.55)

  // =========================================================================
  // 🎬 5.2s ~ 11.4s: 检索川大爆满神仙课 → 一键加入待抢队列！
  // =========================================================================
  const searchInputSel = 'input[placeholder*="输入课程名称"]'
  await d.moveAndClick({
    getRect: () => page.evaluate((sel) => window.__PROMO__.getStageRect(sel), searchInputSel),
    moveDur: 0.62,
    targetCam: { scale: 1.42, focusX: 920, focusY: 340, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: '输入关键词检索心仪课程',
    holdAfter: 0.12,
  })
  await d.typeInInput(searchInputSel, '人工智能', 0.72)

  // 点击「检索课程」→ 拉远至 1.08x 展示 3 门爆满神仙课检索结果
  await d.moveAndClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '检索课程')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '检索课程')),
    moveDur: 0.45,
    targetCam: { scale: 1.32, focusX: 1180, focusY: 360, rotX: 0, rotY: 0, rotZ: 0 },
    holdAfter: 0.25,
  })
  await d.glideCamera({ scale: 1.06, focusX: STAGE_W / 2 + 60, focusY: 500, rotX: 2.5, rotY: -3.0, duration: 0.6, whoosh: true })
  await d.hold(0.45)

  // 依次把前两门热门满员课一键加入待抢队列！
  const getJoinBtn = (idx) =>
    page.evaluate((n) => {
      const stageEl = document.getElementById('promo-camera-stage')
      const prev = stageEl ? stageEl.style.transform : ''
      if (stageEl) stageEl.style.transform = 'translate3d(0px, 0px, 0px) scale(1)'
      const btns = Array.from(document.querySelectorAll('.scu-list-row button')).filter(
        (b) => b.getBoundingClientRect().width > 0 && (b.textContent || '').includes('加入队列')
      )
      const el = btns[n]
      const r = el ? el.getBoundingClientRect() : null
      if (stageEl) stageEl.style.transform = prev
      return r ? { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 } : null
    }, idx)

  const clickJoinBtn = (idx) =>
    page.evaluate((n) => {
      const btns = Array.from(document.querySelectorAll('.scu-list-row button')).filter(
        (b) => b.getBoundingClientRect().width > 0 && (b.textContent || '').includes('加入队列')
      )
      if (btns[n]) btns[n].click()
    }, idx)

  await d.moveAndClick({
    getRect: () => getJoinBtn(0),
    doClick: () => clickJoinBtn(0),
    moveDur: 0.55,
    targetCam: { scale: 1.24, focusX: 1160, focusY: 500, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: '一键入队：《人工智能伦理与前沿》',
    spotlightColor: '#10b981',
    holdAfter: 0.28,
    sound: 'chime',
  })

  await d.moveAndClick({
    getRect: () => getJoinBtn(0), // 第 0 个已变为“再次加入”，所以选下一门仍是未加入的第 0 个“加入队列”！
    doClick: () => clickJoinBtn(0),
    moveDur: 0.48,
    spotlightLabel: '多课并发候补：《大模型应用开发实战》',
    spotlightColor: '#2563eb',
    holdAfter: 0.3,
  })

  // 收起检索结果，立刻露出下方双栏主战场（左：目标抢课队列 · 右：SSE 实时日志终端）！
  await d.moveAndClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '收起结果')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '收起结果')),
    moveDur: 0.42,
    targetCam: { scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 0, rotY: 0, rotZ: 0 },
    holdAfter: 0.25,
  })

  // =========================================================================
  // 🎬 11.4s ~ 14.8s: 展示防风控「频率参数」弹窗（轮询间隔 + 随机抖动）
  // =========================================================================
  await d.setChapter('防风控策略', '拟人随机抖动轮询 · 定时卡点自动出击', '避免高频触发教务限流')
  await d.moveAndClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '频率参数')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '频率参数')),
    moveDur: 0.55,
    targetCam: { scale: 1.32, focusX: STAGE_W / 2 + 80, focusY: 490, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: '自定义轮询周期 & 随机抖动防风控',
    spotlightColor: '#f59e0b',
    holdAfter: 1.25,
  })
  await page.keyboard.press('Escape')
  await d.hold(0.25)

  // =========================================================================
  // 🎬 14.8s ~ 22.8s: 高潮！点击「启动抢课」→ SSE 日志滚屏 → 绿标「已抢中」瞬间命中！
  // =========================================================================
  await d.setChapter('全自动捡漏', 'SSE 实时余量监测 · 毫秒级自动命中选课', '解放双手 · 退选空位秒级锁定')

  await d.moveAndClick({
    getRect: () => page.evaluate(() => window.__PROMO__.findByText('button', '启动抢课')),
    doClick: () => page.evaluate(() => window.__PROMO__.clickByText('button', '启动抢课')),
    moveDur: 0.58,
    targetCam: { scale: 1.65, focusX: 1460, focusY: 270, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: '一键启动自动抢课引擎',
    spotlightColor: '#10b981',
    holdBefore: 0.2,
    holdAfter: 0.35,
    sound: 'chime',
  })

  // 拉入黄金双栏同框视角（顶栏状态计数器 + 左栏抢课队列 + 右栏 SSE 实时终端一览无余！）
  d.state.cursor.visible = false
  await d.glideCamera({ scale: 1.15, focusX: STAGE_W / 2 + 85, focusY: 500, rotX: 2.2, rotY: -2.8, duration: 0.65, whoosh: true })

  // 逐条精准推送真实 SSE 探测日志 & 同步刷新顶栏计数器与任务状态！
  const pushStep = async (level, msg, timeStr, progressPatch, waitSec, sfx) => {
    d.logSfx(sfx)
    await page.evaluate(
      ([lv, m, ts, patch]) => {
        window.__MOCK_GRAB__.pushLog(lv, m, ts)
        if (patch) {
          window.__MOCK_GRAB__.setProgress(patch)
          window.dispatchEvent(new Event('scu-grab-refresh'))
        }
      },
      [level, msg, timeStr, progressPatch]
    )
    await d.hold(waitSec)
  }

  await pushStep(
    'INFO',
    '引擎已启动 · 加载 2 个待抢任务 (间隔 1.8s ± 0.5s 随机抖动)',
    '13:00:01',
    { attempts: 1, duration: '00:00:01', successCount: 0 },
    0.72,
    'tick'
  )
  await pushStep(
    'INFO',
    '[#1] 探测《人工智能伦理与前沿》(902018020-01)：当前余量 0/90',
    '13:00:03',
    {
      attempts: 2,
      duration: '00:00:03',
      taskStatuses: [
        { status: 'GRABBING', attempts: 1, lastMessage: '余量 0/90 · 随机退避 1.92s' },
        { status: 'GRABBING', attempts: 1, lastMessage: '余量 0/80 · 排队轮询中' },
      ],
    },
    0.78,
    'tick'
  )
  await pushStep(
    'WARNING',
    '[#2] 探测《大模型应用开发实战》：课余量暂满，已按拟人退避继续监听',
    '13:00:05',
    { attempts: 3, duration: '00:00:05' },
    0.78,
    'tick'
  )
  await pushStep(
    'INFO',
    '[#1] 发现退选释放空位 (余量 1/90)！正在自动提交 URP 选课事务...',
    '13:00:07',
    {
      attempts: 4,
      duration: '00:00:07',
      taskStatuses: [{ status: 'GRABBING', attempts: 2, lastMessage: '发现余量 1 席，极速提交中...' }],
    },
    0.72,
    'click'
  )

  // 🎉 命中高潮！左栏 #1 瞬间变翠绿「已抢中」，顶栏「已抢中 1」，终端刷出绿色成功日志！
  await pushStep(
    'SUCCESS',
    '🎉 抢课成功！《人工智能伦理与前沿》(902018020-01) 已写入教务课表！',
    '13:00:08',
    {
      attempts: 4,
      duration: '00:00:08',
      successCount: 1,
      taskStatuses: [
        { status: 'SUCCESS', attempts: 2, lastMessage: '🎉 选课成功，已同步写入课表' },
        { status: 'GRABBING', attempts: 2, lastMessage: '继续监听下一目标余量...' },
      ],
    },
    0.3,
    'chime'
  )

  // 微微向右推进聚焦成功状态，爽感拉满
  await d.glideCamera({ scale: 1.24, focusX: STAGE_W / 2 + 85, focusY: 470, rotX: 1.5, rotY: 2.8, duration: 1.15 })
  await d.hold(0.6)

  // =========================================================================
  // 🎬 22.8s ~ 26.2s: 一键切换深色极客模式 + 3D 斜角滑翔环视！
  // =========================================================================
  await d.setChapter('暗黑极客模式', '100% 原生深色 Token 融合 · 实时日志终端', '夜间蹲课不刺眼')
  await d.moveAndClick({
    getRect: () => page.evaluate(() => window.__PROMO__.getStageRect('[data-promo-id="btn-theme"]')),
    doClick: () => {
      d.state.theme = 'dark'
      return page.evaluate(() => window.__PROMO__.clickSelector('[data-promo-id="btn-theme"]'))
    },
    moveDur: 0.62,
    targetCam: { scale: 1.55, focusX: 340, focusY: 900, rotX: 0, rotY: 0, rotZ: 0 },
    spotlightLabel: '一键切换 Dark Mode 极客终端',
    spotlightColor: '#60a5fa',
    holdAfter: 0.25,
    sound: 'chime',
  })

  d.state.cursor.visible = false
  await d.glideCamera({ scale: 1.0, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 5.0, rotY: -6.0, duration: 0.85, whoosh: true })
  await d.glideCamera({ scale: 0.96, focusX: STAGE_W / 2, focusY: STAGE_H / 2, rotX: 4.0, rotY: 6.0, duration: 1.45 })
  await d.fadeOutChapter()

  // =========================================================================
  // 🎬 26.2s ~ 30.2s: 续集片尾总结卡
  // =========================================================================
  d.logSfx('chime')
  await d.runSegment(4.0, (p) => {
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
  console.log(`[GrabDirector] 选课抢课番外续集渲染完成！总时长 ${d.time.toFixed(2)}s (${d.frameIndex} 帧) -> ${outVideoRaw}`)
}

run().catch((err) => {
  console.error('[GrabDirector] 渲染失败:', err)
  process.exit(1)
})
