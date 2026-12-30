'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync, spawn } = require('node:child_process')

const SYSTEM32 = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32'
const TASKKILL = path.join(SYSTEM32, 'taskkill.exe')

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function round3(value) {
  return Math.round((Number(value) || 0) * 1000) / 1000
}

function errorWithCode(message, code) {
  const err = new Error(message)
  err.code = code || 'PLUGIN_ERROR'
  return err
}

function atomicWriteJson(filePath, value) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(tmp, filePath)
  } finally {
    try { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }) } catch (_) {}
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    const data = JSON.parse(text)
    return data == null ? fallback : data
  } catch (_) {
    return fallback
  }
}

function escapeConcatPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/'/g, "'\\''")
}

function buildConcatList(filePaths) {
  return filePaths.map((p) => `file '${escapeConcatPath(p)}'`).join('\n') + '\n'
}

function safeFileInside(baseDir, targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null
  const base = path.resolve(baseDir)
  const target = path.resolve(targetPath)
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return target
}

function isPidAlive(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (err) {
    return !!(err && err.code === 'EPERM')
  }
}

// 批量同步杀进程树：一次 taskkill 进程同时传多个 /PID（原生支持），避免逐个启动 taskkill 拖慢清缓存回包
function syncKillPidTrees(pids) {
  const uniq = [...new Set((Array.isArray(pids) ? pids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid))]
  if (!uniq.length) return false
  let killed = false
  const args = []
  for (const n of uniq) args.push('/PID', String(n))
  args.push('/T', '/F')
  try {
    const r = spawnSync(TASKKILL, args, {
      windowsHide: true,
      timeout: 1200,
      stdio: 'ignore'
    })
    if (r.status === 0) killed = true
  } catch (_) {}
  for (const n of uniq) {
    try {
      process.kill(n, 'SIGKILL')
      killed = true
    } catch (_) {}
  }
  return killed
}

function syncKillPidTree(pid) {
  return syncKillPidTrees([pid])
}

function runProcess(cmd, args, options = {}) {
  const spawnImpl = typeof options.spawn === 'function' ? options.spawn : spawn
  const timeoutMs = Number(options.timeoutMs) || 120000
  const maxStderr = Number(options.maxStderrBytes) || 32768
  const maxStdout = Number(options.maxStdoutBytes) || 4 * 1024 * 1024
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(cmd, args, {
        windowsHide: true,
        cwd: options.cwd || undefined,
        env: options.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (err) {
      resolve({ ok: false, code: -1, signal: null, stdout: '', stderr: (err && err.message) || String(err) })
      return
    }
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch (_) {}
      if (child.pid) {
        try { spawnSync(TASKKILL, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000, stdio: 'ignore' }) } catch (_) {}
      }
      finish({ ok: false, code: -1, signal: 'TIMEOUT', stdout, stderr: `${stderr}\n进程执行超时` })
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const s = chunk.toString('utf8')
        if (options.onStdout) {
          try { options.onStdout(s) } catch (_) {}
        }
        if (stdout.length < maxStdout) stdout += s
      })
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
        if (stderr.length > maxStderr) stderr = stderr.slice(-maxStderr)
      })
    }
    child.on('error', (err) => finish({ ok: false, code: -1, signal: null, stdout, stderr: `${stderr}\n${(err && err.message) || String(err)}` }))
    child.on('exit', (code, signal) => finish({ ok: code === 0, code: code == null ? -1 : code, signal: signal || null, stdout, stderr }))
  })
}

function formatStamp(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

module.exports = {
  SYSTEM32,
  clamp,
  clampInt,
  round3,
  errorWithCode,
  atomicWriteJson,
  readJsonSafe,
  escapeConcatPath,
  buildConcatList,
  safeFileInside,
  isPidAlive,
  syncKillPidTree,
  syncKillPidTrees,
  runProcess,
  formatStamp
}
