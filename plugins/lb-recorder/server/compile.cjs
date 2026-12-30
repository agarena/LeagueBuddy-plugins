'use strict'

// 同局同规则成片聚合器：
// 把一场对局里同一规则命中的多个独立片段（分段 MP4）按顺序无损拼接成一条完整 MP4，
// 并在同目录额外写一份 .json，逐段标记：序号、原始对局时间片段、墙钟时间、成片内时间片段。
// 拼接只做 -c copy remux（不重编码），失败时不删任何分段，保证原片不丢。

const fs = require('node:fs')
const path = require('node:path')
const { runProcess, buildConcatList, formatStamp, round3, atomicWriteJson } = require('./util.cjs')

const BUILD_DEBOUNCE_MS = 900
const CONCAT_TIMEOUT_MS = 180000

function shortHash(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

function parseDurationFromStderr(text) {
  const m = String(text || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (!m) return null
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  return Number.isFinite(sec) && sec > 0 ? round3(sec) : null
}

function isCompilablePart(clip) {
  return !!(clip && clip.gameId && clip.gameId !== 'manual' && clip.ruleId &&
    !clip.manual && !clip.isCompilation && clip.filePath && clip.ruleId !== 'manual')
}

function buildSegments(parts) {
  let cursor = 0
  return parts.map((p, i) => {
    const dur = round3(Number(p.durationSec) || 0)
    const videoStartSec = round3(cursor)
    const videoEndSec = round3(cursor + dur)
    cursor += dur
    const pre = Math.max(0, Number(p.preSeconds) || 0)
    const post = Math.max(0, Number(p.postSeconds) || 0)
    const eventTimeSec = Number(p.eventTimeSec) > 0
      ? Number(p.eventTimeSec)
      : (Number(p.gameTimeSec) > 0 ? Number(p.gameTimeSec) + pre : null)
    return {
      index: i + 1,
      eventId: p.eventId || '',
      label: p.label || '',
      ruleId: p.ruleId || '',
      eventWallMs: Number(p.eventWallMs) || 0,
      eventGameTimeSec: eventTimeSec != null ? round3(eventTimeSec) : null,
      gameTimeStartSec: eventTimeSec != null ? round3(Math.max(0, eventTimeSec - pre)) : null,
      gameTimeEndSec: eventTimeSec != null ? round3(eventTimeSec + post) : null,
      wallStartMs: Number(p.windowStartWallMs) || 0,
      wallEndMs: Number(p.windowEndWallMs) || 0,
      videoStartSec,
      videoEndSec,
      durationSec: dur,
      sourceFile: p.fileName || path.basename(p.filePath || ''),
      partial: !!p.partial
    }
  })
}

function createCompiler(options = {}) {
  const cacheTmpDir = options.cacheTmpDir
  const getFfmpegPath = options.getFfmpegPath
  const storage = options.storage
  const env = options.env || process.env
  const log = typeof options.log === 'function' ? options.log : () => {}
  const onCompiled = typeof options.onCompiled === 'function' ? options.onCompiled : () => {}

  const clipsDir = storage.clipsDir
  const groups = new Map() // `${gameId}::${ruleId}` -> { key, gameId, ruleId, parts: [], timer }
  let chain = Promise.resolve()
  let disposed = false

  function groupKey(gameId, ruleId) {
    return `${gameId}::${ruleId}`
  }

  function sortParts(parts) {
    return parts.sort((a, b) =>
      (Number(a.windowStartWallMs) || 0) - (Number(b.windowStartWallMs) || 0) ||
      (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) ||
      String(a.id).localeCompare(String(b.id)))
  }

  function scheduleBuild(g) {
    if (disposed) return
    if (g.timer) clearTimeout(g.timer)
    g.timer = setTimeout(() => {
      g.timer = null
      chain = chain.then(() => buildGroup(g)).catch((err) => {
        log('warn', `同规则拼接失败：${(err && err.message) || err}，本次保留全部分段原片`)
      })
    }, BUILD_DEBOUNCE_MS)
    if (typeof g.timer.unref === 'function') g.timer.unref()
  }

  function enqueuePart(clip) {
    if (disposed || !isCompilablePart(clip)) return false
    const key = groupKey(clip.gameId, clip.ruleId)
    let g = groups.get(key)
    if (!g) {
      g = { key, gameId: clip.gameId, ruleId: clip.ruleId, parts: [], timer: null }
      groups.set(key, g)
    }
    if (g.parts.some((p) => p.id === clip.id)) return false
    g.parts.push(clip)
    sortParts(g.parts)
    scheduleBuild(g)
    return true
  }

  // 启动时从索引里找回上次进程意外退出前尚未合并的分段
  function recoverFromIndex() {
    if (disposed) return 0
    let count = 0
    for (const clip of storage.listClips()) {
      if (isCompilablePart(clip) && enqueuePart(clip)) count += 1
    }
    return count
  }

  // 一次性兼容旧版（<1.2.2）无 gameId/ruleId 的散片：按「同规则 + 墙钟间隔 ≤10 分钟」归为一局，
  // 补上合成 gameId 后交给同一个拼接器。旧片没有记录对局内游戏时间，JSON 中该字段留 null，不编造数据。
  function recoverLegacyFromIndex() {
    if (disposed) return 0
    const LEGACY_GAP_MS = 10 * 60 * 1000
    const byRule = new Map()
    for (const clip of storage.listClips()) {
      if (clip.isCompilation || clip.manual || clip.gameId ||
        !Array.isArray(clip.ruleIds) || !clip.ruleIds.length) continue
      const ruleId = clip.ruleIds[0]
      if (!byRule.has(ruleId)) byRule.set(ruleId, [])
      byRule.get(ruleId).push(clip)
    }
    let count = 0
    for (const [ruleId, list] of byRule.entries()) {
      list.sort((a, b) => (Number(a.windowStartWallMs) || 0) - (Number(b.windowStartWallMs) || 0))
      let cluster = []
      let lastStart = -Infinity
      const flush = () => {
        if (cluster.length < 2) { cluster = []; return }
        const gameId = `legacy-${formatStamp(cluster[0].windowStartWallMs || cluster[0].createdAt)}-${ruleId}`
        for (const c of cluster) {
          const augmented = Object.assign({}, c, {
            gameId,
            ruleId,
            eventId: c.id,
            eventWallMs: Math.round((Number(c.windowStartWallMs) + Number(c.windowEndWallMs)) / 2),
            eventTimeSec: 0,
            gameTimeSec: 0,
            preSeconds: 0,
            postSeconds: 0
          })
          if (enqueuePart(augmented)) count += 1
        }
        cluster = []
      }
      for (const c of list) {
        const start = Number(c.windowStartWallMs) || 0
        if (cluster.length && start - lastStart > LEGACY_GAP_MS) flush()
        cluster.push(c)
        lastStart = start
      }
      flush()
    }
    return count
  }

  function writeSidecar(videoFileName, payload) {
    const sidecarName = videoFileName.replace(/\.mp4$/i, '') + '.json'
    const sidecarPath = path.join(clipsDir, sidecarName)
    atomicWriteJson(sidecarPath, payload)
    return sidecarName
  }

  function buildSidecarPayload(clip, parts, segments, totalDurationSec) {
    return {
      schemaVersion: 1,
      videoFile: clip.fileName,
      clipId: clip.id,
      gameId: parts[0].gameId || '',
      ruleId: parts[0].ruleId || '',
      ruleName: parts[0].ruleIds && parts[0].ruleIds.length ? parts[0].ruleIds[0] : '',
      label: clip.label || parts[parts.length - 1].label || '',
      createdAt: clip.createdAt,
      windowStartWallMs: Number(parts[0].windowStartWallMs) || 0,
      windowEndWallMs: Number(parts[parts.length - 1].windowEndWallMs) || 0,
      totalDurationSec: round3(totalDurationSec),
      segmentCount: segments.length,
      timeNotes: {
        eventGameTimeSec: '原始对局内事件发生的游戏时间（秒，来自 2999 Event.Time）',
        gameTimeStartSec: '该片段在原始对局中的起始游戏时间（秒）= eventGameTimeSec - preSeconds',
        gameTimeEndSec: '该片段在原始对局中的结束游戏时间（秒）= eventGameTimeSec + postSeconds',
        wallStartMs: '该片段对应的系统墙钟起始时间（Unix 毫秒）',
        wallEndMs: '该片段对应的系统墙钟结束时间（Unix 毫秒）',
        videoStartSec: '该片段在生成 MP4 中的起始时间（秒）',
        videoEndSec: '该片段在生成 MP4 中的结束时间（秒）'
      },
      segments
    }
  }

  async function buildGroup(g) {
    if (disposed || !g.parts.length) return
    // 只保留仍在索引且文件存在的分段
    const indexed = new Map(storage.listClips().map((c) => [c.id, c]))
    const parts = g.parts.filter((p) => {
      const cur = indexed.get(p.id) || p
      try { return cur && cur.filePath && fs.existsSync(cur.filePath) } catch (_) { return false }
    })
    g.parts = parts
    if (!parts.length) return

    const segments = buildSegments(parts)

    // 单段：无需二次拼接，仍然写一份逐段标记 JSON
    if (parts.length === 1) {
      const p = parts[0]
      const sidecarName = writeSidecar(p.fileName, buildSidecarPayload(p, parts, segments, Number(p.durationSec) || 0))
      if (indexed.has(p.id)) {
        const updated = storage.patchClip(p.id, { metaFileName: sidecarName })
        if (updated) onCompiled(updated, sidecarName)
      }
      return
    }

    const ffmpegPath = getFfmpegPath && getFfmpegPath()
    if (!ffmpegPath) {
      log('warn', '同规则拼接跳过：未找到 ffmpeg.exe')
      return
    }

    const groupHash = shortHash(`${g.gameId}|${g.ruleId}`)
    const firstPart = parts[0]
    const lastPart = parts[parts.length - 1]
    const stamp = formatStamp(firstPart.createdAt || Date.now())
    const safeRulePart = String(g.ruleId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'clip'
    const finalName = `${stamp}-${safeRulePart}-${groupHash}.mp4`
    const finalPath = path.join(clipsDir, finalName)
    const listFile = path.join(cacheTmpDir, `compile-${groupHash}-${Date.now()}.txt`)
    const partialFile = path.join(cacheTmpDir, `compile-${groupHash}-${Date.now()}.partial.mp4`)

    try {
      fs.mkdirSync(cacheTmpDir, { recursive: true })
      fs.writeFileSync(listFile, buildConcatList(parts.map((p) => p.filePath)), 'utf8')
      try { fs.rmSync(partialFile, { force: true }) } catch (_) {}

      const args = [
        '-y', '-hide_banner', '-loglevel', 'warning', '-nostats',
        '-f', 'concat', '-safe', '0', '-i', listFile,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'copy', '-c:a', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        '-video_track_timescale', '90000', '-movflags', '+faststart',
        partialFile
      ]
      log('info', `同局同规则拼接（${g.ruleId}，${parts.length} 段）：${finalName}`)
      const r = await runProcess(ffmpegPath, args, { env, cwd: cacheTmpDir, timeoutMs: CONCAT_TIMEOUT_MS })
      if (disposed) {
        try { fs.rmSync(partialFile, { force: true }) } catch (_) {}
        return
      }
      if (!r.ok || !fs.existsSync(partialFile) || fs.statSync(partialFile).size === 0) {
        try { fs.rmSync(partialFile, { force: true }) } catch (_) {}
        const msg = String(r.stderr || '').trim().split(/\r?\n/).slice(-4).join(' | ').slice(0, 400)
        log('warn', `同规则拼接失败（${g.ruleId}）：${msg || '无输出'}，保留原分段`)
        return
      }

      fs.renameSync(partialFile, finalPath)
      const info = await runProcess(ffmpegPath, ['-hide_banner', '-i', finalPath], { env, cwd: cacheTmpDir, timeoutMs: 20000 })
      const sumDuration = segments.reduce((acc, s) => acc + s.durationSec, 0)
      const combinedDuration = parseDurationFromStderr(info.stderr) || round3(sumDuration)

      const combinedMeta = {
        id: `comp-${groupHash}`,
        fileName: finalName,
        filePath: finalPath,
        label: lastPart.label || firstPart.label || '片段',
        ruleIds: [g.ruleId],
        gameId: g.gameId,
        ruleId: g.ruleId,
        eventId: '',
        eventWallMs: Number(lastPart.eventWallMs) || 0,
        eventTimeSec: 0,
        gameTimeSec: 0,
        preSeconds: 0,
        postSeconds: 0,
        createdAt: Number(lastPart.createdAt) || Date.now(),
        windowStartWallMs: Number(firstPart.windowStartWallMs) || 0,
        windowEndWallMs: Number(lastPart.windowEndWallMs) || 0,
        segmentCount: parts.length,
        partCount: parts.length,
        isCompilation: true,
        partial: parts.some((p) => p.partial),
        manual: false,
        durationSec: combinedDuration,
        size: fs.statSync(finalPath).size
      }

      const sidecarName = writeSidecar(finalName, buildSidecarPayload(combinedMeta, parts, segments, combinedDuration))
      combinedMeta.metaFileName = sidecarName
      storage.replaceClips(combinedMeta, parts.map((p) => p.id))
      log('info', `同规则成片已保存：${finalName}（${parts.length} 段，${combinedDuration}s，明细 ${sidecarName}）`)
      onCompiled(combinedMeta, sidecarName)
    } catch (err) {
      try { fs.rmSync(partialFile, { force: true }) } catch (_) {}
      log('warn', `同规则拼接异常（${g.ruleId}）：${(err && err.message) || err}，保留原分段`)
    } finally {
      try { fs.rmSync(listFile, { force: true }) } catch (_) {}
    }
  }

  function disposeSync() {
    disposed = true
    for (const g of groups.values()) {
      if (g.timer) clearTimeout(g.timer)
    }
    groups.clear()
  }

  return {
    enqueuePart,
    recoverFromIndex,
    recoverLegacyFromIndex,
    buildGroup,
    disposeSync,
    getGroupCount: () => groups.size
  }
}

module.exports = {
  createCompiler,
  buildSegments,
  isCompilablePart,
  shortHash
}
