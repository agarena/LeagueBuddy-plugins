'use strict'

// FFmpeg 能力探测与编码器链（NVENC -> AMF -> QSV -> x264 ultrafast）真实烟测。
// 所有烟测均输出到 -f null -，不写任何文件。

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { runProcess } = require('./util.cjs')

const ENCODER_DEFS = [
  {
    id: 'nvenc',
    label: 'NVENC（NVIDIA 硬件编码）',
    shortLabel: 'NVENC',
    codec: 'h264_nvenc',
    args: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'constqp', '-cq', '23', '-g', '120', '-bf', '0']
  },
  {
    id: 'amf',
    label: 'AMF（AMD 硬件编码）',
    shortLabel: 'AMF',
    codec: 'h264_amf',
    args: ['-c:v', 'h264_amf', '-usage', 'lowlatency', '-rc', 'cqp', '-qp_i', '23', '-qp_p', '23', '-g', '120', '-bf', '0']
  },
  {
    id: 'qsv',
    label: 'QSV（Intel 硬件编码）',
    shortLabel: 'QSV',
    codec: 'h264_qsv',
    args: ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '23', '-g', '120', '-bf', '0']
  },
  {
    id: 'x264',
    label: 'x264 ultrafast（CPU 回退）',
    shortLabel: 'x264 ultrafast',
    codec: 'libx264',
    args: ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '23', '-g', '120', '-sc_threshold', '0', '-bf', '0', '-threads', '4']
  }
]

const ENCODER_BY_ID = Object.fromEntries(ENCODER_DEFS.map((d) => [d.id, d]))

function resolveFfmpegPath({ pluginDir, settingsFfmpegPath }) {
  const custom = String(settingsFfmpegPath || '').trim()
  if (custom) {
    try {
      let p = path.resolve(custom)
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'ffmpeg.exe')
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return { path: p, source: 'settings' }
    } catch (_) {}
  }
  const bundled = path.join(pluginDir, 'bin', 'ffmpeg.exe')
  if (fs.existsSync(bundled)) return { path: bundled, source: 'bundled' }
  return { path: 'ffmpeg.exe', source: 'path' }
}

function containsName(text, name) {
  return new RegExp(`(^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`, 'm').test(text)
}

async function probeCapabilities(ffmpegPath, { env, cwd }) {
  const run = async (args) => {
    const r = await runProcess(ffmpegPath, ['-hide_banner', ...args], { env, cwd, timeoutMs: 15000 })
    return r.stdout + '\n' + r.stderr
  }
  // 串行执行轻量查询，避免 7 个 170MB 静态二进制并发冷启动导致磁盘与杀毒实时扫描争抢
  const ver = await run(['-version'])
  const filters = await run(['-filters'])
  const gfxHelp = await run(['-h', 'filter=gfxcapture'])
  const encoders = await run(['-encoders'])
  const protocols = await run(['-protocols'])
  const muxers = await run(['-muxers'])
  const demuxers = await run(['-demuxers'])
  const firstLine = (ver.split(/\r?\n/)[0] || '').trim()
  return {
    versionLine: firstLine,
    versionShort: (firstLine.match(/ffmpeg version (\S+)/) || [])[1] || firstLine,
    filters: {
      gfxcapture: containsName(filters, 'gfxcapture'),
      ddagrab: containsName(filters, 'ddagrab'),
      fps: containsName(filters, 'fps'),
      hwdownload: containsName(filters, 'hwdownload')
    },
    gfxcaptureDupFrames: /\bdup_frames\b/.test(gfxHelp),
    encoders: {
      h264_nvenc: containsName(encoders, 'h264_nvenc'),
      h264_amf: containsName(encoders, 'h264_amf'),
      h264_qsv: containsName(encoders, 'h264_qsv'),
      libx264: containsName(encoders, 'libx264'),
      aac: containsName(encoders, 'aac')
    },
    protocols: { tcp: containsName(protocols, 'tcp') },
    muxers: { segment: containsName(muxers, 'segment'), mpegts: containsName(muxers, 'mpegts'), mp4: containsName(muxers, 'mp4') },
    demuxers: { concat: containsName(demuxers, 'concat'), s16le: containsName(demuxers, 's16le') }
  }
}

async function smokeTestEncoder(ffmpegPath, def, { width, height, env, cwd }) {
  if (!ENCODER_BY_ID[def.id]) return { ok: false, reason: '未知编码器', ms: 0 }
  const t0 = Date.now()
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=60:d=0.4`,
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=0.4',
    '-vf', 'format=yuv420p',
    ...def.args,
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
    '-frames:v', '12',
    '-f', 'null', '-'
  ]
  const r = await runProcess(ffmpegPath, args, { env, cwd, timeoutMs: 10000 })
  const ms = Date.now() - t0
  return {
    ok: r.ok,
    ms,
    reason: r.ok ? '' : String(r.stderr || '').trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300)
  }
}

async function selectEncoder({ ffmpegPath, capabilities, width, height, env, cwd, excludeIds = new Set(), useCache }) {
  const excluded = excludeIds instanceof Set ? excludeIds : new Set(excludeIds || [])
  const tested = []

  // 若缓存里已有可用列表（且非空），优先采用并校验对应编码器编译存在
  if (useCache && Array.isArray(useCache.tested) && useCache.ffmpegPath === ffmpegPath) {
    const stillValid = useCache.tested
      .filter((t) => !excluded.has(t.id) && ENCODER_BY_ID[t.id])
      .map((t) => Object.assign({}, t))
    if (stillValid.some((t) => t.ok)) {
      const sel = stillValid.find((t) => t.ok && capabilities.encoders[ENCODER_BY_ID[t.id].codec]) || stillValid.find((t) => t.ok)
      if (sel && ENCODER_BY_ID[sel.id]) {
        return { selected: ENCODER_BY_ID[sel.id], tested: stillValid, fromCache: true }
      }
    }
  }

  let selected = null
  for (const def of ENCODER_DEFS) {
    const compiled = !!capabilities.encoders[def.codec]
    if (!compiled || excluded.has(def.id)) {
      tested.push({ id: def.id, label: def.label, codec: def.codec, compiled, ok: false, reason: excluded.has(def.id) ? '本次运行已拉黑' : '二进制未编译该编码器', ms: 0 })
      continue
    }
    const s = await smokeTestEncoder(ffmpegPath, def, { width, height, env, cwd })
    tested.push({ id: def.id, label: def.label, codec: def.codec, compiled: true, ok: s.ok, reason: s.reason, ms: s.ms })
    if (s.ok && !selected) selected = def
  }

  // 理论保底：若全部烟测未过（例如沙箱限制测试输入），但二进制有 libx264，仍保留 libx264 参数作为最后尝试
  if (!selected && capabilities.encoders.libx264 && !excluded.has('x264')) {
    selected = ENCODER_BY_ID.x264
  }
  if (!selected) selected = ENCODER_BY_ID.x264
  return { selected, tested, fromCache: false }
}

function getDefaultStartTimeMs(pid) {
  // 仅用于 GUARD 防 PID 复用近似校验；C# 端允许 ±5s 误差
  return Date.now()
}

module.exports = {
  ENCODER_DEFS,
  ENCODER_BY_ID,
  resolveFfmpegPath,
  probeCapabilities,
  smokeTestEncoder,
  selectEncoder
}
