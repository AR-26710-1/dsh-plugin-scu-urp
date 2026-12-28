import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const bundleDir = process.env.SCU_CLIENT_TEST_BUNDLE_DIR
assert.ok(bundleDir, '请通过 `npm run test:client` 运行前端自动化测试')

function createMemoryStorage() {
  const map = new Map()
  return {
    get length() {
      return map.size
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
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
async function loadModules({ tauri = false, invokeImpl = null } = {}) {
  seq += 1
  const localStorage = createMemoryStorage()
  const sessionStorage = createMemoryStorage()
  const openedUrls = []
  globalThis.window = {
    location: { origin: tauri ? 'http://tauri.localhost' : 'http://127.0.0.1:5173' },
    fetch: async () => new Response('{}', { status: 200 }),
    localStorage,
    sessionStorage,
    open: (url) => {
      openedUrls.push(url)
      return null
    },
  }
  if (tauri) {
    globalThis.window.__TAURI_INTERNALS__ = {
      invoke: invokeImpl || (async () => null),
    }
  }
  globalThis.localStorage = localStorage
  globalThis.sessionStorage = sessionStorage

  const api = await import(`${pathToFileURL(path.join(bundleDir, 'api.mjs')).href}?u=${seq}`)
  const settings = await import(`${pathToFileURL(path.join(bundleDir, 'SettingsView.mjs')).href}?u=${seq}`)
  return { api, settings, openedUrls }
}

const SAMPLE_UPDATE_INFO = {
  checked: true,
  hasUpdate: true,
  currentVersion: '2.0.3',
  latestVersion: '2.0.4',
  releaseName: 'v2.0.4 更新体验升级',
  releaseNotes: '区分 Tauri 桌面端与 DSH 插件更新交互',
  releaseUrl: 'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/tag/v2.0.4',
  repoUrl: 'https://github.com/AR-26710-1/dsh-plugin-scu-urp',
  installerUrl: 'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/SCU-URP-Assistant_2.0.4_x64-setup.exe',
  checkedAt: '2026-12-28 12:30:00',
  source: 'release',
}

test('DSH 插件端检测到新版本时保留「复制 AI 更新指令」且不展示桌面端更新按钮', async () => {
  const { settings } = await loadModules({ tauri: false })
  const html = renderToStaticMarkup(
    React.createElement(settings.SettingsView, {
      isLoggedIn: false,
      updateInfo: SAMPLE_UPDATE_INFO,
      autoCheckUpdate: true,
    })
  )

  assert.match(html, /插件版本与更新/)
  assert.match(html, /复制 AI 更新指令/)
  assert.doesNotMatch(html, /立即下载并更新/)
  assert.doesNotMatch(html, /直接下载新版安装包/)
})

test('Tauri 2 桌面端在签名自动更新就绪时渲染「立即下载并更新」及进度条，隐藏 DSH 指令', async () => {
  const { settings } = await loadModules({ tauri: true })
  const html = renderToStaticMarkup(
    React.createElement(settings.SettingsView, {
      isLoggedIn: false,
      updateInfo: SAMPLE_UPDATE_INFO,
      desktopUpdaterInfo: {
        supported: true,
        available: true,
        currentVersion: '2.0.3',
        version: '2.0.4',
        reason: 'ready',
      },
      initialUpdateProgress: {
        phase: 'downloading',
        version: '2.0.4',
        downloadedBytes: 5 * 1024 * 1024,
        totalBytes: 20 * 1024 * 1024,
        percent: 25.0,
        error: null,
      },
      autoCheckUpdate: true,
    })
  )

  assert.match(html, /桌面端版本与更新/)
  assert.match(html, /正在下载新版安装包/)
  assert.match(html, /5\.0 MB/)
  assert.match(html, /20\.0 MB/)
  assert.match(html, /25\.0%/)
  assert.doesNotMatch(html, /复制 AI 更新指令/)
  assert.doesNotMatch(html, /DeepSeek Harness/)

  // 未开始下载时展示主按钮文案「立即下载并更新」
  const readyHtml = renderToStaticMarkup(
    React.createElement(settings.SettingsView, {
      isLoggedIn: false,
      updateInfo: SAMPLE_UPDATE_INFO,
      desktopUpdaterInfo: {
        supported: true,
        available: true,
        currentVersion: '2.0.3',
        version: '2.0.4',
        reason: 'ready',
      },
      autoCheckUpdate: true,
    })
  )
  assert.match(readyHtml, /立即下载并更新/)
})

test('Tauri 2 桌面端未启用签名 / 清单缺失 / 检查失败时优雅降级为「直接下载新版安装包」', async () => {
  const { settings } = await loadModules({ tauri: true })
  for (const du of [
    { supported: false, available: false, reason: 'pubkey_unconfigured' },
    { supported: true, available: false, reason: 'manifest_unavailable', error: '404' },
    { supported: true, available: false, reason: 'check_failed', error: 'timeout' },
  ]) {
    const html = renderToStaticMarkup(
      React.createElement(settings.SettingsView, {
        isLoggedIn: false,
        updateInfo: SAMPLE_UPDATE_INFO,
        desktopUpdaterInfo: du,
        autoCheckUpdate: true,
      })
    )
    assert.match(html, /桌面端版本与更新/)
    assert.match(html, /直接下载新版安装包/)
    assert.match(html, /本地加密凭据与课表数据会自动保留/)
    assert.doesNotMatch(html, /立即下载并更新/)
    assert.doesNotMatch(html, /复制 AI 更新指令/)
    assert.doesNotMatch(html, /DeepSeek Harness/)
  }

  assert.equal(
    settings.resolveUpdateUiMode({ inTauri: true, desktopUpdater: { supported: true, available: true }, autoUpdateFailed: true }),
    'tauri_direct_download'
  )
  assert.equal(settings.formatUpdateBytes(0), '0 B')
  assert.equal(settings.formatUpdateBytes(2048), '2 KB')
  assert.equal(settings.formatUpdateBytes(1.5 * 1024 * 1024), '1.5 MB')
})

test('resolveDesktopDownloadUrl 按优先级回退且过滤 .zip/.sig 压缩包与签名文件', async () => {
  const { api } = await loadModules({ tauri: true })

  // 1. 优先使用 GitHub Release 资产直链
  assert.equal(
    api.resolveDesktopDownloadUrl(SAMPLE_UPDATE_INFO, { downloadUrl: 'https://example.com/other.exe' }),
    SAMPLE_UPDATE_INFO.installerUrl
  )

  // 2. installerUrl 缺失时使用 updater 提供的 .exe/.msi 直链
  assert.equal(
    api.resolveDesktopDownloadUrl(
      { latestVersion: '2.0.4', repoUrl: 'https://github.com/AR-26710-1/dsh-plugin-scu-urp' },
      { downloadUrl: 'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/app-setup.exe' }
    ),
    'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/app-setup.exe'
  )

  // 3. 过滤 .zip / .sig 并回退 releaseUrl
  assert.equal(
    api.resolveDesktopDownloadUrl(
      {
        latestVersion: '2.0.4',
        releaseUrl: 'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/tag/v2.0.4',
      },
      { downloadUrl: 'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/download/v2.0.4/app.nsis.zip' }
    ),
    'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/tag/v2.0.4'
  )

  // 4. package 降级源拼装 releases/latest
  assert.equal(
    api.resolveDesktopDownloadUrl({ latestVersion: '2.0.4', source: 'package' }, null),
    'https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/latest'
  )
})

test('checkDesktopUpdate IPC 异常零报错降级；openExternalUrl 严禁非 HTTPS 协议', async () => {
  const { api, openedUrls } = await loadModules({
    tauri: true,
    invokeImpl: async (cmd, args) => {
      if (cmd === 'check_desktop_update') throw new Error('updater offline')
      if (cmd === 'open_external_url') return args.url
      return null
    },
  })

  const checkRes = await api.checkDesktopUpdate()
  assert.equal(checkRes.supported, false)
  assert.equal(checkRes.available, false)
  assert.equal(checkRes.reason, 'ipc_error')
  assert.match(checkRes.error, /updater offline/)

  await assert.rejects(() => api.openExternalUrl('http://insecure.example/setup.exe'), /HTTPS/)
  await assert.rejects(() => api.openExternalUrl('javascript:alert(1)'), /HTTPS/)

  const ok = await api.openExternalUrl('https://github.com/AR-26710-1/dsh-plugin-scu-urp/releases/latest')
  assert.equal(ok, true)
  assert.equal(openedUrls.length, 0)
})
