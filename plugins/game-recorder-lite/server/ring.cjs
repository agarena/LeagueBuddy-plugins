'use strict'

// 环形分段目录扫描与墙钟区间计算（cache/ring/g<genId>_%06d.ts）。
// 分段 n 的墙钟区间 = [自身文件创建时刻, 下一段文件创建时刻)——下一段文件创建即代表上一段封口闭合。

const fs = require('node:fs')
const path = require('node:path')
const { shouldPruneSegment } = require('./windows.cjs')
const { SEGMENT_DURATION_SEC } = require('./presets.cjs')

function createRingManager(options = {}) {
  const ringDir = path.resolve(options.ringDir)
  const segDurationMs = (Number(options.segmentDurationSec) || SEGMENT_DURATION_SEC) * 1000
  const segRe = /^g(\d+)_(\d+)\.ts$/
  let segsMap = new Map()
  let lastClosedAtMs = 0
  let lastGrowthAtMs = 0
  let lastFileCount = 0
  let lastTotalSize = -1

  function ensureDir() {
    fs.mkdirSync(ringDir, { recursive: true })
  }

  function cleanStartupJunk() {
    try {
      ensureDir()
      for (const name of fs.readdirSync(ringDir)) {
        if (segRe.test(name)) {
          try { fs.rmSync(path.join(ringDir, name), { force: true }) } catch (_) {}
        }
      }
    } catch (_) {}
  }

  function scan(nowMs = Date.now()) {
    try { ensureDir() } catch (_) {}
    let names = []
    try { names = fs.readdirSync(ringDir) } catch (_) { names = [] }

    const byGen = new Map()
    const statMap = new Map()
    for (const name of names) {
      const m = segRe.exec(name)
      if (!m) continue
      const genId = Number(m[1])
      const seq = Number(m[2])
      const filePath = path.join(ringDir, name)
      let st = null
      try { st = fs.statSync(filePath) } catch (_) { continue }
      const item = { filePath, fileName: name, genId, seq, birthtimeMs: st.birthtimeMs || st.mtimeMs || nowMs, mtimeMs: st.mtimeMs || nowMs, size: st.size || 0 }
      statMap.set(filePath, item)
      if (!byGen.has(genId)) byGen.set(genId, [])
      byGen.get(genId).push(item)
    }

    const result = []
    let closedCount = 0
    let totalSize = 0
    for (const [genId, arr] of byGen.entries()) {
      arr.sort((a, b) => a.seq - b.seq)
      for (let i = 0; i < arr.length; i += 1) {
        const cur = arr[i]
        const prev = i > 0 ? arr[i - 1] : null
        const next = i < arr.length - 1 ? arr[i + 1] : null
        const closed = !!next
        let startWallMs = cur.birthtimeMs
        let endWallMs = cur.mtimeMs
        if (prev && prev.endWallMsHint && prev.endWallMsHint <= cur.birthtimeMs + 5000 && prev.endWallMsHint >= cur.birthtimeMs - 5000) {
          // prev.endWallMs 将等于 cur.birthtimeMs，自然一致
        }
        if (closed && next) {
          endWallMs = next.birthtimeMs > cur.birthtimeMs ? next.birthtimeMs : (cur.birthtimeMs + segDurationMs)
        }
        if (prev && prev.birthtimeMs <= cur.birthtimeMs && prev.birthtimeMs > startWallMs - 1000) {
          startWallMs = prev.birthtimeMs
        }

        const prevEntry = segsMap.get(cur.filePath)
        if (closed) closedCount += 1
        totalSize += cur.size
        if (prevEntry && prevEntry.closed !== closed) {
          lastClosedAtMs = nowMs
        }
        result.push({
          id: `g${genId}_${cur.seq}`,
          filePath: cur.filePath,
          fileName: cur.fileName,
          genId,
          seq: cur.seq,
          startWallMs: Math.round(startWallMs),
          endWallMs: Math.round(endWallMs),
          closed,
          size: cur.size,
          mtimeMs: cur.mtimeMs
        })
      }
    }

    if (names.length > lastFileCount || totalSize > lastTotalSize + 4096) {
      lastGrowthAtMs = nowMs
    }
    lastFileCount = names.length
    lastTotalSize = totalSize
    segsMap = new Map(result.map((s) => [s.filePath, s]))
    return result
  }

  function prune(ctx) {
    const nowMs = Number(ctx.nowMs) || Date.now()
    const all = scan(nowMs)
    const removed = []
    for (const s of all) {
      if (shouldPruneSegment(s, nowMs, ctx)) {
        try {
          fs.rmSync(s.filePath, { force: true })
          segsMap.delete(s.filePath)
          removed.push(s.fileName)
        } catch (_) {}
      }
    }
    return removed
  }

  function clearInMemory() {
    segsMap = new Map()
    lastFileCount = 0
    lastTotalSize = -1
    lastClosedAtMs = Date.now()
    lastGrowthAtMs = Date.now()
  }

  return {
    ringDir,
    ensureDir,
    cleanStartupJunk,
    scan,
    prune,
    clearInMemory,
    getLastClosedAtMs: () => lastClosedAtMs,
    getLastGrowthAtMs: () => lastGrowthAtMs
  }
}

module.exports = {
  createRingManager
}
