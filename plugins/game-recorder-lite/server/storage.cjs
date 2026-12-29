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

  function listClips() {
    const index = readIndex()
    const valid = []
    let changed = false
    for (const c of index.clips) {
      if (c && c.id && typeof c.filePath === 'string' && safeFileInside(clipsDir, c.filePath) && fs.existsSync(c.filePath)) {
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

  function enforceQuota(index) {
    let total = 0
    const sized = index.clips.map((c) => {
      let size = Number(c.size) || 0
      try { size = fs.statSync(c.filePath).size } catch (_) { size = 0 }
      total += size
      return { clip: c, size }
    })
    if (total <= maxBytes) return index
    // listClips 已按 createdAt 倒序（最新在前）；从最旧开始删到 80%
    const sortedAsc = sized.slice().sort((a, b) => Number(a.clip.createdAt || 0) - Number(b.clip.createdAt || 0))
    const removeIds = new Set()
    for (const item of sortedAsc) {
      if (total <= maxBytes * QUOTA_TARGET_RATIO) break
      try { fs.rmSync(item.clip.filePath, { force: true }) } catch (_) {}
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

  function removeClip(id) {
    const index = readIndex()
    const clip = index.clips.find((c) => c.id === id)
    if (!clip) throw errorWithCode(`片段不存在：${id}`, 'CLIP_NOT_FOUND')
    const safePath = safeFileInside(clipsDir, clip.filePath)
    if (safePath) {
      try { fs.rmSync(safePath, { force: true }) } catch (_) {}
    }
    writeIndex({ clips: index.clips.filter((c) => c.id !== id) })
    return { ok: true, id }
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
