'use strict'

// concat demuxer 无损 remux 队列：将选中的同代分段无损拼成 MP4 放进 data/clips/。

const fs = require('node:fs')
const path = require('node:path')
const { runProcess, buildConcatList, formatStamp, round3 } = require('./util.cjs')

function parseDurationFromStderr(text) {
  const m = String(text || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
  if (!m) return null
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  return Number.isFinite(sec) && sec > 0 ? round3(sec) : null
}

function createClipper(options = {}) {
  const cacheTmpDir = options.cacheTmpDir
  const getFfmpegPath = options.getFfmpegPath
  const storage = options.storage
  const env = options.env
  const log = typeof options.log === 'function' ? options.log : () => {}
  const onJobSettled = typeof options.onJobSettled === 'function' ? options.onJobSettled : () => {}
  const onJobProgress = typeof options.onJobProgress === 'function' ? options.onJobProgress : () => {}

  let chain = Promise.resolve()
  let disposed = false
  let currentEpoch = 0
  const activeJobs = new Set()

  async function processOne(job, paths, epoch) {
    if (disposed || epoch !== currentEpoch) {
      onJobSettled(job, { cancelled: true, reason: 'cancelled' })
      return
    }
    const ffmpegPath = getFfmpegPath()
    const validPaths = paths.filter((p) => {
      try { return fs.existsSync(p) && fs.statSync(p).size > 0 } catch (_) { return false }
    })
    if (!validPaths.length || !ffmpegPath) {
      onJobSettled(job, { ok: false, error: '选中的分段文件已不存在' })
      return
    }

    const listFile = path.join(cacheTmpDir, `concat-${job.id}-${Date.now()}.txt`)
    const partialFile = path.join(cacheTmpDir, `clip-${job.id}-${epoch}.partial.mp4`)
    const safeRulePart = (job.ruleIds || ['manual']).join('+').replace(/[^a-zA-Z0-9+_-]/g, '_').slice(0, 32) || 'clip'
    const stamp = formatStamp(job.createdAtMs || Date.now())
    let finalName = `${stamp}-${safeRulePart}-${job.id.slice(-6)}.mp4`
    // 防覆盖兜底：若同名文件已存在（极端同毫秒同后缀），追加随机后缀，保证两个任务各自生成独立文件
    let finalPath = path.join(storage.clipsDir, finalName)
    if (fs.existsSync(finalPath)) {
      finalName = `${stamp}-${safeRulePart}-${job.id.slice(-6)}-${Math.random().toString(36).slice(2, 6)}.mp4`
      finalPath = path.join(storage.clipsDir, finalName)
    }

    job.status = 'slicing'
    onJobProgress(job)

    try {
      fs.mkdirSync(cacheTmpDir, { recursive: true })
      fs.writeFileSync(listFile, buildConcatList(validPaths), 'utf8')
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
      log('info', `开始无损拼接（${validPaths.length} 段）：${finalName}`)
      const r = await runProcess(ffmpegPath, args, { env, cwd: cacheTmpDir, timeoutMs: 60000 })

      if (disposed || epoch !== currentEpoch) {
        try { fs.rmSync(partialFile, { force: true }) } catch (_) {}
        onJobSettled(job, { cancelled: true, reason: 'cancelled' })
        return
      }

      if (!r.ok || !fs.existsSync(partialFile) || fs.statSync(partialFile).size === 0) {
        try { fs.rmSync(partialFile, { force: true }) } catch (_) {}
        const msg = String(r.stderr || '').trim().split(/\r?\n/).slice(-4).join(' | ').slice(0, 500)
        onJobSettled(job, { ok: false, error: `FFmpeg 拼接失败（code=${r.code}）：${msg || '无输出'}` })
        return
      }

      fs.renameSync(partialFile, finalPath)

      // 读取成片时长（ffmpeg -i 直接输出 Duration，无需 ffprobe）
      const info = await runProcess(ffmpegPath, ['-hide_banner', '-i', finalPath], { env, cwd: cacheTmpDir, timeoutMs: 15000 })
      const durationSec = parseDurationFromStderr(info.stderr) || round3((validPaths.length) * 2)

      const clipMeta = {
        id: job.id,
        fileName: finalName,
        filePath: finalPath,
        label: job.label || '片段',
        ruleIds: job.ruleIds || [],
        gameId: job.gameId || '',
        ruleId: (job.ruleIds || [])[0] || '',
        eventId: (job.eventIds || [])[0] || '',
        eventWallMs: job.ruleEntries && job.ruleEntries[0] && job.ruleEntries[0].eventWallMs
          ? job.ruleEntries[0].eventWallMs
          : Math.round((job.startWallMs + job.endWallMs) / 2),
        eventTimeSec: Number(job.eventTimeSec) || 0,
        gameTimeSec: job.meta && job.meta.gameTimeSec != null ? Number(job.meta.gameTimeSec) : 0,
        preSeconds: Number(job.preSeconds) || 0,
        postSeconds: Number(job.postSeconds) || 0,
        createdAt: Date.now(),
        windowStartWallMs: job.startWallMs,
        windowEndWallMs: job.endWallMs,
        segmentCount: validPaths.length,
        partial: !!job.partial,
        manual: !!job.manual,
        durationSec,
        size: fs.statSync(finalPath).size
      }
      storage.addClip(clipMeta)
      log('info', `片段已生成：${finalName}（${clipMeta.segmentCount} 段，${durationSec}s，${(clipMeta.size / 1048576).toFixed(2)} MB）`)
      onJobSettled(job, { ok: true, clip: clipMeta })
    } catch (err) {
      try { fs.rmSync(partialFile, { force: true }) } catch (_) {}
      onJobSettled(job, { ok: false, error: (err && err.message) || String(err) })
    } finally {
      try { fs.rmSync(listFile, { force: true }) } catch (_) {}
    }
  }

  function enqueue(job, paths) {
    const epoch = currentEpoch
    activeJobs.add(job.id)
    chain = chain.then(() => {
      activeJobs.delete(job.id)
      return processOne(job, paths, epoch)
    }).catch((err) => {
      activeJobs.delete(job.id)
      onJobSettled(job, { ok: false, error: (err && err.message) || String(err) })
    })
    return chain
  }

  function resetEpoch() {
    currentEpoch += 1
    chain = Promise.resolve()
  }

  function disposeSync() {
    disposed = true
    currentEpoch += 1
  }

  return {
    enqueue,
    resetEpoch,
    disposeSync
  }
}

module.exports = {
  createClipper,
  parseDurationFromStderr
}
