'use strict'

// 录制器：管理 ffmpeg + audiocap 成对生命周期、auto 捕获回退与回切、崩溃/停滞自动重启、孤儿 PID 登记。

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { startAudioCap } = require('./audio.cjs')
const { resolveFfmpegPath, probeCapabilities, selectEncoder, ENCODER_BY_ID } = require('./encoders.cjs')
const { syncKillPidTree, syncKillPidTrees, runProcess } = require('./util.cjs')

const SEGMENT_STARTUP_TIMEOUT_MS = 8000

function createRecorder(options = {}) {
  const pluginDir = options.pluginDir
  const cacheDir = options.cacheDir
  const cacheTmpDir = options.cacheTmpDir
  const ringDir = options.ringDir
  const ring = options.ring
  const storage = options.storage
  const getSettings = options.getSettings
  const log = typeof options.log === 'function' ? options.log : () => {}
  const emitState = typeof options.emitState === 'function' ? options.emitState : () => {}
  const spawnImpl = typeof options.spawn === 'function' ? options.spawn : spawn

  const env = Object.assign({}, process.env, {
    TEMP: cacheTmpDir,
    TMP: cacheTmpDir,
    TMPDIR: cacheTmpDir
  })

  let disposed = false
  let desiredRunning = false
  let starting = false
  let stopping = false
  let cacheClearPending = false
  let epoch = 0

  let active = null
  let status = 'stopped'
  let statusDetail = ''
  let ffmpegInfo = { path: '', source: 'bundled', versionShort: '' }
  let caps = null
  let encoderDef = null
  let testedEncoders = []
  let audioStatus = { enabled: true, status: 'idle', detail: '' }

  let genCounter = 0
  const blacklistedEncoders = new Set()
  const gfxFailureTimes = []
  let autoForceDdagrab = false
  let ddagrabFallbackReason = ''
  let fallbackCooldownUntilMs = 0
  let restartTimer = null
  let lastHandledFailureGenId = 0
  let backoffMs = 1000
  let lastTasklistCheckAt = 0
  let lastFallbackSwitchAtMs = 0
  let stats = { totalRestarts: 0, totalGenerations: 0, startedAtMs: 0, lastError: '', lastFallbackReason: '' }
  let watchdogTimer = null
  let childRegistry = new Map()
  let debugStallOverrideAtMs = null
  // 所有代际启停/切换/重启统一进入串行队列，杜绝并发切换互相覆盖 active 或漏杀孙进程
  let transitionChain = Promise.resolve()
  function runTransition(fn) {
    const p = transitionChain.then(async () => {
      if (disposed || cacheClearPending) return
      return fn()
    })
    transitionChain = p.catch((err) => {
      log('error', `录制状态迁移异常：${(err && err.message) || err}`)
    })
    return transitionChain
  }

  function persistChildren() {
    try { storage.saveChildren([...childRegistry.values()]) } catch (_) {}
  }

  function registerChild(pid, kind) {
    if (!pid) return
    childRegistry.set(Number(pid), { pid: Number(pid), kind, startedAt: Date.now() })
    persistChildren()
  }

  function unregisterChild(pid) {
    if (pid && childRegistry.delete(Number(pid))) persistChildren()
  }

  function emit() {
    emitState()
  }

  function resolveAudioPath() {
    return path.join(pluginDir, 'bin', 'audiocap.exe')
  }

  function chooseInitialSource(settings) {
    if (settings.captureMode === 'ddagrab') return 'ddagrab'
    if (settings.captureMode === 'gfxcapture') return 'gfxcapture'
    return autoForceDdagrab ? 'ddagrab' : 'gfxcapture'
  }

  function buildVideoSourceExpr(sourceMode, settings) {
    if (sourceMode === 'gfxcapture') {
      let windowPart
      if (settings.windowTitleRegex) {
        const safeRe = String(settings.windowTitleRegex).replace(/'/g, '')
        windowPart = `window_title='${safeRe}'`
      } else {
        const rawExe = String(settings.gameWindowExe || 'League of Legends.exe').replace(/'/g, '').trim()
        // 把 '.' 写成字符类 '[.]'，避免滤镜字符串转义问题
        const pat = rawExe.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '.' ? '[.]' : (ch === '\\' ? '' : '\\' + ch)))
        windowPart = `window_exe='(?i)${pat}'`
      }
      const dup = caps && caps.gfxcaptureDupFrames ? ':dup_frames=1' : ''
      return `gfxcapture=${windowPart}:max_framerate=60${dup}`
    }
    return `ddagrab=output_idx=${settings.monitorIndex}:framerate=60:dup_frames=1:draw_mouse=1`
  }

  function countGenSegmentFiles(genId) {
    try {
      const prefix = `g${genId}_`
      return fs.readdirSync(ringDir).filter((n) => n.startsWith(prefix) && n.endsWith('.ts')).length
    } catch (_) { return 0 }
  }

  async function ensurePipeline(forceReprobe = false) {
    const settings = getSettings()
    ffmpegInfo = resolveFfmpegPath({ pluginDir, settingsFfmpegPath: settings.ffmpegPath })
    ffmpegInfo.ffmpegPath = ffmpegInfo.path

    if (!caps || forceReprobe) {
      log('info', `探测 FFmpeg 能力：${ffmpegInfo.path}`)
      caps = await probeCapabilities(ffmpegInfo.path, { env, cwd: cacheTmpDir })
      ffmpegInfo.versionShort = caps.versionShort || ''
      ffmpegInfo.capabilities = caps
      log('info', `FFmpeg 版本 ${caps.versionShort}，gfxcapture=${caps.filters.gfxcapture}，dup_frames=${caps.gfxcaptureDupFrames}，libx264=${caps.encoders.libx264}`)
    }
    ffmpegInfo.capabilities = caps

    const cache = !forceReprobe && blacklistedEncoders.size === 0 ? storage.loadEncoderCache() : null
    const canUseCache = cache && cache.ffmpegPath === ffmpegInfo.path && cache.width === settings.width && cache.height === settings.height
    const sel = await selectEncoder({
      ffmpegPath: ffmpegInfo.path,
      capabilities: caps,
      width: settings.width,
      height: settings.height,
      env,
      cwd: cacheTmpDir,
      excludeIds: blacklistedEncoders,
      useCache: canUseCache ? cache : null
    })
    encoderDef = sel.selected
    testedEncoders = sel.tested || []
    if (!canUseCache && blacklistedEncoders.size === 0 && !forceReprobe) {
      storage.saveEncoderCache({
        ffmpegPath: ffmpegInfo.path,
        width: settings.width,
        height: settings.height,
        encoderId: encoderDef.id,
        tested: testedEncoders,
        savedAt: Date.now()
      })
    } else if (forceReprobe && blacklistedEncoders.size === 0) {
      storage.saveEncoderCache({
        ffmpegPath: ffmpegInfo.path,
        width: settings.width,
        height: settings.height,
        encoderId: encoderDef.id,
        tested: testedEncoders,
        savedAt: Date.now()
      })
    }
    log('info', `选定编码器：${encoderDef.label}`)
  }

  function buildFfmpegArgs({ sourceMode, segTemplate, csvPath, audioHandle, settings }) {
    const srcExpr = buildVideoSourceExpr(sourceMode, settings)
    const scaleChain = `hwdownload,format=bgra,scale=${settings.width}:${settings.height}:force_original_aspect_ratio=decrease:flags=bilinear,pad=${settings.width}:${settings.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=60,format=yuv420p`
    const lavfiChain = `${srcExpr},${scaleChain}`

    const t0Sec = (Date.now() / 1000).toFixed(6)
    const videoFilter = `setpts=(PTS*TB-${t0Sec})/TB`

    const args = [
      '-hide_banner', '-loglevel', 'warning', '-nostats', '-copyts',
      '-use_wallclock_as_timestamps', '1', '-f', 'lavfi', '-i', lavfiChain
    ]

    let hasAudio = false
    if (audioHandle && settings.audioEnabled && caps && caps.protocols && caps.protocols.tcp && caps.encoders.aac) {
      hasAudio = true
      args.push(
        '-use_wallclock_as_timestamps', '1',
        '-f', 's16le', '-ar', '48000', '-ac', '2',
        '-i', `tcp://127.0.0.1:${audioHandle.port}?tcp_nodelay=1`
      )
    }

    args.push('-map', '0:v:0')
    args.push('-vf', videoFilter)
    if (hasAudio) {
      args.push('-map', '1:a:0')
      args.push('-af', `asetpts=(PTS*TB-${t0Sec})/TB,aresample=48000:async=1`)
    } else {
      args.push('-an')
    }

    args.push('-progress', 'pipe:1')
    args.push(...encoderDef.args)

    if (hasAudio) {
      args.push('-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2')
    }

    args.push(
      '-f', 'segment',
      '-segment_time', '2',
      '-segment_time_delta', '0.05',
      '-segment_format', 'mpegts',
      '-segment_start_number', '1',
      '-segment_wrap', '0',
      '-strftime', '0',
      '-reset_timestamps', '1',
      '-segment_list', csvPath,
      '-segment_list_type', 'csv',
      '-segment_list_size', '0',
      '-segment_list_flags', 'live',
      segTemplate
    )
    return { args, hasAudio }
  }

  async function startGeneration(sourceMode, settings) {
    if (disposed || cacheClearPending) return null
    if (!caps || !encoderDef) await ensurePipeline(false)
    if (disposed || cacheClearPending) return null

    settings = getSettings()
    // 如果当前设置的编码器被拉黑（例如上次运行中失败），重选一次可用编码器
    if (encoderDef && blacklistedEncoders.has(encoderDef.id)) {
      const sel = await selectEncoder({
        ffmpegPath: ffmpegInfo.path,
        capabilities: caps,
        width: settings.width,
        height: settings.height,
        env,
        cwd: cacheTmpDir,
        excludeIds: blacklistedEncoders,
        useCache: null
      })
      encoderDef = sel.selected
      testedEncoders = sel.tested
    }

    if (sourceMode === 'gfxcapture' && (!caps.filters.gfxcapture || caps.filters.gfxcapture === false)) {
      if (settings.captureMode === 'auto') {
        sourceMode = 'ddagrab'
        ddagrabFallbackReason = '当前 FFmpeg 不支持 gfxcapture，已回退 ddagrab'
      }
    }

    // 若已有 active，先停掉
    if (active) await stopActive({ reason: 'switch-generation' })

    debugStallOverrideAtMs = null
    genCounter += 1
    const genId = genCounter
    ring.ensureDir()
    const segTemplate = path.join(ringDir, `g${genId}_%06d.ts`)
    const csvPath = path.join(cacheTmpDir, `ring-g${genId}.csv`)

    // 1. 先启动音频采集（失败则降级无声录制，不影响画面录制）
    let audioHandle = null
    audioStatus = { enabled: !!settings.audioEnabled, status: settings.audioEnabled ? 'starting' : 'disabled', detail: '' }
    if (settings.audioEnabled) {
      try {
        audioHandle = await startAudioCap({
          audiocapPath: resolveAudioPath(),
          cwd: cacheTmpDir,
          env,
          log: (lvl, msg) => log(lvl, msg),
          timeoutMs: 7000
        })
        audioStatus = { enabled: true, status: 'running', detail: 'WASAPI 系统声音环回（48kHz 立体声）', port: audioHandle.port }
        registerChild(audioHandle.pid, 'audiocap')
      } catch (err) {
        const msg = (err && err.message) || String(err)
        audioStatus = { enabled: true, status: 'degraded-silent', detail: `音频采集不可用，本次为无声录制：${msg}` }
        log('warn', audioStatus.detail)
        audioHandle = null
      }
    }
    if (disposed || cacheClearPending) {
      if (audioHandle) audioHandle.killSync()
      return null
    }

    const { args, hasAudio } = buildFfmpegArgs({ sourceMode, segTemplate, csvPath, audioHandle, settings })
    const startedAtMs = Date.now()
    let child
    try {
      child = spawnImpl(ffmpegInfo.path, args, {
        cwd: cacheDir,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (err) {
      if (audioHandle) { audioHandle.killSync(); unregisterChild(audioHandle.pid) }
      throw err
    }

    registerChild(child.pid, 'ffmpeg')
    if (audioHandle) {
      audioHandle.writeGuard(child.pid, startedAtMs)
      audioHandle.child.on('exit', (code, signal) => {
        unregisterChild(audioHandle.pid)
        // 非主动停采导致录音器退出：仅当本代 ffmpeg 仍在运行且非重启中时，才串行触发整代重启以恢复音轨
        const stillRunningFfmpeg = active && active.genId === genId && active.child && active.child.exitCode === null
        if (stillRunningFfmpeg && !active.stopping && !stopping && !disposed && !cacheClearPending && desiredRunning) {
          log('warn', `audiocap 意外退出（code=${code}），重启录制代际以恢复音画同步`)
          handleGenerationFailure(genId, 'audio-exited', `音频采集器退出（code=${code}）`)
        }
      })
    }

    const genState = {
      genId,
      sourceMode,
      fallbackReason: sourceMode === 'ddagrab' ? ddagrabFallbackReason : '',
      pid: child.pid,
      audioPid: audioHandle ? audioHandle.pid : null,
      child,
      audioHandle,
      startedAtMs,
      stopping: false,
      lastProgressAtMs: startedAtMs,
      maxOutTimeUs: -1,
      outTimeAdvancedAtMs: startedAtMs,
      stderrTail: '',
      encoderId: encoderDef.id,
      width: settings.width,
      height: settings.height,
      hasAudio
    }
    active = genState
    stats.totalGenerations += 1
    stats.startedAtMs = stats.startedAtMs || startedAtMs
    status = 'running'
    statusDetail = `录制中（${sourceMode === 'gfxcapture' ? '游戏窗口 gfxcapture' : `显示器 ${settings.monitorIndex} ddagrab`}）`

    // stdout 必须消费：解析 out_time_us 供 watchdog 判断时间推进
    let outBuf = ''
    child.stdout.on('data', (chunk) => {
      outBuf = (outBuf + chunk.toString('utf8')).slice(-8000)
      let m
      const re = /out_time_us=(-?\d+)/g
      while ((m = re.exec(outBuf)) !== null) {
        const us = Number(m[1])
        if (Number.isFinite(us) && us > genState.maxOutTimeUs) {
          genState.maxOutTimeUs = us
          genState.outTimeAdvancedAtMs = Date.now()
        }
        genState.lastProgressAtMs = Date.now()
      }
      if (outBuf.length > 4000) outBuf = outBuf.slice(-2000)
    })
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      genState.stderrTail = (genState.stderrTail + text).slice(-8000)
    })

    child.on('error', (err) => {
      log('error', `ffmpeg 子进程错误：${err.message}`)
      unregisterChild(genState.pid)
    })
    child.on('exit', (code, signal) => {
      unregisterChild(genState.pid)
      if (active && active.genId === genId) {
        // 触发失败处理（若为正常 stop 则内部忽略）
        if (genState.stopping || stopping || disposed || cacheClearPending || !desiredRunning) return
        handleGenerationFailure(genId, 'ffmpeg-exit', `ffmpeg 退出（code=${code}, signal=${signal || 'none'}）`)
      }
    })

    emit()
    log('info', `第 ${genId} 代录制已启动：source=${sourceMode}, encoder=${encoderDef.id}, audio=${hasAudio}, pid=${child.pid}`)

    // 启动健康检查：8s 内没有任何分段文件生成 → 视为捕获启动失败
    setTimeout(() => {
      if (disposed || cacheClearPending || !active || active.genId !== genId || active.stopping) return
      if (countGenSegmentFiles(genId) === 0) {
        log('warn', `第 ${genId} 代 8 秒内未产出任何分段，按启动失败处理`)
        handleGenerationFailure(genId, 'no-segments-at-startup', '8 秒内未产出分段')
      }
    }, SEGMENT_STARTUP_TIMEOUT_MS)

    return genState
  }

  function handleGenerationFailure(genId, kind, message) {
    if (disposed || cacheClearPending || !desiredRunning) return
    if (genId && genId <= lastHandledFailureGenId) return
    // 若已经有挂起的重启定时器，说明本代失败已经处理中，忽略并发重复触发
    if (restartTimer && (!active || (genId && active.genId !== genId))) return
    if (genId) lastHandledFailureGenId = genId
    if (active && active.genId !== genId) return // 已经处理过并进入下一代
    debugStallOverrideAtMs = null
    const failedGen = active
    if (failedGen) {
      failedGen.stopping = true
      active = null
      cleanupGenProcesses(failedGen)
    }

    stats.totalRestarts += 1
    stats.lastError = message
    status = 'restarting'
    statusDetail = `重启中：${message}`
    log('warn', `录制代际失败（${kind}）：${message}`)
    emit()

    const settings = getSettings()
    let nextSource = failedGen ? failedGen.sourceMode : chooseInitialSource(settings)

    // 1. gfxcapture 启动失败 / 窗口未找到 → auto 模式立即回退 ddagrab
    if (nextSource === 'gfxcapture') {
      gfxFailureTimes.push(Date.now())
      while (gfxFailureTimes.length && Date.now() - gfxFailureTimes[0] > 60000) gfxFailureTimes.shift()
      if (settings.captureMode === 'auto') {
        nextSource = 'ddagrab'
        ddagrabFallbackReason = kind === 'stall'
          ? `窗口抓帧停滞，已回退显示器 ${settings.monitorIndex}：${message}`
          : `gfxcapture 捕获失败已回退显示器 ${settings.monitorIndex}：${message}`
        stats.lastFallbackReason = ddagrabFallbackReason
        fallbackCooldownUntilMs = Date.now() + 25000
        log('info', ddagrabFallbackReason)
        // gfxcapture 一分钟内连续失败 4 次：一段时间内不再尝试切回窗口，直接用 ddagrab
        if (gfxFailureTimes.length >= 4) {
          autoForceDdagrab = true
          fallbackCooldownUntilMs = Date.now() + 120000
        }
      }
    } else {
      // 正在用 ddagrab 时，只有启动早期（<5s 无分段）或明确编码器错误才拉黑编码器；停滞卡顿不轻易拉黑硬编
      const earlyStartFail = failedGen && (Date.now() - failedGen.startedAtMs < 5000) && countGenSegmentFiles(genId) === 0
      const encoderErrHint = /nvenc|nvEncodeAPI|amf|qsv|OpenEncodeSession|Could not open encoder|Error initializing output stream|Error opening output/i.test((failedGen && failedGen.stderrTail) || '')
      if (failedGen && encoderDef && !blacklistedEncoders.has(encoderDef.id) && (earlyStartFail && encoderErrHint || failedGen.encoderCrashesBeforeFirstSegment)) {
        // 留给通用黑名单条件处理
      }
      if (failedGen && encoderDef && earlyStartFail && (encoderErrHint || failedGen.noSegmentFastFail)) {
        blacklistedEncoders.add(encoderDef.id)
        // 编码器重选在串行重启任务里统一执行
      }
    }

    // 2. 退避延迟：auto 回退切换场景立即切换（200ms），其它按指数退避
    const delay = nextSource !== (failedGen && failedGen.sourceMode) ? 200 : Math.min(backoffMs, 3000)
    backoffMs = Math.min(30000, (backoffMs || 1000) * 2)
    clearTimeout(restartTimer)
    const myEpoch = epoch
    const targetSource = nextSource
    restartTimer = setTimeout(() => {
      restartTimer = null
      runTransition(async () => {
        if (disposed || cacheClearPending || !desiredRunning || myEpoch !== epoch) return
        if (starting) return
        starting = true
        try {
          if (blacklistedEncoders.has(encoderDef && encoderDef.id)) {
            const sel = await selectEncoder({
              ffmpegPath: ffmpegInfo.path,
              capabilities: caps,
              width: getSettings().width,
              height: getSettings().height,
              env,
              cwd: cacheTmpDir,
              excludeIds: blacklistedEncoders,
              useCache: null
            })
            if (sel.selected) {
              log('warn', `编码器 ${encoderDef.id} 启动失败已拉黑，切换为 ${sel.selected.id}`)
              encoderDef = sel.selected
              testedEncoders = sel.tested
            }
          }
          await startGeneration(targetSource, getSettings())
          backoffMs = 1000
        } catch (err) {
          const msg = (err && err.message) || String(err)
          log('error', `重启录制异常：${msg}`)
          status = 'error'
          statusDetail = msg
          scheduleRetryDelay()
        } finally {
          starting = false
          emit()
        }
      })
    }, delay)
  }

  function scheduleRetryDelay() {
    if (disposed || cacheClearPending || !desiredRunning) return
    clearTimeout(restartTimer)
    const myEpoch = epoch
    restartTimer = setTimeout(() => {
      if (disposed || cacheClearPending || !desiredRunning || myEpoch !== epoch) return
      start().catch(() => {})
    }, backoffMs)
    backoffMs = Math.min(30000, backoffMs * 2)
  }

  function cleanupGenProcesses(genState) {
    if (!genState) return
    if (genState.child) {
      try { genState.child.kill('SIGKILL') } catch (_) {}
      if (genState.pid) syncKillPidTree(genState.pid)
      unregisterChild(genState.pid)
    }
    if (genState.audioHandle) {
      genState.audioHandle.killSync()
      if (genState.audioPid) unregisterChild(genState.audioPid)
    } else if (genState.audioPid) {
      syncKillPidTree(genState.audioPid)
      unregisterChild(genState.audioPid)
    }
  }

  async function stopActive({ reason = 'stop', graceful = true } = {}) {
    const g = active
    if (!g) return
    active = null
    g.stopping = true
    if (graceful && !g.child.killed) {
      // 先通知录音器退出并关闭音频连接，再向 ffmpeg 发 q 优雅收尾最后一段
      try { g.audioHandle && g.audioHandle.child.stdin.write('QUIT\n') } catch (_) {}
      try { g.child.stdin.write('q') } catch (_) {}
      await new Promise((resolve) => {
        let done = false
        const finish = () => { if (!done) { done = true; resolve() } }
        g.child.once('exit', finish)
        setTimeout(finish, 600).unref?.()
      })
    }
    cleanupGenProcesses(g)
    unregisterChild(g.pid)
    unregisterChild(g.audioPid)
    if (active === null && (status === 'running' || status === 'restarting')) {
      status = desiredRunning ? status : 'stopped'
    }
    emit()
  }

  function checkProcessRunning(exeName) {
    const safeExe = String(exeName || 'League of Legends.exe').split(/[\\/]/).pop().replace(/"/g, '')
    const tasklist = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tasklist.exe')
    return runProcess(tasklist, ['/FI', `IMAGENAME eq ${safeExe}`, '/NH', '/FO', 'CSV'], {
      env,
      cwd: cacheTmpDir,
      timeoutMs: 3000,
      maxStdoutBytes: 8192
    }).then((r) => {
      const out = String(r.stdout || '')
      return out.toLowerCase().includes(safeExe.toLowerCase()) && !out.toLowerCase().includes('no tasks')
    }).catch(() => false)
  }

  function onWatchdogTick() {
    if (disposed || cacheClearPending || !desiredRunning || stopping || restartTimer || starting) return

    // 自动模式下处于 ddagrab 回退：定期检查游戏进程是否出现，串行尝试切回 gfxcapture（失败由统一回退逻辑自动回 ddagrab）
    const settings = getSettings()
    if (settings.enabled && settings.captureMode === 'auto' && active && active.sourceMode === 'ddagrab' && !active.stopping) {
      const now = Date.now()
      if (now >= fallbackCooldownUntilMs && now - lastTasklistCheckAt > 30000 && now - lastFallbackSwitchAtMs > 30000) {
        lastTasklistCheckAt = now
        const expectedExe = settings.gameWindowExe || 'League of Legends.exe'
        checkProcessRunning(expectedExe).then((running) => {
          if (!running || disposed || cacheClearPending || !desiredRunning || restartTimer) return
          runTransition(async () => {
            if (disposed || cacheClearPending || !desiredRunning || !active || active.sourceMode !== 'ddagrab' || starting) return
            lastFallbackSwitchAtMs = Date.now()
            fallbackCooldownUntilMs = Date.now() + 60000
            log('info', `检测到目标进程 ${expectedExe} 正在运行，尝试从 ddagrab 切回 gfxcapture 窗口捕获`)
            starting = true
            try {
              await startGeneration('gfxcapture', getSettings())
            } finally {
              starting = false
              emit()
            }
          })
        }).catch(() => {})
      }
    }

    // 停滞检测：宽限 12s 后，连续 stallTimeoutSec 无闭合段/无文件增长/无 out_time 推进 → 重启
    if (!active || active.stopping || starting || restartTimer) return
    const now = Date.now()
    if (now - active.startedAtMs < 12000) return
    const stallMs = (Number(settings.stallTimeoutSec) || 10) * 1000
    const lastSignOfLife = debugStallOverrideAtMs != null
      ? debugStallOverrideAtMs
      : Math.max(
          active.outTimeAdvancedAtMs || active.startedAtMs,
          ring.getLastClosedAtMs() || 0,
          ring.getLastGrowthAtMs() || 0
        )
    if (now - lastSignOfLife > stallMs) {
      log('warn', `watchdog：已超过 ${(now - lastSignOfLife) / 1000}s 无新分段或时间推进，自动重启录制`)
      handleGenerationFailure(active.genId, 'stall', `长时间（${(now - lastSignOfLife) / 1000 | 0}s）无新分段或时间停滞`)
    }
  }

  function start(force = false) {
    if (disposed || cacheClearPending) return Promise.resolve()
    desiredRunning = true
    return runTransition(async () => {
      if (active && !active.stopping && !force) return
      clearTimeout(restartTimer)
      restartTimer = null
      starting = true
      status = 'starting'
      statusDetail = '准备编码器与采集源...'
      emit()
      try {
        if (!encoderDef || force || !caps) await ensurePipeline(!!force)
        if (disposed || cacheClearPending || !desiredRunning) return
        let src = chooseInitialSource(getSettings())
        if (getSettings().captureMode === 'auto' && autoForceDdagrab && Date.now() < fallbackCooldownUntilMs) src = 'ddagrab'
        await startGeneration(src, getSettings())
      } catch (err) {
        const msg = (err && err.message) || String(err)
        status = 'error'
        statusDetail = msg
        stats.lastError = msg
        log('error', `录制启动失败：${msg}`)
        scheduleRetryDelay()
      } finally {
        starting = false
        emit()
      }
    })
  }

  function stop() {
    desiredRunning = false
    clearTimeout(restartTimer)
    restartTimer = null
    return runTransition(async () => {
      stopping = true
      try { await stopActive({ reason: 'user-stop', graceful: true }) } catch (_) {}
      stopping = false
      status = 'stopped'
      statusDetail = '已停止采集'
      emit()
    })
  }

  function restart({ reprobe = false } = {}) {
    desiredRunning = true
    blacklistedEncoders.clear()
    autoForceDdagrab = false
    fallbackCooldownUntilMs = 0
    ddagrabFallbackReason = ''
    backoffMs = 1000
    clearTimeout(restartTimer)
    restartTimer = null
    return runTransition(async () => {
      stopping = true
      try { await stopActive({ reason: 'restart', graceful: true }) } catch (_) {}
      stopping = false
      starting = true
      try {
        if (reprobe || !caps) await ensurePipeline(!!reprobe)
        const src = chooseInitialSource(getSettings())
        await startGeneration(src, getSettings())
      } catch (err) {
        log('error', `重启失败：${(err && err.message) || err}`)
        scheduleRetryDelay()
      } finally {
        starting = false
        emit()
      }
    })
  }

  function startTimers() {
    if (watchdogTimer) return
    watchdogTimer = setInterval(onWatchdogTick, 1000)
  }

  function stopForCacheClearSync() {
    cacheClearPending = true
    epoch += 1
    clearTimeout(restartTimer)
    restartTimer = null
    // 极速路径（需在宿主 800ms 清缓存超时内回包，且确保 ffmpeg 不持有分段文件句柄）：
    // 先收集全部 PID 去重，再用一次 taskkill 调用批量结束全部进程树，避免串行多次启动 taskkill。
    const g = active
    active = null
    const pids = new Set(childRegistry.keys())
    if (g) {
      if (g.pid) pids.add(g.pid)
      if (g.audioPid) pids.add(g.audioPid)
      try { if (g.child) g.child.kill('SIGKILL') } catch (_) {}
    }
    syncKillPidTrees([...pids])
    childRegistry.clear()
    storage.saveChildren([])
    status = 'stopped'
    statusDetail = '缓存清理中'
    emit()
  }

  function resumeAfterCacheClear() {
    cacheClearPending = false
    epoch += 1
    ring.clearInMemory()
    ring.ensureDir()
    fs.mkdirSync(cacheTmpDir, { recursive: true })
    status = 'stopped'
    emit()
    if (getSettings().enabled) {
      start(false).catch((err) => log('error', `清缓存后恢复录制失败：${err.message}`))
    }
  }

  function disposeSync() {
    disposed = true
    desiredRunning = false
    clearTimeout(restartTimer)
    clearInterval(watchdogTimer)
    watchdogTimer = null
    const g = active
    active = null
    if (g) cleanupGenProcesses(g)
    for (const pid of [...childRegistry.keys()]) syncKillPidTree(pid)
    childRegistry.clear()
    try { storage.saveChildren([]) } catch (_) {}
  }

  function getState() {
    const now = Date.now()
    const ringSegs = ring ? ring.scan(now) : []
    const closedSegs = ringSegs.filter((s) => s.closed)
    const ringBytes = ringSegs.reduce((acc, s) => acc + (s.size || 0), 0)
    return {
      status: active && !active.stopping ? 'running' : status,
      detail: statusDetail,
      enabled: !!getSettings().enabled,
      desiredRunning,
      sourceMode: active ? active.sourceMode : chooseInitialSource(getSettings()),
      fallbackReason: active && active.fallbackReason ? active.fallbackReason : ddagrabFallbackReason,
      encoder: encoderDef ? { id: encoderDef.id, label: encoderDef.label, shortLabel: encoderDef.shortLabel, codec: encoderDef.codec } : null,
      testedEncoders,
      pid: active ? active.pid : null,
      audioPid: active && active.audioPid ? active.audioPid : null,
      generationId: active ? active.genId : 0,
      uptimeSec: active ? Math.round((now - active.startedAtMs) / 1000) : 0,
      width: active ? active.width : getSettings().width,
      height: active ? active.height : getSettings().height,
      fps: 60,
      hasAudio: !!(active && active.hasAudio),
      audio: audioStatus,
      totalRestarts: stats.totalRestarts,
      totalGenerations: stats.totalGenerations,
      lastError: stats.lastError,
      ffmpeg: {
        path: ffmpegInfo.path || '',
        source: ffmpegInfo.source || '',
        version: ffmpegInfo.versionShort || (caps && caps.versionShort) || '',
        capabilities: caps ? {
          gfxcapture: caps.filters.gfxcapture,
          ddagrab: caps.filters.ddagrab,
          dupFrames: caps.gfxcaptureDupFrames,
          libx264: caps.encoders.libx264,
          tcp: caps.protocols.tcp
        } : null
      },
      ring: {
        totalSegments: ringSegs.length,
        closedSegments: closedSegs.length,
        bytes: ringBytes,
        lastClosedAgeSec: ring.getLastClosedAtMs() ? Math.round((now - ring.getLastClosedAtMs()) / 1000) : null
      }
    }
  }

  return {
    start,
    stop,
    restart,
    startTimers,
    stopForCacheClearSync,
    resumeAfterCacheClear,
    disposeSync,
    getState,
    // 测试辅助钩子：便于 E2E 模拟无新分段卡死场景
    _debugSimulateStall() {
      debugStallOverrideAtMs = Date.now() - 60000
      if (active) active.outTimeAdvancedAtMs = debugStallOverrideAtMs
    },
    _debugGetGeneration() {
      return active ? active.genId : 0
    }
  }
}

module.exports = {
  createRecorder
}
