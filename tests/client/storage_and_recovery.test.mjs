import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const bundleDir = process.env.SCU_CLIENT_TEST_BUNDLE_DIR
assert.ok(bundleDir, '请通过 `npm run test:client` 运行前端自动化测试')

function createQuotaStorage({ maxKeys = Infinity } = {}) {
  const map = new Map()
  return {
    _map: map,
    get length() {
      return map.size
    },
    key(idx) {
      return Array.from(map.keys())[idx] ?? null
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      if (!map.has(k) && map.size >= maxKeys) {
        const err = new Error('QuotaExceededError')
        err.name = 'QuotaExceededError'
        throw err
      }
      map.set(String(k), String(v))
    },
    removeItem(k) {
      map.delete(String(k))
    },
    clear() {
      map.clear()
    },
  }
}

let seq = 0
async function setupEnv(storageOpts) {
  seq += 1
  const localStorage = createQuotaStorage(storageOpts)
  const sessionStorage = createQuotaStorage()
  globalThis.window = {
    location: { origin: 'http://127.0.0.1:5173' },
    fetch: async () => new Response('{}', { status: 200 }),
    localStorage,
    sessionStorage,
  }
  globalThis.localStorage = localStorage
  globalThis.sessionStorage = sessionStorage
  const api = await import(`${pathToFileURL(path.join(bundleDir, 'api.mjs')).href}?s=${seq}`)
  const ui = await import(`${pathToFileURL(path.join(bundleDir, 'UiPrimitives.mjs')).href}?s=${seq}`)
  return { api, ui, localStorage }
}

test('SCU_CACHE 离线快照防损坏：自动清除坏 JSON 与异常 schema，并按代次隔离阻断旧请求回写', async () => {
  const { api, localStorage } = await setupEnv()

  // 1. 损坏 JSON 自动清理返回 null
  localStorage.setItem('scu_cache_schedule', '{corrupted_json')
  assert.equal(api.SCU_CACHE.get('schedule'), null)
  assert.equal(localStorage.getItem('scu_cache_schedule'), null)

  // 2. 合法 JSON 但非法结构（原始值 / 数组 / 缺少 timestamp）自动清理返回 null
  localStorage.setItem('scu_cache_grades', JSON.stringify(['not', 'entry']))
  assert.equal(api.SCU_CACHE.get('grades'), null)
  assert.equal(localStorage.getItem('scu_cache_grades'), null)

  localStorage.setItem('scu_cache_exams', JSON.stringify({ data: { exams: [] } }))
  assert.equal(api.SCU_CACHE.get('exams'), null)

  // 3. 正常写入 + 过期代次防回写（模拟切学号前发出的在途请求）
  const epochBefore = api.SCU_CACHE.getEpoch()
  api.SCU_CACHE.set('schedule', { courses: [{ name: '旧账号课程' }] }, epochBefore)
  assert.equal(api.SCU_CACHE.get('schedule')?.data?.courses?.[0]?.name, '旧账号课程')

  api.SCU_CACHE.clearAll()
  assert.ok(api.SCU_CACHE.getEpoch() > epochBefore)
  const rejected = api.SCU_CACHE.set('schedule', { courses: [{ name: '迟到旧数据' }] }, epochBefore)
  assert.equal(rejected, null)
  assert.equal(api.SCU_CACHE.get('schedule'), null)
})

test('SCU_CUSTOM_SCHEDULE_STORE 不可变返回 + 坏数据兜底 + QuotaExceededError 腾挪缓存自救', async () => {
  const { api, localStorage } = await setupEnv({ maxKeys: 3 })

  // 损坏 JSON 自动回退空结构
  localStorage.setItem(api.SCU_CUSTOM_SCHEDULE_STORE.KEY, '{{bad')
  const empty = api.SCU_CUSTOM_SCHEDULE_STORE.load()
  assert.deepEqual(empty, { overrides: {}, customCourses: [] })

  // 填满 localStorage 的旧学术缓存
  localStorage.clear()
  localStorage.setItem('scu_cache_a', JSON.stringify({ data: 1, timestamp: 100 }))
  localStorage.setItem('scu_cache_b', JSON.stringify({ data: 2, timestamp: 200 }))
  localStorage.setItem('scu_cache_c', JSON.stringify({ data: 3, timestamp: 300 }))

  // 触发 QuotaExceededError 后应自动淘汰旧 scu_cache_* 并成功写入自定义课表
  const saved = api.SCU_CUSTOM_SCHEDULE_STORE.save({
    overrides: { c1: { classroom: '一教B203' } },
    customCourses: [{ id: 'custom_1', name: '研讨课' }],
  })
  assert.equal(saved.customCourses.length, 1)
  assert.ok(localStorage.getItem(api.SCU_CUSTOM_SCHEDULE_STORE.KEY))

  // 不可变性校验：修改返回值绝不污染内部缓存
  saved.customCourses.push({ id: 'mutated' })
  saved.overrides.c1 = { classroom: '被外部篡改' }
  const loaded = api.SCU_CUSTOM_SCHEDULE_STORE.load()
  assert.equal(loaded.customCourses.length, 1)
  assert.equal(loaded.overrides.c1.classroom, '一教B203')
})

test('clearAllUserLocalState 切换学号/退出登录全量清扫全部隐私存储，杜绝跨账号串号', async () => {
  const { api, localStorage } = await setupEnv()

  api.setActiveStoredUser('2024141220001')
  api.SCU_CACHE.set('schedule', { courses: [{ name: 'A同学课表' }] })
  api.SCU_CACHE.set('grades', { grades: [{ name: 'A同学成绩' }] })
  api.SCU_CUSTOM_SCHEDULE_STORE.save({
    overrides: { k: { note: 'A同学备注' } },
    customCourses: [{ id: 'custom_a', name: 'A同学自定日程' }],
  })
  localStorage.setItem('scu_course_todos', JSON.stringify([{ id: 't1', text: 'A同学作业' }]))
  localStorage.setItem('scu_study_plan_dismissed_v1', JSON.stringify(['CS101']))
  // 非用户隐私的界面主题偏好不应被误删
  localStorage.setItem('scu_theme_mode_v1', 'dark')

  // 等待调度写盘完成
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(localStorage.getItem('scu_cache_schedule'))

  api.clearAllUserLocalState()

  assert.equal(api.getActiveStoredUser(), '')
  assert.equal(api.SCU_CACHE.get('schedule'), null)
  assert.equal(api.SCU_CACHE.get('grades'), null)
  assert.equal(localStorage.getItem('scu_cache_schedule'), null)
  assert.equal(localStorage.getItem('scu_cache_grades'), null)
  assert.equal(localStorage.getItem('scu_course_todos'), null)
  assert.equal(localStorage.getItem('scu_study_plan_dismissed_v1'), null)
  assert.deepEqual(api.SCU_CUSTOM_SCHEDULE_STORE.load(), { overrides: {}, customCourses: [] })
  assert.equal(localStorage.getItem('scu_theme_mode_v1'), 'dark')
})

test('ErrorBoundary 清缓存自愈路径：隔离渲染异常、清除关联缓存、触发 onHardReset 并递增 retrySeq 重建子树', async () => {
  const { api, ui, localStorage } = await setupEnv()
  const { ErrorBoundary } = ui

  // 预设损坏关联缓存（直接在 localStorage 和 SCU_CACHE 写入）
  localStorage.setItem('scu_cache_schedule', JSON.stringify({ data: { broken: true }, timestamp: Date.now() }))
  api.SCU_CACHE.set('schedule', { broken: true })
  assert.ok(api.SCU_CACHE.get('schedule'))

  let hardResetInvoked = false
  const instance = new ErrorBoundary({
    cacheKey: 'schedule',
    resetKey: '0-schedule',
    title: '课表模块渲染异常',
    onHardReset: () => {
      hardResetInvoked = true
    },
    children: React.createElement('div', null, 'OK'),
  })

  // 模拟 React 捕获子组件抛错
  const derived = ErrorBoundary.getDerivedStateFromError(new Error('模拟渲染崩溃'))
  instance.state = { ...instance.state, ...derived }
  const fallbackMarkup = renderToStaticMarkup(instance.render())
  assert.match(fallbackMarkup, /课表模块渲染异常/)
  assert.match(fallbackMarkup, /模拟渲染崩溃/)
  assert.match(fallbackMarkup, /清除缓存并恢复/)

  // 捕获 setState updater 调用，验证点击「清除缓存并恢复」清除缓存并安全复原
  instance.setState = (updater) => {
    const patch = typeof updater === 'function' ? updater(instance.state) : updater
    instance.state = { ...instance.state, ...patch }
  }
  instance.handleHardReset()

  assert.equal(hardResetInvoked, true)
  assert.equal(localStorage.getItem('scu_cache_schedule'), null)
  assert.equal(instance.state.hasError, false)
  assert.equal(instance.state.error, null)
  assert.equal(instance.state.retrySeq, 1)

  // 验证切换 resetKey（如切号/换标签）也会自动复位错误边界
  instance.state = { hasError: true, error: new Error('再次异常'), retrySeq: 1 }
  instance.props = { ...instance.props, resetKey: '1-schedule' }
  instance.componentDidUpdate({ resetKey: '0-schedule' })
  assert.equal(instance.state.hasError, false)
})
