import { createMockDatabase } from './mockData.js'

export const mockDb = createMockDatabase()

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

export function installMockFetch() {
  // 清空旧缓存确保演示启动干净一致
  try {
    localStorage.clear()
    sessionStorage.clear()
  } catch {}

  // =========================================================================
  // 选课/抢课引擎状态机 + 可控 Mock EventSource (亮起真实「SSE 实时」绿标)
  // =========================================================================
  const grabState = {
    isRunning: false,
    isScheduled: false,
    scheduledTime: '13:00:00',
    sleepTime: 1.8,
    sleepJitter: 0.5,
    totalAttempts: 0,
    successCount: 0,
    failedCount: 0,
    duration: '00:00:00',
    tasks: [],
    logs: [],
    logSeq: 1,
    sseListeners: [],
    searchPool: [
      {
        kcId: '902018020_01',
        courseId: '902018020',
        seqNo: '01',
        displayId: '902018020-01',
        name: '人工智能伦理与前沿',
        teacher: '吴清源',
        credit: 2.0,
        seatsFree: 0,
        capacity: 90,
        schedule: '周三 10-11节 (1-16周)',
        classroom: '江安 一教A座 A304',
        campus: '江安',
        restriction: '全校本科生可选 · 限选 90 人',
      },
      {
        kcId: '311092020_02',
        courseId: '311092020',
        seqNo: '02',
        displayId: '311092020-02',
        name: '大模型应用开发实战',
        teacher: '沈景行',
        credit: 2.0,
        seatsFree: 0,
        capacity: 80,
        schedule: '周四 10-11节 (1-16周)',
        classroom: '江安 二基楼B座 B410',
        campus: '江安',
        restriction: '计算机/理工科优先 · 爆满待捡漏',
      },
      {
        kcId: '901055020_01',
        courseId: '901055020',
        seqNo: '01',
        displayId: '901055020-01',
        name: '影视鉴赏与视听语言',
        teacher: '林致远',
        credit: 2.0,
        seatsFree: 0,
        capacity: 120,
        schedule: '周二 10-11节 (1-16周)',
        classroom: '江安 综合楼C座 C207',
        campus: '江安',
        restriction: '通识美育热门课',
      },
    ],
  }

  function formatNowTime() {
    const d = new Date()
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
  }

  function pushGrabLog(level, message, timeStr) {
    const item = {
      id: grabState.logSeq++,
      time: timeStr || formatNowTime(),
      level,
      message,
    }
    grabState.logs.push(item)
    const evt = { data: JSON.stringify({ type: 'log', log: item }) }
    grabState.sseListeners.forEach((es) => {
      try {
        es.onmessage?.(evt)
      } catch {}
    })
    return item
  }

  // 暴露可控钩子给抢课续集导演脚本
  window.__MOCK_GRAB__ = {
    pushLog: pushGrabLog,
    setProgress({ attempts, duration, taskStatuses, successCount }) {
      if (attempts !== undefined) grabState.totalAttempts = attempts
      if (duration !== undefined) grabState.duration = duration
      if (successCount !== undefined) grabState.successCount = successCount
      if (Array.isArray(taskStatuses)) {
        grabState.tasks = grabState.tasks.map((t, idx) => {
          const patch = taskStatuses[idx]
          return patch ? { ...t, ...patch } : t
        })
      }
    },
    getState: () => grabState,
  }

  // 接管指向本地 48080 的 EventSource，立即呈现「SSE 实时」绿标且零网络报错
  const OrigEventSource = window.EventSource
  window.EventSource = function MockEventSource(url) {
    if (String(url).includes('/api/grab/logs/stream')) {
      const es = {
        url,
        readyState: 1,
        onopen: null,
        onmessage: null,
        onerror: null,
        close() {
          this.readyState = 2
          const idx = grabState.sseListeners.indexOf(this)
          if (idx >= 0) grabState.sseListeners.splice(idx, 1)
        },
      }
      grabState.sseListeners.push(es)
      setTimeout(() => {
        if (es.readyState === 1) {
          es.onopen?.({})
          if (grabState.logs.length === 0) {
            pushGrabLog('INFO', 'SSE 实时日志流已连接 · 川大选课引擎待命中', '12:59:52')
          }
        }
      }, 30)
      return es
    }
    return new OrigEventSource(url)
  }

  // 防止导出的 blob 链接弹出真实下载对话框
  const origClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function () {
    if (this.download || (this.href && this.href.startsWith('blob:'))) {
      return
    }
    return origClick.apply(this, arguments)
  }

  const origFetch = window.fetch.bind(window)
  window.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input?.url || ''
    const url = rawUrl.replace(/^https?:\/\/[^/]+/, '')
    const method = (init?.method || 'GET').toUpperCase()

    // 拦截同源客户端令牌端点
    if (url.includes('/api/scu-urp/client-token')) {
      return jsonResp({ success: true, token: 'cli_promo_demo_token', expiresIn: 3600 })
    }

    if (url.startsWith('/api/health')) {
      return jsonResp({ status: 'ok', version: '1.2.0', uptimeSeconds: 1842, ocrReady: true, keepAliveActive: true })
    }

    if (url.startsWith('/api/status')) {
      return jsonResp({
        isLoggedIn: true,
        hasCredentials: true,
        username: '2024141460***',
        studentName: '林星遥',
        authType: 'unified_sso',
        keepAliveActive: true,
        electricity: { isLoggedIn: true, roomDisplay: mockDb.electricityStatus.roomDisplay },
      })
    }

    if (url.startsWith('/api/auth/saved-credentials')) {
      return jsonResp({ hasSaved: true, username: '2024141460***', authType: 'unified_sso' })
    }

    if (url.startsWith('/api/auth/ticket')) {
      return jsonResp({ success: true, ticket: 'tkt_demo_once' })
    }

    if (url.startsWith('/api/schedule/export-ics')) {
      if (url.includes('download=true') || (init.body && String(init.body).includes('"download":true'))) {
        const ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SCU-URP-DSH//CN\r\nEND:VCALENDAR\r\n'
        return new Response(ics, {
          status: 200,
          headers: {
            'Content-Type': 'text/calendar; charset=utf-8',
            'Content-Disposition': 'attachment; filename="scu_schedule_2026.ics"',
          },
        })
      }
      return jsonResp({ success: true, eventCount: 168, startDate: mockDb.schedule.firstMondayDate, alarmMinutes: 15 })
    }

    if (url.startsWith('/api/schedule')) {
      return jsonResp(mockDb.schedule)
    }

    if (url.startsWith('/api/todos')) {
      if (method === 'POST') {
        try {
          const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
          mockDb.setTodos(body.todos || [])
        } catch {}
        return jsonResp({ success: true, todos: mockDb.getTodos() })
      }
      return jsonResp({ todos: mockDb.getTodos() })
    }

    if (url.startsWith('/api/grades/export-csv')) {
      return new Response('\ufeff课程,成绩\r\n编译原理,95\r\n', {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="scu_grades_all.csv"',
        },
      })
    }

    if (url.startsWith('/api/grades')) {
      return jsonResp(mockDb.grades)
    }

    if (url.startsWith('/api/program/scheme')) {
      return jsonResp(mockDb.studyPlan)
    }

    if (url.startsWith('/api/exams')) {
      return jsonResp(mockDb.exams)
    }

    if (url.startsWith('/api/classrooms/free')) {
      return jsonResp(mockDb.classrooms)
    }

    if (url.startsWith('/api/electricity/history')) {
      return jsonResp(mockDb.electricityHistory)
    }

    if (url.startsWith('/api/electricity/status')) {
      return jsonResp(mockDb.electricityStatus)
    }

    if (url.startsWith('/api/wfw/card/bookkeeping')) {
      return jsonResp(mockDb.cardBookkeeping)
    }

    if (url.startsWith('/api/wfw/card/status')) {
      return jsonResp(mockDb.cardStatus)
    }

    if (url.startsWith('/api/wfw/network/status')) {
      return jsonResp(mockDb.networkStatus)
    }

    // =========================================================================
    // 选课/抢课引擎全量 Mock API
    // =========================================================================
    if (url.startsWith('/api/grab/phases')) {
      return jsonResp({
        currentPhase: 'free',
        phases: [
          { id: 'plan', name: '方案选课', allowEmptySearch: true },
          { id: 'depart', name: '系任选课', allowEmptySearch: true },
          { id: 'school', name: '校任选课', allowEmptySearch: true },
          { id: 'free', name: '自由选课', allowEmptySearch: false },
        ],
      })
    }

    if (url.startsWith('/api/grab/config')) {
      if (method === 'POST') {
        try {
          const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
          if (body.sleepTime !== undefined) grabState.sleepTime = Number(body.sleepTime)
          if (body.sleepJitter !== undefined) grabState.sleepJitter = Number(body.sleepJitter)
        } catch {}
      }
      return jsonResp({ sleepTime: grabState.sleepTime, sleepJitter: grabState.sleepJitter })
    }

    if (url.startsWith('/api/grab/scheduled')) {
      if (method === 'POST') {
        try {
          const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
          grabState.scheduledTime = body.scheduledTime || '13:00:00'
          grabState.isScheduled = true
        } catch {}
        return jsonResp({ success: true, isScheduled: true, scheduledTime: grabState.scheduledTime, message: `已开启定时开抢 (${grabState.scheduledTime})` })
      }
      if (method === 'DELETE') {
        grabState.isScheduled = false
        return jsonResp({ success: true })
      }
      return jsonResp({ isScheduled: grabState.isScheduled, scheduledTime: grabState.scheduledTime })
    }

    if (url.startsWith('/api/grab/search')) {
      return jsonResp({ courses: grabState.searchPool })
    }

    if (url.startsWith('/api/grab/tasks') && method === 'POST') {
      try {
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
        const cid = String(body.courseId || '902018020')
        const seq = String(body.seqNo || '01')
        const kcId = `${cid}_${seq}`
        const matched = grabState.searchPool.find((c) => c.kcId === kcId || (c.courseId === cid && c.seqNo === seq))
        const course = matched || {
          kcId,
          courseId: cid,
          seqNo: seq,
          displayId: `${cid}-${seq}`,
          name: body.name || '自定义目标课程',
          teacher: body.teacher || '',
        }
        if (!grabState.tasks.some((t) => t.kcId === course.kcId)) {
          grabState.tasks.push({
            kcId: course.kcId,
            course,
            status: 'WAITING',
            attempts: 0,
            lastMessage: '已加入待抢队列，等待启动',
          })
          pushGrabLog('INFO', `已加入目标队列：《${course.name}》(${course.displayId})`, '12:59:55')
        }
      } catch {}
      return jsonResp({ success: true, tasks: grabState.tasks, message: '已加入抢课队列' })
    }

    if (url.startsWith('/api/grab/tasks')) {
      return jsonResp({ tasks: grabState.tasks })
    }

    if (url.startsWith('/api/grab/start') && method === 'POST') {
      grabState.isRunning = true
      grabState.duration = '00:00:01'
      grabState.tasks = grabState.tasks.map((t) => ({
        ...t,
        status: t.status === 'SUCCESS' ? 'SUCCESS' : 'GRABBING',
        attempts: Math.max(1, t.attempts),
        lastMessage: t.status === 'SUCCESS' ? t.lastMessage : '高频余量探测中...',
      }))
      return jsonResp({ success: true, message: '抢课引擎已启动，开始实时监测余量' })
    }

    if (url.startsWith('/api/grab/stop') && method === 'POST') {
      grabState.isRunning = false
      return jsonResp({ success: true, message: '已停止抢课引擎' })
    }

    if (url.startsWith('/api/grab/status')) {
      const waitingCount = grabState.tasks.filter((t) => t.status === 'WAITING').length
      const grabbingCount = grabState.tasks.filter((t) => t.status === 'GRABBING').length
      return jsonResp({
        isRunning: grabState.isRunning,
        isScheduled: grabState.isScheduled,
        scheduledTime: grabState.scheduledTime,
        duration: grabState.duration,
        totalAttempts: grabState.totalAttempts,
        successCount: grabState.successCount,
        failedCount: grabState.failedCount,
        waitingCount,
        grabbingCount,
      })
    }

    if (url.startsWith('/api/grab/logs')) {
      return jsonResp({ logs: grabState.logs, latestId: grabState.logSeq - 1 })
    }

    return origFetch(input, init)
  }
}
