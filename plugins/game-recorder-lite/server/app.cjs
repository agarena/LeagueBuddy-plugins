'use strict'

// 插件后端核心编排：2999 轮询、规则窗口调度、分段选取与拼接、胜利赛后确认、
// 缓存清理保护、本地 HTTP 服务（token 鉴权 + CORS + Range 视频流）。

const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')

const { createStorage } = require('./storage.cjs')
const { createRingManager } = require('./ring.cjs')
const { createRecorder } = require('./recorder.cjs')
const { createClipper } = require('./clipper.cjs')
const { createCompiler } = require('./compile.cjs')
const { createRuleEngine } = require('./rules.cjs')
const { fetchLiveGameData, extractSnapshot, LIVE_PORT } = require('./live.cjs')
const { buildJobFromWindow, evaluateClipJob } = require('./windows.cjs')
const { ACTIVE_RULE_DEFS, RULE_IDS, RULE_MAP, normalizeSettings, getMaxWindowSpanSec } = require('./presets.cjs')
const { clamp, safeFileInside, errorWithCode, isPidAlive, syncKillPidTree } = require('./util.cjs')

const PARTIAL_GRACE_MS = 6000
const VICTORY_LOOKUP_WINDOW_MS = 60000

function createService(options = {}) {
  const pluginDir = path.resolve(options.pluginDir || path.resolve(__dirname, '..'))
  const dataDir = path.resolve(options.dataDir || process.env.LB_PLUGIN_DATA_DIR || path.join(pluginDir, 'data'))
  const cacheDir = path.resolve(options.cacheDir || process.env.LB_PLUGIN_CACHE_DIR || path.join(pluginDir, 'cache'))
  const cacheTmpDir = path.join(cacheDir, 'tmp')
  const ringDir = path.join(cacheDir, 'ring')
  const clipsDir = path.join(dataDir, 'clips')
  const log = typeof options.log === 'function' ? options.log : (lvl, m) => console.log(`[service][${lvl}] ${m}`)
  const emitUi = typeof options.emitUi === 'function' ? options.emitUi : () => {}
  const hostRequest = typeof options.hostRequest === 'function' ? options.hostRequest : null
  const requestJson = typeof options.requestJson === 'function' ? options.requestJson : undefined
  const spawnImpl = typeof options.spawn === 'function' ? options.spawn : spawn
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now()
  const autoStartRuntime = options.autoStartRuntime !== false

  for (const d of [dataDir, cacheDir, cacheTmpDir, ringDir, clipsDir]) {
    fs.mkdirSync(d, { recursive: true })
  }
  process.env.TEMP = cacheTmpDir
  process.env.TMP = cacheTmpDir
  process.env.TMPDIR = cacheTmpDir

  const token = crypto.randomBytes(24).toString('hex')
  const storage = createStorage({ dataDir })
  let settings = storage.loadSettings()
  const ring = createRingManager({ ringDir })
  const rules = createRuleEngine({ getSettings: () => settings })

  let disposed = false
  let cacheClearPending = false
  let timers = []
  let selfInfo = null
  let lastRawGameData = null

  const liveStatus = {
    connected: false,
    inGame: false,
    gameTime: 0,
    mapName: '',
    mode: '',
    selfName: '',
    lastPollAt: 0,
    lastSuccessAt: 0,
    consecutiveFailures: 0,
    lastError: ''
  }

  const activeJobsMap = new Map() // 只放 pending / slicing
  let recentDoneJobs = []
  // 共享分段引用计数（path -> 引用该分段的未完成任务数）：多个独立任务可并发/排队使用同一批 .ts，
  // 先完成的任务释放引用不会导致后一个任务还在用的分段被环形清理删除。
  const inUseCounts = new Map()
  function retainJobPaths(job) {
    if (job._refsHeld) return
    job._refsHeld = true
    for (const p of job.selectedPaths || []) {
      inUseCounts.set(p, (inUseCounts.get(p) || 0) + 1)
    }
  }
  function releaseJobPaths(job) {
    if (!job || !job._refsHeld) return
    job._refsHeld = false
    for (const p of job.selectedPaths || []) {
      const left = (inUseCounts.get(p) || 0) - 1
      if (left <= 0) inUseCounts.delete(p)
      else inUseCounts.set(p, left)
    }
  }
  const retentionPins = new Map() // gameId -> { gameId, startWallMs, endWallMs, expireAtMs }
  const victoryWatchers = new Map() // gameId -> { gameId, endedAtWallMs, startedAtWallMs, expireAtMs, nextCheckAtMs }
  const lastGameStarts = new Map() // gameId -> startedAtWallMs
  let pollingInFlight = false
  let stateDirty = false

  const recorder = createRecorder({
    pluginDir,
    cacheDir,
    cacheTmpDir,
    ringDir,
    ring,
    storage,
    getSettings: () => settings,
    log,
    emitState: () => { stateDirty = true },
    spawn: spawnImpl
  })

  const clipperOptions = {
    cacheTmpDir,
    getFfmpegPath: () => {
      const st = recorder.getState()
      return (st.ffmpeg && st.ffmpeg.path) || path.join(pluginDir, 'bin', 'ffmpeg.exe')
    },
    storage,
    env: { ...process.env, TEMP: cacheTmpDir, TMP: cacheTmpDir, TMPDIR: cacheTmpDir },
    log,
    onJobProgress: (job) => { activeJobsMap.set(job.id, job); stateDirty = true },
    onJobSettled: (job, outcome) => handleJobSettled(job, outcome)
  }
  const clipper = typeof options.clipperFactory === 'function'
    ? options.clipperFactory(clipperOptions)
    : createClipper(clipperOptions)

  const compiler = createCompiler({
    cacheTmpDir,
    getFfmpegPath: clipperOptions.getFfmpegPath,
    storage,
    env: clipperOptions.env,
    log,
    onCompiled: (combinedClip) => {
      emitUi('clip-saved', combinedClip)
      emitStateNow()
    }
  })

  function handleJobSettled(job, outcome) {
    releaseJobPaths(job)
    activeJobsMap.delete(job.id)
    if (outcome && outcome.ok) {
      job.status = 'done'
      job.resultClipId = outcome.clip && outcome.clip.id
      job.partial = !!(outcome.clip && outcome.clip.partial)
      recentDoneJobs.unshift(Object.assign({}, job, { finishedAt: nowFn() }))
      log('info', `成片已保存（${job.label}）：${(outcome.clip && outcome.clip.fileName) || job.id}${job.partial ? '（部分覆盖）' : ''}`)
      emitUi('clip-saved', outcome.clip)
      // 同一局同规则的所有命中片段聚合拼接；不同规则/不同对局互不干扰
      if (outcome.clip) compiler.enqueuePart(outcome.clip)
    } else if (outcome && outcome.cancelled) {
      job.status = 'cancelled'
      // 取消的任务不进最近记录，保持界面干净
    } else {
      job.status = 'failed'
      job.error = (outcome && outcome.error) || '未知切片错误'
      recentDoneJobs.unshift(Object.assign({}, job, { finishedAt: nowFn() }))
      log('warn', `切片失败：${job.error}`)
    }
    if (recentDoneJobs.length > 30) recentDoneJobs = recentDoneJobs.slice(0, 30)
    stateDirty = true
    emitStateNow()
  }

  function applyCommands(cmds, nowMs) {
    const newWindows = []
    for (const cmd of cmds || []) {
      if (!cmd || !cmd.type) continue
      if (cmd.type === 'game-started') {
        lastGameStarts.set(cmd.gameId, cmd.startedAtWallMs || nowMs)
        liveStatus.inGame = true
      } else if (cmd.type === 'window') {
        newWindows.push(cmd)
      } else if (cmd.type === 'game-ended') {
        if (cmd.needVictoryLookup) {
          const maxSpan = getMaxWindowSpanSec(settings) * 1000
          const endAt = Number(cmd.endedAtWallMs) || nowMs
          retentionPins.set(cmd.gameId, {
            gameId: cmd.gameId,
            startWallMs: Math.max(0, endAt - maxSpan - 10000),
            endWallMs: endAt + 30000,
            expireAtMs: nowMs + VICTORY_LOOKUP_WINDOW_MS
          })
          victoryWatchers.set(cmd.gameId, {
            gameId: cmd.gameId,
            endedAtWallMs: endAt,
            startedAtWallMs: lastGameStarts.get(cmd.gameId) || (endAt - (Number(cmd.gameTime) || 0) * 1000),
            expireAtMs: nowMs + VICTORY_LOOKUP_WINDOW_MS,
            nextCheckAtMs: nowMs + 3500,
            lastQueryAtMs: 0
          })
        }
      } else if (cmd.type === 'victory-resolved') {
        retentionPins.delete(cmd.gameId)
        victoryWatchers.delete(cmd.gameId)
      }
    }

    if (newWindows.length) {
      // 独立成片模式：绝不合并不同任务的窗口。每个命中事件都独立建档、独立等自己的 post-roll、独立出 MP4。
      // 仅对同一 (ruleId, eventId) 做幂等防重（进行中或近期已完成的不重复建单）。
      const knownEventKeys = new Set()
      for (const j of activeJobsMap.values()) {
        for (const rk of (j.ruleEntries || [])) knownEventKeys.add(`${rk.ruleId}:${rk.eventId}`)
      }
      for (const j of recentDoneJobs) {
        if (j.status === 'done' || j.status === 'slicing' || j.status === 'selected') {
          for (const rk of (j.ruleEntries || [])) knownEventKeys.add(`${rk.ruleId}:${rk.eventId}`)
        }
      }

      for (const cmd of newWindows) {
        const evKey = `${cmd.ruleId}:${cmd.eventId}`
        if (knownEventKeys.has(evKey)) continue
        const job = buildJobFromWindow(cmd, nowMs)
        knownEventKeys.add(evKey)
        activeJobsMap.set(job.id, job)
        log('info', `规则命中（${job.label}）：生成独立任务 id=${job.id}，窗口前 ${job.preSeconds}s / 后 ${job.postSeconds}s，事件锚点=${job.eventIds[0]}，通道=${job.meta && job.meta.via ? job.meta.via : 'event'}`)
      }
      stateDirty = true
    }
    return newWindows
  }

  function handleSnapshotRaw(raw, pollWallMs) {
    if (!raw || typeof raw !== 'object') return []
    lastRawGameData = raw
    const snap = extractSnapshot(raw, selfInfo || {})
    if (!snap) return []
    liveStatus.gameTime = snap.gameTime
    liveStatus.mapName = snap.mapName
    liveStatus.mode = snap.mode
    liveStatus.selfName = snap.selfName || liveStatus.selfName
    liveStatus.inGame = true
    const wasConnected = liveStatus.connected
    liveStatus.connected = true
    if (!wasConnected) {
      log('info', `已连接游戏事件接口（2999）：map=${snap.mapName || '?'} mode=${snap.mode || '?'} self=${snap.selfName || '(未识别)'} selfPuuid=${snap.selfPuuid ? snap.selfPuuid.slice(0, 8) + '…' : '(空)'} 初始事件数=${(snap.events || []).length}`)
    }
    const cmds = rules.update(snap, { pollWallMs })
    applyCommands(cmds, pollWallMs)
    return cmds
  }

  async function pollLiveOnce() {
    if (disposed || cacheClearPending || pollingInFlight) return
    pollingInFlight = true
    const reqStart = Date.now()
    liveStatus.lastPollAt = reqStart
    try {
      const raw = await fetchLiveGameData({
        host: '127.0.0.1',
        port: Number(process.env.GAME_RECORDER_LIVE_PORT) || LIVE_PORT,
        requestJson,
        timeout: 1200
      })
      const reqEnd = Date.now()
      if (raw) {
        liveStatus.connected = true
        liveStatus.consecutiveFailures = 0
        liveStatus.lastSuccessAt = reqEnd
        liveStatus.lastError = ''
        handleSnapshotRaw(raw, Math.round((reqStart + reqEnd) / 2))
      } else {
        liveStatus.consecutiveFailures += 1
        if (liveStatus.connected || liveStatus.inGame) {
          const offlineMs = reqEnd - (liveStatus.lastSuccessAt || reqStart)
          if (offlineMs >= 5000) {
            log('warn', '游戏事件接口（2999）连续超过 5 秒不可达（若仍在对局中，恢复连接后将自动继续监听，不会吞事件）')
            liveStatus.inGame = false
            liveStatus.connected = false
            const endedAt = liveStatus.lastSuccessAt || reqEnd
            const cmds = rules.markGameEnded('live-unavailable', endedAt)
            applyCommands(cmds, reqEnd)
            stateDirty = true
          }
        }
        if (liveStatus.consecutiveFailures % 10 === 1) {
          liveStatus.lastError = 'Live Client（2999）暂不可达（未进入对局或对局已结束）'
        }
      }
    } catch (err) {
      liveStatus.consecutiveFailures += 1
    } finally {
      pollingInFlight = false
    }
  }

  function findMatchInRows(rows, watcher) {
    const matches = Array.isArray(rows) ? rows : []
    for (const m of matches) {
      if (!m || !m.game || !m.self) continue
      const creation = Number(m.game.creation) || 0
      // creation 与开局/结束时间相差在合理范围内（前后各留 15 分钟容差，覆盖排队与结算时间口径差异）
      if (creation < watcher.startedAtWallMs - 15 * 60000 || creation > watcher.endedAtWallMs + 15 * 60000) continue
      if (m.self.remake || m.self.abort || String(m.game.endOfGameResult || '').startsWith('Abort_')) continue
      return m
    }
    return null
  }

  async function queryVictoryForWatcher(w, nowMs, rowsOverride) {
    if (w.querying || nowMs > w.expireAtMs) return
    w.querying = true
    try {
      let rows = rowsOverride
      if (!rows && hostRequest) {
        const res = await hostRequest('matches.getRecentMatches', { count: 3 }, 8000)
        rows = (res && Array.isArray(res.matches)) ? res.matches : []
      }
      const found = findMatchInRows(rows, w)
      if (found) {
        const cmds = rules.confirmVictory(found.self.win === true, { gameId: w.gameId })
        applyCommands(cmds, nowMs)
      }
    } catch (_) {
      // 本地库查询失败不致命，下个周期再试
    } finally {
      w.querying = false
    }
  }

  function handleHostEvent(name, payload) {
    if (disposed) return
    if (name === 'match.completed') {
      const matches = payload && Array.isArray(payload.matches) ? payload.matches : []
      const nowMs = nowFn()
      for (const w of victoryWatchers.values()) {
        // 立即用宿主推送的新入库对局匹配确认胜利
        const found = findMatchInRows(matches, w)
        if (found) {
          const cmds = rules.confirmVictory(found.self.win === true, { gameId: w.gameId })
          applyCommands(cmds, nowMs)
        } else {
          queryVictoryForWatcher(w, nowMs).catch(() => {})
        }
      }
      stateDirty = true
    } else if (name === 'match.phase') {
      // 对局阶段变化只记录展示，不替代 2999 精确事件时间
      liveStatus.phase = payload && payload.phase
    } else if (name === 'client.status') {
      liveStatus.clientConnected = !!(payload && payload.connected)
    } else if (name === 'cache.cleared' || name === 'cache.clear') {
      onCacheClear().catch(() => {})
    }
  }

  function tick(nowOverride) {
    if (disposed || cacheClearPending) return
    const nowMs = Number(nowOverride) || nowFn()
    const segments = ring.scan(nowMs)

    // 检查已到期的 pin / victoryWatcher
    for (const [gid, p] of retentionPins.entries()) {
      if (nowMs > p.expireAtMs) retentionPins.delete(gid)
    }
    for (const [gid, w] of victoryWatchers.entries()) {
      if (nowMs > w.expireAtMs) {
        victoryWatchers.delete(gid)
        retentionPins.delete(gid)
        stateDirty = true
        continue
      }
      if (nowMs >= w.nextCheckAtMs && hostRequest && !w.querying) {
        w.nextCheckAtMs = nowMs + 5000
        queryVictoryForWatcher(w, nowMs).catch(() => {})
      }
    }

    // 调度 pending 窗口任务
    for (const job of [...activeJobsMap.values()]) {
      if (job.status !== 'pending') continue
      const r = evaluateClipJob(job, segments, nowMs, { partialGraceMs: PARTIAL_GRACE_MS })
      if (r.ready && r.selection && r.selection.segments.length) {
        job.status = 'selected'
        job.partial = !!r.partial
        job.generationId = r.selection.genId
        job.selectedPaths = r.selection.segments.map((s) => s.filePath)
        job.expectedDurationSec = Math.round(((job.selectedPaths.length) * 2) * 10) / 10
        job.startWallMsSelected = r.selection.firstStartWallMs
        job.endWallMsSelected = r.selection.lastEndWallMs
        retainJobPaths(job)
        log('info', `窗口命中出片（${job.label}）：区间 [${job.startWallMs}, ${job.endWallMs}]，选 ${job.selectedPaths.length} 段${job.partial ? '（部分覆盖）' : ''}`)
        clipper.enqueue(job, job.selectedPaths)
        stateDirty = true
      } else if (r.expired) {
        job.status = 'failed'
        job.error = '回放缓冲未覆盖该时间窗（可能插件启动时间太短，pre-roll 尚未录满或分段已清理）'
        log('warn', `切片任务未出片（${job.label}）：${r.reason || 'expired'}，区间 [${job.startWallMs}, ${job.endWallMs}] 内无闭合分段，当前扫描到分段 ${segments.length} 个（genIds=${[...new Set(segments.map((s) => s.genId))].join(',')}）`)
        activeJobsMap.delete(job.id)
        recentDoneJobs.unshift(Object.assign({}, job, { finishedAt: nowMs }))
        if (recentDoneJobs.length > 30) recentDoneJobs = recentDoneJobs.slice(0, 30)
        stateDirty = true
      }
    }

    // 清理环形缓存（严格保护所有未完成任务的区间及引用计数 >0 的 inUse 文件）
    const effectiveRingMs = Math.max(Number(settings.ringSeconds) || 90, getMaxWindowSpanSec(settings) + 15) * 1000
    const protectedIntervals = []
    for (const job of activeJobsMap.values()) {
      if (job.status === 'pending' || job.status === 'selected' || job.status === 'slicing') {
        protectedIntervals.push({ startWallMs: job.startWallMs, endWallMs: job.endWallMs })
      }
    }
    for (const p of retentionPins.values()) protectedIntervals.push({ startWallMs: p.startWallMs, endWallMs: p.endWallMs })

    const activeFilePaths = new Set(segments.filter((s) => !s.closed).map((s) => s.filePath))
    ring.prune({ nowMs, effectiveRingMs, protectedIntervals, inUsePaths: inUseCounts, activeFilePaths })
  }

  function getState() {
    const now = nowFn()
    const activeJobs = [...activeJobsMap.values()]
      .map((j) => ({
        id: j.id,
        label: j.label,
        status: j.status,
        startWallMs: j.startWallMs,
        endWallMs: j.endWallMs,
        remainSec: Math.max(0, Math.round((j.endWallMs - now) / 100) / 10),
        segmentCount: (j.selectedPaths || []).length,
        partial: !!j.partial,
        ruleIds: j.ruleIds || []
      }))
      .sort((a, b) => a.startWallMs - b.startWallMs)
    let clipsTotalBytes = 0
    const clips = storage.listClips().map((c) => {
      clipsTotalBytes += Math.max(0, Number(c.size) || 0)
      return {
        id: c.id,
        fileName: c.fileName,
        label: c.label,
        ruleIds: c.ruleIds || [],
        createdAt: c.createdAt,
        durationSec: c.durationSec,
        size: c.size,
        segmentCount: c.segmentCount,
        partial: !!c.partial,
        manual: !!c.manual,
        metaFileName: c.metaFileName || '',
        gameId: c.gameId || '',
        ruleId: c.ruleId || '',
        isCompilation: !!c.isCompilation,
        partCount: c.partCount || 0
      }
    })

    return {
      settings,
      recorder: recorder.getState(),
      live: Object.assign({}, liveStatus),
      rulesEngine: rules.getState(),
      ruleDefs: ACTIVE_RULE_DEFS,
      activeJobs,
      recentJobs: recentDoneJobs.map((j) => ({
        id: j.id,
        label: j.label,
        status: j.status,
        error: j.error || '',
        finishedAt: j.finishedAt,
        partial: !!j.partial,
        clipId: j.resultClipId || null,
        ruleIds: j.ruleIds || [],
        segmentCount: (j.selectedPaths || []).length,
        selectedFiles: (j.selectedPaths || []).map((p) => path.basename(p)),
        generationId: j.generationId || null,
        windowStartWallMs: j.startWallMs,
        windowEndWallMs: j.endWallMs
      })),
      clips,
      clipsTotalBytes,
      clipsLimitBytes: storage.maxBytes,
      retentionPins: retentionPins.size
    }
  }

  function emitStateNow() {
    if (disposed) return
    stateDirty = false
    emitUi('state', getState())
  }

  function mergeSettingsPatch(current, patch) {
    const src = patch && typeof patch === 'object' ? patch : {}
    const merged = Object.assign({}, current, src)
    if (src.rules && typeof src.rules === 'object') {
      const rulesMerged = Object.assign({}, current.rules)
      for (const [rid, val] of Object.entries(src.rules)) {
        if (!RULE_MAP[rid]) continue
        rulesMerged[rid] = Object.assign({}, current.rules[rid], (val && typeof val === 'object') ? val : {})
      }
      merged.rules = rulesMerged
    }
    return normalizeSettings(merged, current)
  }

  function updateSettings(patch) {
    const prev = settings
    settings = mergeSettingsPatch(settings, patch || {})
    storage.saveSettings(settings)
    stateDirty = true

    const ffmpegOrResChanged = prev.ffmpegPath !== settings.ffmpegPath || prev.resolution !== settings.resolution || prev.width !== settings.width
    if (prev.enabled !== settings.enabled) {
      if (settings.enabled) recorder.start(false).catch(() => {})
      else recorder.stop().catch(() => {})
    } else if (ffmpegOrResChanged) {
      recorder.restart({ reprobe: ffmpegOrResChanged && prev.ffmpegPath !== settings.ffmpegPath }).catch(() => {})
    } else if (prev.captureMode !== settings.captureMode || prev.monitorIndex !== settings.monitorIndex) {
      recorder.restart({ reprobe: false }).catch(() => {})
    }

    const st = getState()
    emitStateNow()
    return st
  }

  function updateRule(params = {}) {
    const id = String(params.id || params.ruleId || '')
    if (!RULE_MAP[id]) throw errorWithCode(`未知规则：${id}`, 'RULE_NOT_FOUND')
    const patch = { rules: { [id]: params.patch || params } }
    // 去掉 rules/update 包装字段
    if (params.patch && typeof params.patch === 'object') patch.rules[id] = params.patch
    return updateSettings(patch)
  }

  function listClips() {
    return storage.listClips()
  }

  function deleteClip(id) {
    return storage.removeClip(String(id || ''))
  }

  // explorer.exe 在 %SystemRoot%\explorer.exe（不在 System32 下；部分系统 System32 下并无此文件），
  // 依次尝试 SystemRoot 根、System32、PATH，找到第一个存在的路径；全部不存在才报错。
  function resolveExplorerPath() {
    const root = process.env.SystemRoot || 'C:\\Windows'
    const candidates = [
      path.join(root, 'explorer.exe'),
      path.join(root, 'System32', 'explorer.exe'),
      'explorer.exe'
    ]
    for (const c of candidates) {
      if (c === 'explorer.exe' || fs.existsSync(c)) return c
    }
    return candidates[0]
  }

  // 在文件管理器中定位成片（explorer /select, <path>）。监听子进程 error，避免 ENOENT 变成
  // 未捕获异常并误报「已定位」；只有 spawn 真正成功才回 ok:true。
  function openClipFolder(id) {
    const explorer = resolveExplorerPath()
    let target = clipsDir
    if (id) {
      const clip = storage.getClip(String(id))
      if (clip && safeFileInside(clipsDir, clip.filePath)) target = clip.filePath
    }
    // /select, 与路径必须分成两个参数：Node 在 Windows 上会对含空格的第二个参数自动加引号。
    // 若拼成单个 `/select,"<path>"` 并自带引号，Node 会二次转义其中的引号，explorer 解析失败后
    // 回退打开默认的「文档」文件夹（点任何成片都是同一个路径）。
    const args = target === clipsDir ? [target] : ['/select,', target]
    return new Promise((resolve, reject) => {
      let child
      try {
        child = spawnImpl(explorer, args, { detached: true, stdio: 'ignore', windowsHide: false })
      } catch (err) {
        reject(errorWithCode(`打开文件夹失败：${err.message}`, 'OPEN_FOLDER_FAILED'))
        return
      }
      let settled = false
      const finish = (fn) => { if (settled) return; settled = true; fn() }
      if (typeof child.on === 'function') {
        child.on('error', (err) => {
          finish(() => reject(errorWithCode(`打开文件夹失败：${err.message}`, 'OPEN_FOLDER_FAILED')))
        })
        child.on('spawn', () => {
          finish(() => resolve({ ok: true }))
        })
      } else {
        // mock spawn（单测）没有 emit 'spawn'，同步视为成功
        finish(() => resolve({ ok: true }))
      }
      if (child.unref) child.unref()
    })
  }

  // 用系统默认关联程序打开指定成片（备用能力；卡片点文件名走 openClipFolder 在文件管理器中定位）：
  // 只接受已登记且位于 data/clips 内的 .mp4，文件路径通过环境变量 LB_CLIP_OPEN_TARGET 传给
  // PowerShell Invoke-Item -LiteralPath，避免任何命令行转义/注入问题。
  // 注意：Start-Process 没有 -LiteralPath 参数（只有 -FilePath），用错会报 NamedParameterNotFoundException。
  function openClipFile(id) {
    const clipId = String(id || '').trim()
    const clip = clipId ? storage.getClip(clipId) : null
    if (!clip) return Promise.reject(errorWithCode(`片段不存在：${clipId || '(空)'}`, 'CLIP_NOT_FOUND'))
    const safePath = safeFileInside(clipsDir, clip.filePath)
    if (!safePath || path.extname(safePath).toLowerCase() !== '.mp4' || !fs.existsSync(safePath)) {
      return Promise.reject(errorWithCode('成片文件不存在或不在允许的目录内', 'CLIP_FILE_INVALID'))
    }
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = 'Invoke-Item -LiteralPath $env:LB_CLIP_OPEN_TARGET -ErrorAction Stop'
    return new Promise((resolve, reject) => {
      let child
      try {
        child = spawnImpl(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe'],
          env: Object.assign({}, process.env, {
            LB_CLIP_OPEN_TARGET: safePath,
            TEMP: cacheTmpDir,
            TMP: cacheTmpDir
          })
        })
      } catch (err) {
        reject(errorWithCode(`启动系统播放器失败：${err.message}`, 'OPEN_CLIP_FAILED'))
        return
      }
      let stderr = ''
      let settled = false
      const finish = (fn) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch (_) {}
        finish(() => reject(errorWithCode('打开本地视频超时，请检查系统默认播放器设置', 'OPEN_CLIP_TIMEOUT')))
      }, 10000)
      if (typeof timer.unref === 'function') timer.unref()
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (d) => { stderr = (stderr + d.toString('utf8')).slice(-1000) })
      }
      child.on('error', (err) => {
        finish(() => reject(errorWithCode(`启动系统播放器失败：${err.message}`, 'OPEN_CLIP_FAILED')))
      })
      child.on('close', (code) => {
        finish(() => {
          if (code === 0) {
            resolve({ ok: true, id: clip.id, fileName: clip.fileName })
          } else {
            const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop() || `退出码 ${code}`
            reject(errorWithCode(`本地打开失败（请确认已设置 MP4 默认打开方式）：${detail}`, 'OPEN_CLIP_FAILED'))
          }
        })
      })
    })
  }

  function saveManualClip(params = {}) {
    const nowMs = nowFn()
    const pre = params.preSeconds != null ? clamp(params.preSeconds, 0, 90) : settings.manualPreSeconds
    const post = params.postSeconds != null ? clamp(params.postSeconds, 0, 60) : settings.manualPostSeconds
    const customLabel = params.label ? String(params.label).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 30) : ''
    const label = customLabel || '手动片段'
    const gid = rules.getGameId() || 'manual'
    const cmd = {
      type: 'window',
      ruleId: 'manual',
      ruleName: '手动片段',
      label,
      eventId: `manual-${nowMs}-${crypto.randomBytes(3).toString('hex')}`,
      gameId: gid,
      manual: true,
      eventWallMs: nowMs,
      startWallMs: Math.max(0, Math.round(nowMs - pre * 1000)),
      endWallMs: Math.round(nowMs + post * 1000),
      preSeconds: pre,
      postSeconds: post,
      meta: { manual: true }
    }
    applyCommands([cmd], nowMs)
    tick(nowMs)
    emitStateNow()
    const job = [...activeJobsMap.values()].find((j) => (j.eventIds || []).includes(cmd.eventId))
    if (!job) throw errorWithCode('创建手动片段失败（时间窗未能进入待切片队列）', 'MANUAL_CLIP_PENDING_CHECK')
    return {
      ok: true,
      jobId: job.id,
      startWallMs: job.startWallMs,
      endWallMs: job.endWallMs,
      preSeconds: pre,
      postSeconds: post,
      waitPostRollSec: Math.max(0, Math.round((job.endWallMs - nowMs) / 100) / 10)
    }
  }

  function feedFixture(params = {}) {
    const nowMs = Number(params.pollWallMs) || nowFn()
    let raw = params.data
    if (!raw && Array.isArray(params.events)) {
      raw = lastRawGameData
        ? Object.assign({}, lastRawGameData, {
            gameData: Object.assign({}, lastRawGameData.gameData, { gameTime: Number(params.gameTime != null ? params.gameTime : lastRawGameData.gameData.gameTime) }),
            events: { events: params.events }
          })
        : null
    }
    if (!raw) throw errorWithCode('fixture.feed 需要 data（allgamedata 对象）或带基准局的 events 列表', 'BAD_FIXTURE')
    const snap = extractSnapshot(raw, selfInfo || {})
    if (!snap) throw errorWithCode('fixture 无法解析为有效快照', 'BAD_FIXTURE')
    const cmds = rules.update(snap, { pollWallMs: nowMs })
    const wins = applyCommands(cmds, nowMs)
    // 立即触发一次 tick 评估（如果 post 已过可直接出片）
    tick(nowMs)
    emitStateNow()
    return {
      ok: true,
      actions: cmds.map((c) => ({ type: c.type, ruleId: c.ruleId, label: c.label, gameId: c.gameId, startWallMs: c.startWallMs, endWallMs: c.endWallMs })),
      windows: wins.map((w) => ({ eventId: w.eventId, ruleId: w.ruleId, eventWallMs: w.eventWallMs, startWallMs: w.startWallMs, endWallMs: w.endWallMs }))
    }
  }

  function resetFixture() {
    rules.reset()
    return { ok: true }
  }

  async function onCacheClear() {
    if (disposed) return { ok: true }
    cacheClearPending = true
    // 取消所有 pending/slicing 任务并释放引用
    for (const [id, job] of activeJobsMap.entries()) {
      job.status = 'cancelled'
      job._refsHeld = false
      activeJobsMap.delete(id)
    }
    inUseCounts.clear()
    retentionPins.clear()
    victoryWatchers.clear()
    clipper.resetEpoch()
    recorder.stopForCacheClearSync()
    // 状态广播异步推到回包之后发送，避免 getState 同步读盘扫描拖慢 onCacheClear 回包
    setImmediate(() => emitStateNow())

    // 宿主随后会同步清空 cache/；延迟 2s 再重建目录与恢复录制，避免文件在清理窗口内重建
    setTimeout(() => {
      if (disposed) return
      cacheClearPending = false
      fs.mkdirSync(cacheTmpDir, { recursive: true })
      fs.mkdirSync(ringDir, { recursive: true })
      process.env.TEMP = cacheTmpDir
      process.env.TMP = cacheTmpDir
      process.env.TMPDIR = cacheTmpDir
      recorder.resumeAfterCacheClear()
      log('info', '缓存清理完成，已恢复环形缓冲目录与采集')
    }, 2000)
    return { ok: true }
  }

  function startRecording() {
    return updateSettings({ enabled: true })
  }

  function stopRecording() {
    return updateSettings({ enabled: false })
  }

  function restartRecorder(opts = {}) {
    recorder.restart({ reprobe: !!opts.reprobe }).catch((err) => log('error', `重启录制失败：${err.message}`))
    return { ok: true }
  }

  function redetectTools() {
    // 后台异步重跑，立即返回避免 15s SDK 超时
    recorder.restart({ reprobe: true }).catch((err) => log('error', `重新检测失败：${err.message}`))
    return { ok: true, started: true }
  }

  // ---------------- HTTP 服务（127.0.0.1 + token + CORS + Range） ----------------

  function setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-lb-token, range')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,HEAD,OPTIONS')
    res.setHeader('Access-Control-Expose-Headers', 'content-range, accept-ranges, content-length')
    res.setHeader('Access-Control-Max-Age', '600')
    res.setHeader('Cache-Control', 'no-store')
  }

  function sendJson(res, code, obj) {
    const body = Buffer.from(JSON.stringify(obj == null ? {} : obj), 'utf8')
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length })
    res.end(body)
  }

  function readBodyJson(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      req.on('data', (d) => {
        total += d.length
        if (total > 256 * 1024) {
          reject(errorWithCode('请求体过大', 'PAYLOAD_TOO_LARGE'))
          try { req.destroy() } catch (_) {}
          return
        }
        chunks.push(d)
      })
      req.on('end', () => {
        try {
          const txt = Buffer.concat(chunks).toString('utf8').trim()
          resolve(txt ? JSON.parse(txt) : {})
        } catch (_) { reject(errorWithCode('JSON 解析失败', 'BAD_JSON')) }
      })
      req.on('error', reject)
    })
  }

  function streamClip(req, res, id) {
    const clip = storage.getClip(String(id || ''))
    const safePath = clip ? safeFileInside(clipsDir, clip.filePath) : null
    if (!safePath || !fs.existsSync(safePath)) {
      sendJson(res, 404, { ok: false, error: { code: 'CLIP_NOT_FOUND', message: '片段不存在' } })
      return
    }
    let st
    try { st = fs.statSync(safePath) } catch (_) {
      sendJson(res, 404, { ok: false, error: { code: 'CLIP_NOT_FOUND', message: '文件不可读' } })
      return
    }
    const size = st.size
    const rangeHeader = req.headers.range
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim())
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` })
        res.end()
        return
      }
      let start
      let end
      if (m[1] === '') {
        // 后缀字节
        const suffix = Number(m[2])
        start = Math.max(0, size - suffix)
        end = size - 1
      } else {
        start = Number(m[1])
        end = m[2] === '' ? size - 1 : Math.min(size - 1, Number(m[2]))
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` })
        res.end()
        return
      }
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1
      })
      if (req.method === 'HEAD') res.end()
      else fs.createReadStream(safePath, { start, end }).pipe(res)
      return
    }

    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': size,
      'Accept-Ranges': 'bytes'
    })
    if (req.method === 'HEAD') res.end()
    else fs.createReadStream(safePath, { start: 0, end: size - 1 }).pipe(res)
  }

  const server = http.createServer(async (req, res) => {
    setCors(res)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    let url
    try { url = new URL(req.url || '/', 'http://127.0.0.1') } catch (_) { url = { pathname: '/', searchParams: new URLSearchParams() } }

    const headerToken = Array.isArray(req.headers['x-lb-token']) ? req.headers['x-lb-token'][0] : req.headers['x-lb-token']
    const givenToken = headerToken || url.searchParams.get('token')
    if (givenToken !== token) {
      sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '无效访问 token' } })
      return
    }

    try {
      const p = url.pathname
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (p === '/ping' || p === '/api/health') {
          sendJson(res, 200, { ok: true, at: Date.now(), pluginId: process.env.LB_PLUGIN_ID || 'game-recorder-lite' })
          return
        }
        if (p === '/api/state') {
          sendJson(res, 200, getState())
          return
        }
        if (p === '/api/clips/stream') {
          streamClip(req, res, url.searchParams.get('id'))
          return
        }
      }
      if (req.method === 'POST') {
        if (p === '/api/clips/save' || p === '/api/manual-clip') {
          const body = await readBodyJson(req)
          const r = saveManualClip(body)
          sendJson(res, 200, r)
          return
        }
        if (p === '/api/settings') {
          const body = await readBodyJson(req)
          sendJson(res, 200, updateSettings(body))
          return
        }
        if (p === '/api/fixture/feed') {
          const body = await readBodyJson(req)
          sendJson(res, 200, feedFixture(body))
          return
        }
      }
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '接口不存在' } })
    } catch (err) {
      sendJson(res, 400, { ok: false, error: { code: (err && err.code) || 'BAD_REQUEST', message: (err && err.message) || '请求处理失败' } })
    }
  })

  function start() {
    ring.cleanStartupJunk()
    storage.cleanOrphanFiles()
    storage.saveChildren([])
    recorder.startTimers()
    compiler.recoverFromIndex()
    compiler.recoverLegacyFromIndex()

    if (autoStartRuntime) {
      timers.push(setInterval(() => tick(), 400))
      timers.push(setInterval(() => pollLiveOnce(), 1000))
      timers.push(setInterval(() => { if (stateDirty) emitStateNow() }, 1000))
      tick()
      pollLiveOnce()
    }

    if (settings.enabled) {
      recorder.start(false).catch((err) => log('error', `自动启动录制失败：${err.message}`))
    }

    // 异步补充宿主自我信息（昵称/puuid），失败忽略
    if (hostRequest) {
      hostRequest('self.get', {}, 5000).then((info) => {
        if (info && typeof info === 'object') selfInfo = info
      }).catch(() => {})
    }
  }

  function disposeSync() {
    if (disposed) return
    disposed = true
    for (const t of timers) clearInterval(t)
    timers = []
    compiler.disposeSync()
    clipper.disposeSync()
    recorder.disposeSync()
    try {
      server.closeAllConnections?.()
      server.close()
    } catch (_) {}
  }

  // 启动时清理上次运行可能残留的孤儿 ffmpeg/audiocap（仅清理 PID 属于本插件且命令行匹配的进程）
  async function cleanupOrphanChildrenAsync() {
    if (!hostRequest && !process.send) {
      // 独立模式同样需要清理登记过的残留子进程（例如上次被强杀且死亡契约失效的极端情况）
    }
    const recorded = storage.loadChildren()
    if (!Array.isArray(recorded) || !recorded.length) return
    storage.saveChildren([])
    const cachePrefix = cacheDir.toLowerCase()
    for (const entry of recorded) {
      const pid = Number(entry && entry.pid)
      if (!pid || pid === process.pid || !isPidAlive(pid)) continue
      try {
        const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`
        const r = require('node:child_process').spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
          encoding: 'utf8', windowsHide: true, timeout: 4000,
          env: { ...process.env, TEMP: cacheTmpDir, TMP: cacheTmpDir }
        })
        const cmdline = String(r.stdout || '').toLowerCase()
        const dirPrefix = pluginDir.toLowerCase()
        if (cmdline && (cmdline.includes(cachePrefix) || (cmdline.includes(dirPrefix) && cmdline.includes('audiocap.exe')))) {
          log('warn', `清理上次残留的孤儿进程 PID=${pid}`)
          syncKillPidTree(pid)
        }
      } catch (_) {}
    }
  }

  return {
    server,
    token,
    storage,
    compiler,
    start,
    getState,
    updateSettings,
    updateRule,
    saveManualClip,
    deleteClip,
    listClips,
    openClipFolder,
    openClipFile,
    feedFixture,
    resetFixture,
    onCacheClear,
    handleHostEvent,
    handleSnapshotRaw,
    pollLiveOnce,
    tick,
    startRecording,
    stopRecording,
    restartRecorder,
    redetectTools,
    emitStateNow,
    disposeSync,
    cleanupOrphanChildrenAsync,
    _debugSimulateStall: () => recorder._debugSimulateStall()
  }
}

module.exports = {
  createService
}
