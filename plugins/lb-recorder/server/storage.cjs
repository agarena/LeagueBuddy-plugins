'use strict'

// 私有数据存取：设置、成片索引、编码器缓存、子进程 PID 登记。全部落在 data/。

const fs = require('node:fs')
const path = require('node:path')
const { atomicWriteJson, readJsonSafe, safeFileInside, errorWithCode } = require('./util.cjs')
const { normalizeSettings } = require('./presets.cjs')

const DEFAULT_MAX_CLIPS_BYTES = 10 * 1024 * 1024 * 1024 // 10GB 上限，超限按最旧自动清理到 8GB（80%）
const QUOTA_TARGET_RATIO = 0.8

function createStorage(options = {}) {
  const dataDir = path.resolve(options.dataDir)
  const clipsDir = path.join(dataDir, 'clips')
  const settingsFile = path.join(dataDir, 'settings.json')
  const indexFile = path.join(dataDir, 'clips-index.json')
  const encoderCacheFile = path.join(dataDir, 'encoder-cache.json')
  const childrenFile = path.join(dataDir, 'children.json')
  const maxBytes = Number(options.maxClipsBytes) || DEFAULT_MAX_CLIPS_BYTES

  fs.mkdirSync(clipsDir, { recursive: true })

  function loadSettings() {
    return normalizeSettings(readJsonSafe(settingsFile, {}))
  }

  function saveSettings(settings) {
    const normalized = normalizeSettings(settings)
    atomicWriteJson(settingsFile, normalized)
    return normalized
  }

  function readIndex() {
    const raw = readJsonSafe(indexFile, { clips: [] })
    return Array.isArray(raw) ? { clips: raw } : { clips: Array.isArray(raw.clips) ? raw.clips : [] }
  }

  function writeIndex(index) {
    atomicWriteJson(indexFile, { clips: index.clips || [] })
  }

  // 索引里的 filePath 可能是旧目录的绝对路径；目录迁移后按文件名回落到当前 clipsDir 内解析
  function resolveClipPath(clip) {
    if (!clip) return null
    const direct = clip.filePath ? safeFileInside(clipsDir, clip.filePath) : null
    if (direct && fs.existsSync(direct)) return direct
    const name = path.basename(String(clip.filePath || clip.fileName || ''))
    if (!name) return null
    const alt = safeFileInside(clipsDir, path.join(clipsDir, name))
    return alt && fs.existsSync(alt) ? alt : null
  }

  function listClips() {
    const index = readIndex()
    const valid = []
    let changed = false
    for (const c of index.clips) {
      if (c && c.id && resolveClipPath(c)) {
        valid.push(c)
      } else {
        changed = true
      }
    }
    if (changed) writeIndex({ clips: valid })
    return valid.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
  }

  function getClip(id) {
    return listClips().find((c) => c.id === id) || null
  }

  function sidecarPathFor(clip) {
    if (!clip) return null
    const name = clip.metaFileName
      ? path.basename(String(clip.metaFileName))
      : String(clip.fileName || clip.filePath || '').replace(/\.mp4$/i, '') + '.json'
    if (!name || !/\.json$/i.test(name)) return null
    return safeFileInside(clipsDir, path.join(clipsDir, name))
  }

  function deleteClipFiles(clip) {
    const safePath = resolveClipPath(clip) || safeFileInside(clipsDir, clip.filePath)
    if (safePath) {
      try { fs.rmSync(safePath, { force: true }) } catch (_) {}
    }
    const sidecar = sidecarPathFor(clip)
    if (sidecar) {
      try { fs.rmSync(sidecar, { force: true }) } catch (_) {}
    }
  }

  function enforceQuota(index) {
    let total = 0
    const sized = index.clips.map((c) => {
      let size = Number(c.size) || 0
      try { size = fs.statSync(resolveClipPath(c) || c.filePath).size } catch (_) { size = 0 }
      total += size
      return { clip: c, size }
    })
    if (total <= maxBytes) return index
    // listClips 已按 createdAt 倒序（最新在前）；从最旧开始删到 80%
    const sortedAsc = sized.slice().sort((a, b) => Number(a.clip.createdAt || 0) - Number(b.clip.createdAt || 0))
    const removeIds = new Set()
    for (const item of sortedAsc) {
      if (total <= maxBytes * QUOTA_TARGET_RATIO) break
      deleteClipFiles(item.clip)
      removeIds.add(item.clip.id)
      total -= item.size
    }
    return { clips: index.clips.filter((c) => !removeIds.has(c.id)) }
  }

  function addClip(clipMeta) {
    const index = readIndex()
    index.clips.unshift(clipMeta)
    writeIndex(index)
    const pruned = enforceQuota({ clips: listClips() })
    if (pruned.clips.length !== index.clips.length) writeIndex(pruned)
    return clipMeta
  }

  function patchClip(id, patch) {
    const index = readIndex()
    const clip = index.clips.find((c) => c.id === id)
    if (!clip) return null
    Object.assign(clip, patch)
    writeIndex(index)
    return clip
  }

  // 拼接后原子替换索引：永久成片上架 + 其所有源分段（含各自 sidecar）下架删除
  function replaceClips(addMeta, removeIds) {
    const index = readIndex()
    const rm = new Set(removeIds || [])
    for (const c of index.clips) {
      if (rm.has(c.id)) deleteClipFiles(c)
    }
    const remaining = index.clips.filter((c) => !rm.has(c.id) && c.id !== addMeta.id)
    remaining.unshift(addMeta)
    writeIndex({ clips: remaining })
    const pruned = enforceQuota({ clips: listClips() })
    if (pruned.clips.length !== remaining.length) writeIndex(pruned)
    return addMeta
  }

  function removeClip(id) {
    const index = readIndex()
    const clip = index.clips.find((c) => c.id === id)
    if (!clip) throw errorWithCode(`片段不存在：${id}`, 'CLIP_NOT_FOUND')
    deleteClipFiles(clip)
    writeIndex({ clips: index.clips.filter((c) => c.id !== id) })
    return { ok: true, id }
  }

  // 启动时清理索引之外的孤儿 MP4/JSON（例如上次拼接后删分段失败、或进程被强杀），保证磁盘与索引一致
  function cleanOrphanFiles() {
    const index = readIndex()
    const keep = new Set()
    for (const c of index.clips) {
      const safe = resolveClipPath(c)
      if (safe) keep.add(path.basename(safe).toLowerCase())
      const sidecar = sidecarPathFor(c)
      if (sidecar) keep.add(path.basename(sidecar).toLowerCase())
    }
    // 索引非空但全部无法解析时，宁可不清孤儿也不误删成片（防止目录迁移/路径失效导致清空）
    if (index.clips.length > 0 && keep.size === 0) return 0
    let removed = 0
    try {
      for (const name of fs.readdirSync(clipsDir)) {
        if (!/\.(mp4|json)$/i.test(name) || keep.has(name.toLowerCase())) continue
        try { fs.rmSync(path.join(clipsDir, name), { force: true }); removed += 1 } catch (_) {}
      }
    } catch (_) {}
    return removed
  }

  function loadChildren() {
    const raw = readJsonSafe(childrenFile, { children: [] })
    return Array.isArray(raw.children) ? raw.children : []
  }

  function saveChildren(list) {
    atomicWriteJson(childrenFile, { children: Array.isArray(list) ? list : [] })
  }

  function loadEncoderCache() {
    return readJsonSafe(encoderCacheFile, null)
  }

  function saveEncoderCache(data) {
    atomicWriteJson(encoderCacheFile, data)
  }

  return {
    dataDir,
    clipsDir,
    settingsFile,
    indexFile,
    childrenFile,
    encoderCacheFile,
    maxBytes,
    loadSettings,
    saveSettings,
    listClips,
    getClip,
    addClip,
    patchClip,
    replaceClips,
    sidecarPathFor,
    resolveClipPath,
    cleanOrphanFiles,
    removeClip,
    loadChildren,
    saveChildren,
    loadEncoderCache,
    saveEncoderCache
  }
}

module.exports = {
  DEFAULT_MAX_CLIPS_BYTES,
  createStorage
}
