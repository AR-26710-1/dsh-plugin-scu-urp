import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const srcDir = path.join(repoRoot, 'server')
const destDir = path.join(repoRoot, 'src-tauri', 'resources', 'server')

const EXCLUDED_DIRS = new Set(['data', '__pycache__', '.pytest_cache', '.venv', 'venv'])
const EXCLUDED_FILES = new Set([
  '.credentials.json',
  '.auth_secret',
  'ele_session.json',
  'runtime.json',
  '.session.cache',
])

function shouldSkipFile(name) {
  const lower = name.toLowerCase()
  if (EXCLUDED_FILES.has(lower)) return true
  if (lower.startsWith('test_') && lower.endsWith('.py')) return true
  if (
    lower.endsWith('.secret') ||
    lower.endsWith('.auth_secret') ||
    lower.endsWith('.pyc') ||
    lower.endsWith('.pyo') ||
    lower.endsWith('.bak') ||
    lower.endsWith('.tmp')
  ) {
    return true
  }
  if (lower.endsWith('.session.json')) return true
  return false
}

function collectFiles(root, current = root, out = new Map(), applyExclusions = true) {
  if (!fs.existsSync(current)) return out
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name)
    if (entry.isDirectory()) {
      if (applyExclusions && EXCLUDED_DIRS.has(entry.name.toLowerCase())) continue
      collectFiles(root, full, out, applyExclusions)
    } else if (entry.isFile()) {
      if (applyExclusions && shouldSkipFile(entry.name)) continue
      const rel = path.relative(root, full)
      out.set(rel, full)
    }
  }
  return out
}

function pruneEmptyDirs(dir, rootDir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptyDirs(path.join(dir, entry.name), rootDir)
    }
  }
  if (dir !== rootDir && fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir)
  }
}

function syncServerResources() {
  const start = Date.now()
  if (!fs.existsSync(srcDir)) {
    throw new Error(`未找到源目录: ${srcDir}`)
  }
  fs.mkdirSync(destDir, { recursive: true })

  const srcFiles = collectFiles(srcDir, srcDir, new Map(), true)
  // 目标目录不做排除过滤，确保历史残留的 test_*.py / .auth_secret / runtime.json / data/* 也能彻底清除
  const destFiles = collectFiles(destDir, destDir, new Map(), false)
  let copied = 0
  let skipped = 0
  let removed = 0

  for (const [rel, srcPath] of srcFiles.entries()) {
    const dstPath = path.join(destDir, rel)
    let needCopy = true
    if (fs.existsSync(dstPath)) {
      const srcBuf = fs.readFileSync(srcPath)
      const dstBuf = fs.readFileSync(dstPath)
      if (srcBuf.length === dstBuf.length && srcBuf.equals(dstBuf)) {
        needCopy = false
      }
    }
    if (needCopy) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true })
      const tmpPath = `${dstPath}.${process.pid}.tmp`
      try {
        fs.copyFileSync(srcPath, tmpPath)
        fs.renameSync(tmpPath, dstPath)
      } catch (err) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
        } catch (_) {}
        throw err
      }
      copied += 1
    } else {
      skipped += 1
    }
  }

  for (const [rel, dstPath] of destFiles.entries()) {
    if (!srcFiles.has(rel)) {
      fs.unlinkSync(dstPath)
      removed += 1
    }
  }
  pruneEmptyDirs(destDir, destDir)

  console.log(
    `[SCU-URP] server 资源同步完成: 更新 ${copied} 个, 跳过 ${skipped} 个, 移除 ${removed} 个 (${Date.now() - start}ms)`,
  )
}

syncServerResources()
