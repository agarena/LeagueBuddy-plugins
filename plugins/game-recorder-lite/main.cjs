'use strict'

/**
 * game-recorder-lite 插件后端入口（LeagueBuddy 插件规范 v1 · §5.3）
 *
 * 宿主 fork 启动时环境变量：LB_PLUGIN_ID / LB_PLUGIN_DIR / LB_PLUGIN_DATA_DIR / LB_PLUGIN_CACHE_DIR / LB_PLUGIN_API_VERSION
 * IPC 信封：
 *   启动完成：插件 -> 宿主 { type: 'ready' }
 *   宿主 -> 插件请求：{ type: 'request', id, method, params } -> { type: 'response', id, result|error }
 *   插件 -> 宿主请求：{ type: 'host-request', id, method, params } <- { type: 'host-response', id, result|error }
 *   插件 -> 界面事件：{ type: 'ui-event', channel, payload }
 * 独立运行（node main.cjs 无 IPC fd）时，同样启动本地 HTTP 服务并在 stdout 打印 LB_PLUGIN_READY 与 LB_PLUGIN_SERVER_INFO。
 */

const fs = require('node:fs')
const path = require('node:path')

const pluginDir = path.resolve(process.env.LB_PLUGIN_DIR || __dirname)
const dataDir = path.resolve(process.env.LB_PLUGIN_DATA_DIR || path.join(pluginDir, 'data'))
const cacheDir = path.resolve(process.env.LB_PLUGIN_CACHE_DIR || path.join(pluginDir, 'cache'))
const cacheTmpDir = path.join(cacheDir, 'tmp')
const pluginId = process.env.LB_PLUGIN_ID || 'game-recorder-lite'
const apiVersion = Number(process.env.LB_PLUGIN_API_VERSION || 1)

// 把进程自身 TEMP/TMP 重定向到插件 cache/tmp（子进程也统一继承），杜绝写入系统临时目录
for (const d of [dataDir, cacheDir, cacheTmpDir]) fs.mkdirSync(d, { recursive: true })
process.env.TEMP = cacheTmpDir
process.env.TMP = cacheTmpDir
process.env.TMPDIR = cacheTmpDir

function log(level, message) {
  const line = `[${pluginId}][${level}] ${message}`
  try {
    if (level === 'error' || level === 'warn') console.error(line)
    else console.log(line)
  } catch (_) {}
}

function send(msg) {
  if (typeof process.send !== 'function' || process.connected === false) return false
  try {
    process.send(msg)
    return true
  } catch (err) {
    log('warn', `IPC 发送失败：${(err && err.message) || err}`)
    return false
  }
}

function emitUiEvent(channel, payload) {
  send({ type: 'ui-event', channel, payload })
}

let service = null
let info = null
let shuttingDown = false
let hostReqSeq = 0
const pendingHostRequests = new Map()

function hostRequest(method, params, timeoutMs = 8000) {
  if (typeof process.send !== 'function' || process.connected === false) {
    return Promise.reject(Object.assign(new Error('当前运行模式无宿主 IPC 通道'), { code: 'NO_HOST_IPC' }))
  }
  const id = `h${++hostReqSeq}-${Date.now()}`
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHostRequests.delete(id)
      reject(Object.assign(new Error(`宿主接口 ${method} 调用超时`), { code: 'HOST_REQUEST_TIMEOUT' }))
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    pendingHostRequests.set(id, { resolve, reject, timer, method })
    try {
      process.send({ type: 'host-request', id, method, params: params || {} })
    } catch (err) {
      clearTimeout(timer)
      pendingHostRequests.delete(id)
      reject(err)
    }
  })
}

function shutdown(code = 0) {
  if (shuttingDown) return
  shuttingDown = true
  try { if (service) service.disposeSync() } catch (_) {}
  const t = setTimeout(() => process.exit(code == null ? 0 : code), 30)
  if (typeof t.unref === 'function') t.unref()
}

// 顶层立即注册 IPC 消息处理，避免启动窗口内消息丢失
process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'host-response') {
    const pending = pendingHostRequests.get(msg.id)
    if (pending) {
      pendingHostRequests.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.error) {
        const err = new Error(msg.error.message || '宿主 API 错误')
        err.code = msg.error.code || 'HOST_API_ERROR'
        pending.reject(err)
      } else {
        pending.resolve(msg.result)
      }
    }
    return
  }

  if (msg.type === 'event') {
    try { if (service) service.handleHostEvent(String(msg.name || ''), msg.payload) } catch (_) {}
    return
  }

  if (msg.type !== 'request') return
  const id = msg.id
  const method = String(msg.method || '')
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {}

  const replyOk = (result) => send({ type: 'response', id, result: result === undefined ? null : result })
  const replyErr = (err) => send({
    type: 'response',
    id,
    error: {
      message: (err && err.message) || '插件后端错误',
      code: (err && err.code) || 'BACKEND_ERROR'
    }
  })

  try {
    // deactivate 立即回包并清理退出，赶在宿主 400/800ms 超时强杀之前完成
    if (method === 'deactivate') {
      replyOk({ ok: true })
      shutdown(0)
      return
    }
    if (method === 'onCacheClear' || method === 'cache.clear') {
      if (!service) { replyOk({ ok: true }); return }
      // 800ms 超时窗口内：同步停子进程并回包，延迟恢复在 service 内定时执行
      service.onCacheClear().then((r) => replyOk(r)).catch((err) => replyErr(err))
      return
    }

    // 让 service 在懒启动场景下就绪（start 异步执行，但 server.info 可能先于 start 完成被调用）
    const readyService = await ensureServiceStarted()
    let result
    switch (method) {
      case 'ping':
        result = { ok: true, at: Date.now() }
        break
      case 'server.info':
        result = info || await waitServerInfo()
        break
      case 'state.get':
        result = readyService.getState()
        break
      case 'settings.update':
        result = readyService.updateSettings(params)
        break
      case 'rules.update':
        result = readyService.updateRule(params)
        break
      case 'clip.saveNow':
        result = readyService.saveManualClip(params)
        break
      case 'clips.list':
        result = { clips: readyService.listClips() }
        break
      case 'clips.delete':
        result = readyService.deleteClip(params.id)
        break
      case 'clips.openFolder':
        result = await readyService.openClipFolder(params.id)
        break
      case 'clips.open':
        // 卡片点文件名：在文件管理器中定位该成片（explorer /select），不调用播放器
        result = await readyService.openClipFolder(params.id)
        break
      case 'recorder.start':
        result = readyService.startRecording()
        break
      case 'recorder.stop':
        result = readyService.stopRecording()
        break
      case 'recorder.restart':
        result = readyService.restartRecorder(params)
        break
      case 'tools.redetect':
        result = readyService.redetectTools()
        break
      case 'fixture.feed':
        result = readyService.feedFixture(params)
        break
      case 'fixture.reset':
        result = readyService.resetFixture()
        break
      case 'test.simulateStall':
        readyService._debugSimulateStall()
        result = { ok: true }
        break
      default:
        throw Object.assign(new Error(`未知方法：${method}`), { code: 'METHOD_NOT_FOUND' })
    }
    replyOk(result)
  } catch (err) {
    replyErr(err)
  }
})

let startPromise = null
function ensureServiceStarted() {
  if (!startPromise) startPromise = bootstrap()
  return startPromise
}

function waitServerInfo() {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const timer = setInterval(() => {
      if (info) { clearInterval(timer); resolve(info) }
      else if (Date.now() - t0 > 25000) { clearInterval(timer); reject(new Error('本地服务尚未就绪')) }
    }, 50)
  })
}

async function bootstrap() {
  const { createService } = require('./server/app.cjs')
  service = createService({
    pluginDir,
    dataDir,
    cacheDir,
    log,
    emitUi: emitUiEvent,
    hostRequest
  })

  // 先监听本地 HTTP 端口，再发 {type:'ready'}；重型采集器初始化放到 ready 之后后台执行，确保毫秒级就绪
  await new Promise((resolve, reject) => {
    service.server.once('error', reject)
    service.server.listen(0, '127.0.0.1', () => {
      service.server.removeListener('error', reject)
      resolve()
    })
  })

  const address = service.server.address()
  const port = address && address.port
  info = {
    port,
    token: service.token,
    baseUrl: `http://127.0.0.1:${port}`,
    pluginId,
    apiVersion
  }

  console.log('LB_PLUGIN_READY ' + JSON.stringify({ type: 'ready', pid: process.pid, port }))
  console.log('LB_PLUGIN_SERVER_INFO ' + JSON.stringify(info))
  send({ type: 'ready' })

  service.start()
  service.cleanupOrphanChildrenAsync().catch(() => {})
  log('info', `本地 HTTP 服务已启动：${info.baseUrl}（数据目录 ${dataDir}，缓存目录 ${cacheDir}）`)
  return service
}

process.on('disconnect', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(0))
process.on('exit', () => {
  try { if (service) service.disposeSync() } catch (_) {}
})
process.on('uncaughtException', (err) => {
  log('error', `未捕获异常：${(err && err.stack) || err}`)
})
process.on('unhandledRejection', (reason) => {
  log('error', `未处理的 Promise 拒绝：${(reason && reason.stack) || reason}`)
})

ensureServiceStarted().catch((err) => {
  log('error', `启动失败：${(err && err.stack) || err}`)
  process.exit(1)
})
