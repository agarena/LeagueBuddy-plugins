'use strict'

// 切片窗口纯函数：构造独立任务（不合并）、选取连续同代分段、判断何时可切片与是否允许清理分段。
// 所有时间单位均为毫秒（Unix 墙钟 ms），分段区间均为左闭右开 [startWallMs, endWallMs)。

const { clamp } = require('./util.cjs')

const START_TOLERANCE_MS = 300
const PARTIAL_GRACE_MS = 6000

function shortHash(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

let jobSeq = 0

// 独立任务模式：每个命中事件生成一个独立 job，id 绝对唯一（即使同一毫秒触发多条规则也不互相覆盖）。
function buildJobFromWindow(cmd, nowMs) {
  const now = Number(nowMs) || Date.now()
  const entry = {
    ruleId: String(cmd.ruleId || 'manual'),
    label: String(cmd.label || cmd.ruleName || '片段'),
    eventId: String(cmd.eventId || ('manual-' + now)),
    eventWallMs: Math.round(Number(cmd.eventWallMs) || (Number(cmd.startWallMs) + Number(cmd.endWallMs)) / 2)
  }
  const ruleEntries = [entry]
  const startWallMs = Math.max(0, Math.round(Number(cmd.startWallMs) || 0))
  const endWallMs = Math.max(startWallMs + 1000, Math.round(Number(cmd.endWallMs) || (startWallMs + 1000)))
  const gameId = String(cmd.gameId || 'manual')
  jobSeq += 1
  const uniqueId = `job-${now.toString(36)}-${jobSeq.toString(36)}-${shortHash(`${gameId}|${entry.ruleId}|${entry.eventId}|${startWallMs}|${endWallMs}|${jobSeq}|${Math.random()}`).slice(0, 6)}`
  return {
    id: uniqueId,
    gameId,
    status: 'pending',
    manual: cmd.manual === true,
    startWallMs,
    endWallMs,
    eventTimeSec: Number(cmd.eventTimeSec) || 0,
    eventIds: [entry.eventId],
    ruleIds: [entry.ruleId],
    labels: [entry.label],
    label: entry.label,
    ruleEntries,
    preSeconds: Number(cmd.preSeconds) || 0,
    postSeconds: Number(cmd.postSeconds) || 0,
    meta: cmd.meta && typeof cmd.meta === 'object' ? Object.assign({}, cmd.meta) : {},
    createdAtMs: now,
    selectedPaths: [],
    selectedSeqRange: null,
    generationId: null,
    partial: false,
    resultClipId: null,
    error: null
  }
}

// 独立任务去重（绝不合并窗口！）：只按任务 id 或同一 (ruleId, eventId) 去除重复投递的任务副本，
// 每个任务的 startWallMs / endWallMs / preSeconds / postSeconds / label 原样保留。
function dedupeJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const seenIds = new Set();
  const seenEvents = new Set();
  const out = [];
  for (const j of list) {
    if (!j || !j.id || seenIds.has(j.id)) continue;
    const entries = Array.isArray(j.ruleEntries) && j.ruleEntries.length ? j.ruleEntries : [];
    const evKeys = entries.map((e) => e.ruleId + ":" + e.eventId);
    if (evKeys.length && evKeys.some((k) => seenEvents.has(k))) continue;
    seenIds.add(j.id);
    for (const k of evKeys) seenEvents.add(k);
    out.push(j);
  }
  return out;
}

function overlapMs(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart))
}

// 选取落在窗口内的闭合分段（同 genId、序号连续的一段连续序列，覆盖窗口最佳者）
function selectSegments(segments, windowSpec) {
  const list = Array.isArray(segments) ? segments : []
  const start = Number(windowSpec.startWallMs) || 0
  const end = Number(windowSpec.endWallMs) || 0
  const filterGen = windowSpec.genId != null ? Number(windowSpec.genId) : null

  const candidates = list.filter((s) =>
    s && s.closed === true &&
    Number(s.endWallMs) > start &&
    Number(s.startWallMs) < end &&
    (filterGen == null || Number(s.genId) === filterGen)
  )

  if (!candidates.length) {
    return { segments: [], genId: null, coversStart: false, coversEnd: false, overlapMs: 0, spanWallMs: 0 }
  }

  const byGen = new Map()
  for (const s of candidates) {
    const g = Number(s.genId)
    if (!byGen.has(g)) byGen.set(g, [])
    byGen.get(g).push(s)
  }

  const runs = []
  for (const [genId, segs] of byGen.entries()) {
    segs.sort((a, b) => a.seq - b.seq)
    let cur = []
    for (const s of segs) {
      if (!cur.length) { cur = [s]; continue }
      const prev = cur[cur.length - 1]
      if (s.seq === prev.seq + 1) {
        cur.push(s)
      } else {
        runs.push({ genId, segments: cur })
        cur = [s]
      }
    }
    if (cur.length) runs.push({ genId, segments: cur })
  }

  let best = null
  let bestOverlap = -1
  for (const r of runs) {
    let ov = 0
    for (const s of r.segments) ov += overlapMs(s.startWallMs, s.endWallMs, start, end)
    // 优先重叠时长最大；并列时取段数更多、代际更新者
    if (ov > bestOverlap + 1e-6 ||
        (Math.abs(ov - bestOverlap) < 1e-6 && best && (r.segments.length > best.segments.length ||
          (r.segments.length === best.segments.length && r.genId > best.genId)))) {
      best = r
      bestOverlap = ov
    }
  }

  if (!best || !best.segments.length) {
    return { segments: [], genId: null, coversStart: false, coversEnd: false, overlapMs: 0, spanWallMs: 0 }
  }

  const segs = best.segments
  const firstStart = Number(segs[0].startWallMs)
  const lastEnd = Number(segs[segs.length - 1].endWallMs)
  return {
    segments: segs,
    genId: best.genId,
    coversStart: firstStart <= start + START_TOLERANCE_MS,
    coversEnd: lastEnd >= end,
    overlapMs: Math.max(0, bestOverlap),
    spanWallMs: Math.max(0, lastEnd - firstStart),
    firstStartWallMs: firstStart,
    lastEndWallMs: lastEnd
  }
}

function evaluateClipJob(job, segments, nowMs, options = {}) {
  const now = Number(nowMs) || Date.now()
  const partialGraceMs = Number(options.partialGraceMs != null ? options.partialGraceMs : PARTIAL_GRACE_MS)
  const selection = selectSegments(segments, {
    startWallMs: job.startWallMs,
    endWallMs: job.endWallMs,
    genId: job.lockGenId != null ? job.lockGenId : undefined
  })

  if (now < Number(job.endWallMs)) {
    return { ready: false, partial: false, reason: 'waiting-post-roll', selection }
  }
  if (selection.segments.length === 0) {
    if (now >= Number(job.endWallMs) + partialGraceMs) {
      // 没有任何覆盖分段：超时后交由上层标记失败
      return { ready: false, expired: true, partial: false, reason: 'no-segments-cover-window', selection }
    }
    return { ready: false, partial: false, reason: 'no-closed-segments-yet', selection }
  }
  if (selection.coversEnd && selection.coversStart) {
    return { ready: true, partial: false, reason: 'covered', selection }
  }
  if (now >= Number(job.endWallMs) + partialGraceMs) {
    return { ready: true, partial: true, reason: 'partial-timeout', selection }
  }
  return { ready: false, partial: false, reason: 'waiting-segment-close', selection }
}

function shouldPruneSegment(seg, nowMs, ctx) {
  if (!seg || seg.closed !== true) return false
  if (!seg.filePath) return false
  if (ctx.activeFilePaths && ctx.activeFilePaths.has(seg.filePath)) return false
  if (ctx.inUsePaths && ctx.inUsePaths.has(seg.filePath)) return false
  if ((nowMs - Number(seg.endWallMs)) <= Number(ctx.effectiveRingMs)) return false
  const protectedList = Array.isArray(ctx.protectedIntervals) ? ctx.protectedIntervals : []
  for (const p of protectedList) {
    if (seg.endWallMs > p.startWallMs && seg.startWallMs < p.endWallMs) return false
  }
  return true
}

module.exports = {
  START_TOLERANCE_MS,
  PARTIAL_GRACE_MS,
  buildJobFromWindow,
  dedupeJobs,
  selectSegments,
  evaluateClipJob,
  shouldPruneSegment,
  clamp
}
