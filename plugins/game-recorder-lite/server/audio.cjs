'use strict'

// 自带 audiocap.exe（WASAPI 系统环回采集器）子进程生命周期管理。
// 握手顺序：stderr 先给 AUDIO_PORT 与 AUDIO_T0_US（已立即开始采集缓存），随后插件启动 ffmpeg 连入拉 PCM。

const fs = require('node:fs')
const { spawn } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { syncKillPidTree, errorWithCode } = require('./util.cjs')

function startAudioCap(options = {}) {
  const exePath = options.audiocapPath
  if (!exePath || !fs.existsSync(exePath)) {
    return Promise.reject(errorWithCode(`未找到音频采集器：${exePath || '(空路径)'}`, 'AUDIOCAP_MISSING'))
  }
  const cwd = options.cwd
  const env = options.env
  const log = typeof options.log === 'function' ? options.log : () => {}
  const emitter = new EventEmitter()

  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exePath, ['--tcp-port', '0', '--parent-pid', String(process.pid)], {
        cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (err) {
      reject(errorWithCode(`启动 audiocap 失败：${err.message}`, 'AUDIOCAP_SPAWN_FAILED'))
      return
    }

    let stderrBuf = ''
    let stderrTail = ''
    let port = 0
    let audioT0Us = 0
    let ready = false
    let settled = false
    let exited = false
    let exitInfo = null

    const handle = {
      pid: child.pid,
      child,
      get port() { return port },
      get audioT0Us() { return audioT0Us },
      get exited() { return exited },
      writeGuard(ffmpegPid, startTimeMs) {
        if (exited || child.stdin.destroyed) return false
        try {
          child.stdin.write(`GUARD ${ffmpegPid} ${Math.round(startTimeMs)}\n`)
          return true
        } catch (_) { return false }
      },
      quit(timeoutMs = 500) {
        if (exited) return Promise.resolve(true)
        return new Promise((res) => {
          const timer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch (_) {}
            if (!exited) { try { syncKillPidTree(handle.pid) } catch (_) {} }
            res(true)
          }, timeoutMs)
          emitter.once('exit', () => { clearTimeout(timer); res(true) })
          try { child.stdin.write('QUIT\n') } catch (_) {}
        })
      },
      killSync() {
        try { child.kill('SIGKILL') } catch (_) {}
        if (handle.pid) syncKillPidTree(handle.pid)
      }
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { handle.killSync() } catch (_) {}
      reject(errorWithCode(`audiocap 启动超时（stderr: ${stderrTail.slice(-300)}）`, 'AUDIOCAP_READY_TIMEOUT'))
    }, Number(options.timeoutMs) || 8000)

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      stderrTail = (stderrTail + text).slice(-6000)
      stderrBuf += text
      let idx
      while ((idx = stderrBuf.indexOf('\n')) >= 0) {
        const line = stderrBuf.slice(0, idx).trim()
        stderrBuf = stderrBuf.slice(idx + 1)
        if (!line) continue
        if (line.startsWith('AUDIO_PORT=')) {
          port = Number(line.slice('AUDIO_PORT='.length)) || 0
        } else if (line.startsWith('AUDIO_T0_US=')) {
          audioT0Us = Number(line.slice('AUDIO_T0_US='.length)) || 0
        } else if (line.startsWith('AUDIO_READY')) {
          ready = true
        } else if (line.startsWith('AUDIO_STAT') || line.startsWith('AUDIO_WARN')) {
          log('info', `[audiocap] ${line}`)
        } else if (line.startsWith('AUDIO_ERROR')) {
          log('warn', `[audiocap] ${line}`)
        }
      }
      if (!settled && ready && port > 0 && audioT0Us > 0) {
        settled = true
        clearTimeout(timer)
        resolve(handle)
      }
    })

    child.stdout.on('data', () => {}) // 丢弃 stdout 防管道堵塞
    child.on('error', (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(errorWithCode(`audiocap 进程错误：${err.message}`, 'AUDIOCAP_ERROR'))
      }
      emitter.emit('error', err)
    })
    child.on('exit', (code, signal) => {
      exited = true
      exitInfo = { code, signal }
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(errorWithCode(`audiocap 提前退出（code=${code}）：${stderrTail.slice(-400)}`, 'AUDIOCAP_EXIT_EARLY'))
      }
      emitter.emit('exit', exitInfo)
    })
  })
}

module.exports = {
  startAudioCap
}
