'use strict'

// 默认参数、事件规则定义与配置归一化（纯函数）。

const SEGMENT_DURATION_SEC = 2
const RING_SECONDS_DEFAULT = 90
// 最多支持同时配置 9 个规则（以后在 RULE_DEFS 里加新规则时，前 9 个生效）
const MAX_RULES = 9

// 当前只保留用户指定的三条核心规则（五杀、阵亡、抢龙），默认全部开启；其余规则以后按需再单独扩展。
const RULE_DEFS = [
  {
    id: 'pentakill',
    name: '五杀',
    label: '五杀',
    desc: '自己拿到五杀（Multikill KillStreak≥5 或 PentaKill，含阵亡后持续伤害完成的五杀）',
    defaultScope: 'self',
    scopes: []
  },
  {
    id: 'death',
    name: '阵亡',
    label: '阵亡',
    desc: '自己阵亡（ChampionKill 中受害者为自己，含被英雄/防御塔/小兵击杀）',
    defaultScope: 'self',
    scopes: []
  },
  {
    id: 'steal',
    name: '抢龙',
    label: '抢龙',
    desc: '你亲手最后一击抢下纳什男爵/峡谷先锋/小龙/远古巨龙（KillerName 为自己且 Stolen=True）',
    defaultScope: 'self',
    scopes: []
  }
]

function limitRuleDefs(defs, max) {
  const cap = max == null ? MAX_RULES : Math.max(0, Number(max) || 0)
  return (Array.isArray(defs) ? defs : []).slice(0, cap)
}

const ACTIVE_RULE_DEFS = limitRuleDefs(RULE_DEFS)
const RULE_IDS = ACTIVE_RULE_DEFS.map((r) => r.id)
const RULE_MAP = Object.fromEntries(ACTIVE_RULE_DEFS.map((r) => [r.id, r]))

const DEFAULT_ENABLED_RULE_IDS = new Set(['pentakill', 'death', 'steal'])
const DEFAULT_RULE_CONFIG = {}
for (const def of ACTIVE_RULE_DEFS) {
  DEFAULT_RULE_CONFIG[def.id] = {
    enabled: DEFAULT_ENABLED_RULE_IDS.has(def.id),
    preSeconds: null,
    postSeconds: null,
    scope: def.defaultScope
  }
}

const DEFAULT_SETTINGS = {
  enabled: true,
  captureMode: 'auto',
  monitorIndex: 0,
  gameWindowExe: 'League of Legends.exe',
  windowTitleRegex: '',
  resolution: '1920x1080',
  width: 1920,
  height: 1080,
  fps: 60,
  ringSeconds: RING_SECONDS_DEFAULT,
  preSeconds: 15,
  postSeconds: 10,
  manualPreSeconds: 30,
  manualPostSeconds: 3,
  audioEnabled: true,
  ffmpegPath: '',
  stallTimeoutSec: 10,
  rules: DEFAULT_RULE_CONFIG
}

const RESOLUTION_PRESETS = {
  '1920x1080': { width: 1920, height: 1080, label: '1080p60（1920×1080）' },
  '1280x720': { width: 1280, height: 720, label: '720p60（1280×720）' }
}

function normalizeSeconds(value, fallback) {
  if (value == null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.round(Math.min(60, Math.max(0, n)) * 10) / 10
}

function cleanString(value, maxLen, fallback) {
  const s = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return s.slice(0, maxLen) || fallback
}

function normalizeRules(input) {
  const raw = input && typeof input === 'object' ? input : {}
  const out = {}
  for (const def of ACTIVE_RULE_DEFS) {
    const src = raw[def.id] && typeof raw[def.id] === 'object' ? raw[def.id] : {}
    const scopeValues = def.scopes.map((s) => s.value)
    const scope = scopeValues.length
      ? (scopeValues.includes(src.scope) ? src.scope : def.defaultScope)
      : def.defaultScope
    out[def.id] = {
      enabled: src.enabled !== false,
      preSeconds: src.preSeconds == null || src.preSeconds === '' ? null : normalizeSeconds(src.preSeconds, null),
      postSeconds: src.postSeconds == null || src.postSeconds === '' ? null : normalizeSeconds(src.postSeconds, null),
      scope
    }
  }
  return out
}

function normalizeSettings(input, baseSettings) {
  const base = baseSettings || DEFAULT_SETTINGS
  const src = input && typeof input === 'object' ? input : {}
  const resId = Object.prototype.hasOwnProperty.call(RESOLUTION_PRESETS, src.resolution)
    ? src.resolution
    : (Object.prototype.hasOwnProperty.call(RESOLUTION_PRESETS, `${src.width}x${src.height}`) ? `${src.width}x${src.height}` : (base.resolution || '1920x1080'))
  const res = RESOLUTION_PRESETS[resId]

  const mode = ['auto', 'gfxcapture', 'ddagrab'].includes(src.captureMode) ? src.captureMode : (base.captureMode || 'auto')

  let titleRegex = src.windowTitleRegex != null ? cleanString(src.windowTitleRegex, 200, '') : (base.windowTitleRegex || '')
  if (titleRegex) {
    try { new RegExp(titleRegex) } catch (_) { titleRegex = '' }
  }

  return {
    enabled: src.enabled != null ? !!src.enabled : (base.enabled !== false),
    captureMode: mode,
    monitorIndex: Math.round(Math.min(15, Math.max(0, Number(src.monitorIndex != null ? src.monitorIndex : base.monitorIndex) || 0))),
    gameWindowExe: cleanString(src.gameWindowExe != null ? src.gameWindowExe : base.gameWindowExe, 120, 'League of Legends.exe'),
    windowTitleRegex: titleRegex,
    resolution: resId,
    width: res.width,
    height: res.height,
    fps: 60,
    ringSeconds: Math.round(Math.min(180, Math.max(60, Number(src.ringSeconds != null ? src.ringSeconds : base.ringSeconds) || RING_SECONDS_DEFAULT))),
    preSeconds: normalizeSeconds(src.preSeconds, base.preSeconds),
    postSeconds: normalizeSeconds(src.postSeconds, base.postSeconds),
    manualPreSeconds: normalizeSeconds(src.manualPreSeconds, base.manualPreSeconds),
    manualPostSeconds: normalizeSeconds(src.manualPostSeconds, base.manualPostSeconds),
    audioEnabled: src.audioEnabled != null ? !!src.audioEnabled : (base.audioEnabled !== false),
    ffmpegPath: src.ffmpegPath != null ? cleanString(src.ffmpegPath, 260, '') : (base.ffmpegPath || ''),
    stallTimeoutSec: Math.round(Math.min(60, Math.max(5, Number(src.stallTimeoutSec != null ? src.stallTimeoutSec : base.stallTimeoutSec) || 10))),
    rules: normalizeRules(src.rules || base.rules)
  }
}

function getRuleWindowSeconds(settings, ruleId) {
  const rc = settings.rules && settings.rules[ruleId]
  return {
    preSeconds: rc && rc.preSeconds != null ? rc.preSeconds : settings.preSeconds,
    postSeconds: rc && rc.postSeconds != null ? rc.postSeconds : settings.postSeconds,
    scope: (rc && rc.scope) || (RULE_MAP[ruleId] ? RULE_MAP[ruleId].defaultScope : 'self'),
    enabled: rc ? rc.enabled !== false : true
  }
}

function getMaxWindowSpanSec(settings) {
  let maxSpan = (Number(settings.preSeconds) || 0) + (Number(settings.postSeconds) || 0)
  for (const id of RULE_IDS) {
    const rc = settings.rules && settings.rules[id]
    if (!rc || rc.enabled === false) continue
    const pre = rc.preSeconds != null ? rc.preSeconds : settings.preSeconds
    const post = rc.postSeconds != null ? rc.postSeconds : settings.postSeconds
    maxSpan = Math.max(maxSpan, pre + post)
  }
  const manualSpan = (Number(settings.manualPreSeconds) || 0) + (Number(settings.manualPostSeconds) || 0)
  maxSpan = Math.max(maxSpan, manualSpan)
  return Math.min(120, maxSpan)
}

module.exports = {
  SEGMENT_DURATION_SEC,
  RING_SECONDS_DEFAULT,
  MAX_RULES,
  RULE_DEFS,
  ACTIVE_RULE_DEFS,
  limitRuleDefs,
  RULE_IDS,
  RULE_MAP,
  DEFAULT_RULE_CONFIG,
  DEFAULT_SETTINGS,
  RESOLUTION_PRESETS,
  normalizeRules,
  normalizeSettings,
  getRuleWindowSeconds,
  getMaxWindowSpanSec
}
