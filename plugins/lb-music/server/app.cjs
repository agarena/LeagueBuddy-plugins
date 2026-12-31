'use strict';

/**
 * 音乐播放器插件本地 HTTP 服务（仅监听 127.0.0.1 随机端口）。
 * 所有 /api/* 请求必须带 token（?token= 或 X-LB-Token），并处理 CORS 预检。
 * 业务路由来自 mineradio-core.cjs（原版 Mineradio server.js 裁剪）；
 * /api/lb/* 为插件宿主桥接（localStorage 存储、登录窗口、歌词缓存、FX 自动保存）。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config.cjs');
const libraryApi = require('./library-api.cjs');
const bundledContent = require('./bundled-content.cjs');
const localMusic = require('./local-music.cjs');
const { serveFileWithRange, audioContentTypeForExt } = require('./media.cjs');
const {
  UA,
  ensureDir,
  writeFileAtomic,
  readJsonFile,
  fetchWithTimeout,
  readStreamChunkWithTimeout,
  isAllowedProxyUrl,
  normalizeCookieHeader,
  parseCookieString,
} = require('./util.cjs');

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const QQ_LOGIN_COOKIE_PRIORITY = [
  'uin', 'qqmusic_uin', 'wxuin', 'login_type', 'qm_keyst', 'qqmusic_key', 'p_skey', 'skey',
  'psrf_qqopenid', 'psrf_qqunionid', 'psrf_qqaccess_token', 'psrf_qqrefresh_token',
  'wxopenid', 'wxunionid', 'wxrefresh_token', 'wxskey', 'p_uin', 'ptcz', 'RK',
];

function corsHeaders(extra) {
  return Object.assign(
    {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type, x-lb-token, range',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Max-Age': '600',
    },
    extra || {}
  );
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(data == null ? null : data), 'utf8');
  res.writeHead(
    status,
    corsHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
  );
  res.end(body);
}

function sendError(res, status, message, code, extra) {
  sendJson(res, status, Object.assign({ error: message || '请求失败', code: code || undefined }, extra || {}));
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > (maxBytes || MAX_BODY_BYTES)) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413, code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch (_) {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

function isQQCookieDomain(domain) {
  const normalized = String(domain || '').replace(/^\./, '').toLowerCase();
  return normalized === 'qq.com' || normalized.endsWith('.qq.com');
}

function qqCookieCandidateScore(cookie) {
  const domain = String((cookie && cookie.domain) || '').replace(/^\./, '').toLowerCase();
  const pathName = String((cookie && cookie.path) || '/');
  let score = 0;
  if (domain === 'y.qq.com' || domain.endsWith('.y.qq.com')) score += 400;
  else if (domain === 'qqmusic.qq.com' || domain.endsWith('.qqmusic.qq.com')) score += 360;
  else if (domain === 'qq.com') score += 240;
  else if (domain.endsWith('.qq.com')) score += 160;
  if (pathName === '/') score += 40;
  if (cookie && cookie.secure) score += 10;
  return score;
}

function buildQQCookieHeaderFromCookies(cookies) {
  const picked = new Map();
  const nowSeconds = Date.now() / 1000;
  (cookies || []).forEach((cookie) => {
    if (!cookie || !cookie.name || !isQQCookieDomain(cookie.domain)) return;
    const expires = Number(cookie.expirationDate);
    if (Number.isFinite(expires) && expires > 0 && expires <= nowSeconds) return;
    const score = qqCookieCandidateScore(cookie);
    const previous = picked.get(cookie.name);
    if (!previous || score > previous.score) {
      picked.set(cookie.name, { value: cookie.value || '', score });
    }
  });
  const ordered = [];
  QQ_LOGIN_COOKIE_PRIORITY.forEach((name) => {
    if (picked.has(name)) {
      ordered.push([name, picked.get(name).value]);
      picked.delete(name);
    }
  });
  picked.forEach((entry, name) => ordered.push([name, entry.value]));
  return ordered
    .filter(([name, value]) => name && value != null && String(value) !== '')
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

function extractNeteaseCookieHeader(result) {
  let cookieHeader = '';
  if (result && result.cookieString) cookieHeader = normalizeCookieHeader(result.cookieString);
  if (!cookieHeader && result && Array.isArray(result.cookies) && result.cookies.length) {
    cookieHeader = result.cookies
      .filter((c) => c && c.name && c.value && /(^|\.)163\.com$/i.test(String(c.domain || '').replace(/^\./, '')))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
  return cookieHeader;
}

function parsePlainObject(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function findStorageEntryValue(body, targetKey) {
  if (!body || typeof body !== 'object') return undefined;
  if (body.key === targetKey) return body.value;
  for (const list of [body.items, body.entries]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object' && item.key === targetKey) return item.value;
    }
  }
  for (const map of [body.data, body.values]) {
    if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, targetKey)) return map[targetKey];
  }
  return undefined;
}

function createService({ dataDir, cacheDir, pluginDir, hostRequest, log, api }) {
  const logger = log || (() => {});
  ensureDir(dataDir);
  ensureDir(cacheDir);
  ensureDir(config.paths.cookiesDir);
  ensureDir(config.paths.lyricsCacheDir);
  ensureDir(config.paths.imagesCacheDir);
  ensureDir(config.paths.neteaseTmpDir);
  ensureDir(config.paths.localMusicDir);
  config.ensureLocalMusicGuide();
  ensureDir(config.paths.mvDir);
  ensureDir(config.paths.downloadsDir);
  ensureDir(config.paths.audioCacheDir);
  const anonToken = path.join(config.paths.neteaseTmpDir, 'anonymous_token');
  try {
    if (!fs.existsSync(anonToken)) fs.writeFileSync(anonToken, '', 'utf8');
  } catch (_) {}
  try { bundledContent.seedBundledContent(); } catch (_) {}

  const core = require('./mineradio-core.cjs');
  const bridge = require('./lb-bridge.cjs');
  core.setHostRequest(hostRequest);
  config.setEventSink((channel, payload) => broadcast(channel, payload));

  const token = crypto.randomBytes(24).toString('hex');
  let uiEventSink = () => {};

  function broadcast(channel, payload) {
    try {
      uiEventSink(channel, payload);
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // 对局事件自动音乐控制（宿主规则调用 capability.*，本插件只下发命令给前端执行）
  // 前端命令契约：ui-event channel = 'in-game.music'，payload 见 buildEventMusicCommand
  // BGM 文件约定：local-music/BGM/五杀-RISE高潮.mp3、local-music/BGM/阵亡-一剪梅雪花飘飘.mp3
  // -------------------------------------------------------------------------
  const EVENT_BGM_DIR = 'BGM';
  const EVENT_BGM_CLIPS = {
    multikill: { preferred: '五杀-RISE高潮.mp3', prefixes: ['五杀'], keywords: ['五杀', 'RISE'] },
    death: { preferred: '阵亡-一剪梅雪花飘飘.mp3', prefixes: ['阵亡'], keywords: ['阵亡', '一剪梅'] },
  };
  const inGameMusic = {
    dead: false,
    gameId: '',
    deadSinceGameTime: null,
    aliveSinceGameTime: null,
    respawnRemaining: null,
    respawnAt: null,
    deadUntil: 0,
    deadTimer: null,
    deathBgmActive: false,
    deathBgmTimer: null,
    eventBgmActive: false,
    commandSeq: 0,
    policy: { ruleId: 'lb-music:in-game-music', pauseInGame: true, ruleEnabled: true },
  };

  // 对局内普通音乐策略来自插件自己的设置（data/storage.json 的 lb-event-music:settings），
  // 固定 ruleId 且规则视为启用；背景页按 ruleEnabled===true && pauseInGame===false 才继续播放普通音乐。
  function currentEventMusicPolicy() {
    const settings = bridge.getEventMusicSettings();
    return {
      ruleId: 'lb-music:in-game-music',
      pauseInGame: settings.pauseInGame !== false,
      ruleEnabled: true,
    };
  }

  function broadcastEventMusicPolicy() {
    const policy = currentEventMusicPolicy();
    inGameMusic.policy = policy;
    return buildEventMusicCommand('in-game-policy', policy);
  }

  function getEventMusicSettings() {
    const settings = bridge.getEventMusicSettings();
    return { ok: true, pauseInGame: settings.pauseInGame !== false };
  }

  function setEventMusicSettings(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    if (typeof p.pauseInGame !== 'boolean') {
      const err = new Error('pauseInGame 必须是布尔值');
      err.code = 'INVALID_PARAMS';
      throw err;
    }
    const saved = bridge.setEventMusicSettings({ pauseInGame: p.pauseInGame });
    broadcastEventMusicPolicy();
    return { ok: true, pauseInGame: saved.pauseInGame !== false };
  }

  // 启动后把旧版规则里残留的 clip/loop/restore 参数规整为 { volume, bgmFile }
  const LEGACY_RULE_DEFAULT_VOLUME = { 'multikill-play': 85, 'death-play': 80 };

  function normalizeLegacyRuleParams(rule, defaultVolume) {
    const params = rule && rule.params && typeof rule.params === 'object' && !Array.isArray(rule.params)
      ? rule.params
      : {};
    const hasExtra = Object.keys(params).some((k) => k !== 'volume' && k !== 'bgmFile');
    if (!hasExtra) return null;
    return {
      volume: clampVolume(params.volume, defaultVolume),
      bgmFile: typeof params.bgmFile === 'string' ? params.bgmFile : '',
    };
  }

  async function cleanupLegacyRuleParams() {
    if (typeof hostRequest !== 'function') return;
    try {
      const res = await hostRequest('events.rules.list', {});
      const rules = res && Array.isArray(res.rules) ? res.rules : [];
      for (const rule of rules) {
        if (!rule || typeof rule.id !== 'string') continue;
        const id = rule.id;
        const suffix = id === 'lb-music:multikill-play' || id.endsWith(':multikill-play')
          ? 'multikill-play'
          : (id === 'lb-music:death-play' || id.endsWith(':death-play') ? 'death-play' : '');
        if (!suffix) continue;
        const params = normalizeLegacyRuleParams(rule, LEGACY_RULE_DEFAULT_VOLUME[suffix]);
        if (!params) continue;
        try {
          await hostRequest('events.rules.update', { id, params });
        } catch (err) {
          logger('warn', '[event-music] 清理旧规则参数失败（' + id + '）：' + ((err && err.message) || err));
        }
      }
    } catch (err) {
      logger('warn', '[event-music] 读取规则失败（旧参数清理跳过）：' + ((err && err.message) || err));
    }
  }

  async function syncInGameRules() {
    broadcastEventMusicPolicy();
    await cleanupLegacyRuleParams();
  }

  function normalizeBgmClip(value) {
    const key = String(value == null ? '' : value).trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(EVENT_BGM_CLIPS, key) ? key : '';
  }

  // 扫描 BGM 目录：用户目录优先，内置目录其次；同名文件以用户目录为准
  function listEventBgmFiles() {
    const exts = localMusic.AUDIO_EXTS;
    const dirs = [
      { dir: path.join(config.paths.localMusicDir, EVENT_BGM_DIR), source: 'user' },
      { dir: path.join(config.paths.pluginDir, 'bundled', 'local-music', EVENT_BGM_DIR), source: 'bundled' },
    ];
    const seen = new Set();
    const files = [];
    for (const item of dirs) {
      let entries = [];
      try { entries = fs.readdirSync(item.dir, { withFileTypes: true }); } catch (_) { continue; }
      const names = entries
        .filter((e) => e.isFile() && !e.isSymbolicLink() && exts.includes(path.extname(e.name).slice(1).toLowerCase()))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
      for (const name of names) {
        if (seen.has(name)) continue;
        seen.add(name);
        files.push({ file: name, source: item.source, full: path.join(item.dir, name) });
      }
    }
    return files;
  }

  function pickDefaultBgmFile(files, clip) {
    const spec = EVENT_BGM_CLIPS[clip];
    if (!spec) return '';
    const names = files.map((f) => f.file);
    let picked = names.find((f) => f === spec.preferred) || '';
    if (!picked) picked = names.find((f) => spec.prefixes.some((p) => f.startsWith(p))) || '';
    if (!picked) picked = names.find((f) => spec.keywords.some((k) => f.includes(k))) || '';
    return picked;
  }

  function resolveEventBgmFile(clip, fileName) {
    const key = normalizeBgmClip(clip);
    if (!key) return null;
    const files = listEventBgmFiles();
    const wanted = typeof fileName === 'string' ? fileName : '';
    let chosen = '';
    if (wanted && files.some((f) => f.file === wanted)) chosen = wanted;
    if (!chosen) chosen = pickDefaultBgmFile(files, key);
    if (!chosen) return null;
    const found = files.find((f) => f.file === chosen);
    if (!found) return null;
    return { full: found.full, file: found.file, source: found.source, clip: key };
  }

  function getEventBgmInfo() {
    const files = listEventBgmFiles();
    return {
      ok: true,
      files: files.map((f) => ({ file: f.file, source: f.source })),
      defaults: {
        multikill: pickDefaultBgmFile(files, 'multikill') || null,
        death: pickDefaultBgmFile(files, 'death') || null,
      },
    };
  }

  function eventBgmUrl(clip, file) {
    const addr = server && typeof server.address === 'function' ? server.address() : null;
    const port = addr && addr.port ? addr.port : 0;
    const base = port ? 'http://127.0.0.1:' + port : '';
    let url = base + '/api/event-bgm/audio?clip=' + encodeURIComponent(clip);
    if (file) url += '&file=' + encodeURIComponent(file);
    url += '&token=' + encodeURIComponent(token);
    return url;
  }

  function clearDeadTimer() {
    if (inGameMusic.deadTimer) {
      clearTimeout(inGameMusic.deadTimer);
      inGameMusic.deadTimer = null;
    }
  }

  function clearDeathBgmTimer() {
    if (inGameMusic.deathBgmTimer) {
      clearTimeout(inGameMusic.deathBgmTimer);
      inGameMusic.deathBgmTimer = null;
    }
  }

  function resetInGameMusicState() {
    clearDeadTimer();
    clearDeathBgmTimer();
    inGameMusic.dead = false;
    inGameMusic.gameId = '';
    inGameMusic.deadSinceGameTime = null;
    inGameMusic.aliveSinceGameTime = null;
    inGameMusic.respawnRemaining = null;
    inGameMusic.respawnAt = null;
    inGameMusic.deadUntil = 0;
    inGameMusic.deathBgmActive = false;
    inGameMusic.eventBgmActive = false;
  }

  // 阵亡 BGM 兜底：复活时间 + 1500ms 仍未收到 respawn 就自动恢复
  function scheduleDeathBgmFallback(respawnAt, respawnRemaining) {
    clearDeathBgmTimer();
    let at = Number.isFinite(respawnAt) && respawnAt > 0 ? respawnAt : null;
    if (at == null && Number.isFinite(respawnRemaining) && respawnRemaining >= 0) {
      at = Date.now() + Math.round(respawnRemaining * 1000);
    }
    if (at == null) return;
    const delay = Math.max(0, at - Date.now()) + 1500;
    inGameMusic.deathBgmTimer = setTimeout(() => {
      inGameMusic.deathBgmTimer = null;
      if (!inGameMusic.deathBgmActive) return;
      stopEventBgmAndResume(null, false);
    }, Math.min(delay, 30 * 60 * 1000));
    if (inGameMusic.deathBgmTimer.unref) inGameMusic.deathBgmTimer.unref();
  }

  // 停止事件 BGM 并恢复普通音乐；force=true 时即使没有记录激活也发送 resume
  function stopEventBgmAndResume(meta, force) {
    clearDeathBgmTimer();
    const wasActive = inGameMusic.deathBgmActive || inGameMusic.eventBgmActive;
    inGameMusic.deathBgmActive = false;
    inGameMusic.eventBgmActive = false;
    if (!wasActive && !force) return null;
    return buildEventMusicCommand('resume', Object.assign({}, meta || {}, {
      clip: 'death',
      restore: true,
      mode: 'restore',
    }));
  }

  function scheduleDeadAutoClear(atMs) {
    clearDeadTimer();
    if (!Number.isFinite(atMs) || atMs <= 0) return;
    const delay = Math.max(0, atMs - Date.now()) + 2000;
    inGameMusic.deadTimer = setTimeout(() => {
      inGameMusic.deadTimer = null;
      inGameMusic.dead = false;
    }, Math.min(delay, 30 * 60 * 1000));
    if (inGameMusic.deadTimer.unref) inGameMusic.deadTimer.unref();
  }

  function eventPlayerIsSelf(event) {
    return !!(event && event.player && event.player.isSelf === true);
  }

  function eventHasNonSelfPlayer(event) {
    return !!(event && event.player && event.player.isSelf !== true);
  }

  function applyInGameEvent(event) {
    if (!event || typeof event !== 'object') return;
    const type = String(event.type || '');
    const gameId = typeof event.gameId === 'string' ? event.gameId : '';
    if (type === 'game.started' || type === 'game.ended') {
      resetInGameMusicState();
      if (type === 'game.started' && gameId) inGameMusic.gameId = gameId;
      return;
    }
    if (gameId && inGameMusic.gameId && gameId !== inGameMusic.gameId) {
      resetInGameMusicState();
    }
    if (gameId) inGameMusic.gameId = gameId;
    const gtRaw = Number(event.gameTime);
    const gt = Number.isFinite(gtRaw) ? gtRaw : null;
    if (type === 'player.death' && eventPlayerIsSelf(event)) {
      const now = Date.now();
      inGameMusic.dead = true;
      inGameMusic.deadSinceGameTime = gt;
      inGameMusic.aliveSinceGameTime = null;
      const remRaw = Number(event.respawnRemaining);
      const remaining = Number.isFinite(remRaw) && remRaw >= 0 ? remRaw : null;
      const atRaw = Number(event.respawnAt);
      const respawnAt = Number.isFinite(atRaw) && atRaw > 0
        ? atRaw
        : (remaining != null ? now + Math.round(remaining * 1000) : null);
      inGameMusic.respawnRemaining = remaining;
      inGameMusic.respawnAt = respawnAt;
      inGameMusic.deadUntil = respawnAt || 0;
      scheduleDeadAutoClear(respawnAt || 0);
      return;
    }
    if (type === 'player.respawn' && eventPlayerIsSelf(event)) {
      inGameMusic.dead = false;
      inGameMusic.aliveSinceGameTime = gt != null ? gt : null;
      if (gt == null) inGameMusic.deadSinceGameTime = null;
      inGameMusic.deadUntil = 0;
      clearDeadTimer();
    }
  }

  function isEventDuringDeath(event) {
    if (!event || typeof event !== 'object') return false;
    const gameId = typeof event.gameId === 'string' ? event.gameId : '';
    if (inGameMusic.gameId && gameId && gameId !== inGameMusic.gameId) return false;
    const gtRaw = Number(event.gameTime);
    const gt = Number.isFinite(gtRaw) ? gtRaw : null;
    if (inGameMusic.deadSinceGameTime != null && gt != null) {
      if (gt >= inGameMusic.deadSinceGameTime && (inGameMusic.aliveSinceGameTime == null || gt < inGameMusic.aliveSinceGameTime)) {
        return true;
      }
      if (gt < inGameMusic.deadSinceGameTime) return false;
    }
    if (inGameMusic.dead) {
      if (inGameMusic.deadUntil && Date.now() > inGameMusic.deadUntil + 2000) {
        inGameMusic.dead = false;
        return false;
      }
      return true;
    }
    return false;
  }

  function clampVolume(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function capabilityEventMeta(event, ruleId) {
    const ev = event && typeof event === 'object' ? event : {};
    return {
      ruleId: String(ruleId || ''),
      eventType: String(ev.type || ''),
      eventId: ev.eventId == null ? null : ev.eventId,
      gameId: typeof ev.gameId === 'string' ? ev.gameId : '',
    };
  }

  function buildEventMusicCommand(action, extra) {
    const e = extra && typeof extra === 'object' ? extra : {};
    inGameMusic.commandSeq += 1;
    const cmd = {
      id: 'music-cmd-' + Date.now() + '-' + inGameMusic.commandSeq,
      action: String(action),
      ruleId: e.ruleId || '',
      eventType: e.eventType || '',
      eventId: e.eventId == null ? null : e.eventId,
      gameId: e.gameId || '',
      clip: e.clip || null,
      url: e.url || null,
      file: e.file || null,
      volume: clampVolume(e.volume, 80),
      loop: e.loop === true,
      restore: e.restore === true,
      durationMs: Number.isFinite(e.durationMs) ? Math.max(0, Math.round(e.durationMs)) : null,
      respawnRemaining: Number.isFinite(e.respawnRemaining) ? e.respawnRemaining : null,
      respawnAt: Number.isFinite(e.respawnAt) ? e.respawnAt : null,
      mode: e.mode || null,
      at: Date.now(),
    };
    if (action === 'in-game-policy') {
      cmd.pauseInGame = e.pauseInGame !== false;
      cmd.ruleEnabled = e.ruleEnabled === true;
    } else if (action === 'toggle-normal') {
      cmd.trigger = e.trigger || 'shortcut';
    }
    broadcast('in-game.music', cmd);
    return cmd;
  }

  function skipCapability(code, message) {
    return { ok: true, skipped: code, message };
  }

  async function handleEventCapability(id, payload) {
    const capId = String(id == null ? '' : id).trim();
    const p = payload && typeof payload === 'object' ? payload : {};
    const event = p.event && typeof p.event === 'object' ? p.event : null;
    const params = p.params && typeof p.params === 'object' ? p.params : {};
    const ruleId = String(p.ruleId || '');
    try {
      if (event) applyInGameEvent(event);
      const meta = capabilityEventMeta(event, ruleId);

      if (capId === 'music.in-game-policy') {
        // 旧能力保留兼容：策略只来自插件自己的设置
        const cmd = broadcastEventMusicPolicy();
        return {
          ok: true,
          message: cmd.pauseInGame ? '已同步对局内暂停音乐策略' : '已同步对局内继续播放策略',
        };
      }

      if (capId === 'music.toggle') {
        if (String(p.trigger || '') !== 'shortcut') {
          return { ok: false, message: 'music.toggle 仅支持快捷键触发' };
        }
        buildEventMusicCommand('toggle-normal', Object.assign({}, meta, { trigger: 'shortcut' }));
        return { ok: true, message: '已发送切换指令' };
      }

      if (capId === 'music-next') {
        if (eventHasNonSelfPlayer(event)) return skipCapability('not-self', '非本人事件，已跳过');
        buildEventMusicCommand('next', Object.assign({}, meta, { volume: params.volume }));
        return { ok: true, message: '已下发切歌命令' };
      }

      if (capId === 'music-stop') {
        if (eventHasNonSelfPlayer(event)) return skipCapability('not-self', '非本人事件，已跳过');
        const modeRaw = String(params.mode || 'pause').trim().toLowerCase();
        const mode = modeRaw === 'stop' ? 'stop' : (modeRaw === 'restore' ? 'restore' : 'pause');
        if (mode === 'restore') {
          stopEventBgmAndResume(meta, true);
          return { ok: true, message: '已下发停止阵亡 BGM 并恢复播放命令' };
        }
        buildEventMusicCommand(mode === 'stop' ? 'stop' : 'pause', Object.assign({}, meta, {
          mode, volume: params.volume,
        }));
        return { ok: true, message: mode === 'stop' ? '已下发停止播放命令' : '已下发暂停播放命令' };
      }

      if (capId === 'music-play') {
        // 只处理本人事件；clip 由事件类型决定，忽略旧参数 params.clip
        if (!event || !event.player || event.player.isSelf !== true) {
          return skipCapability('not-self', '非本人事件，已跳过');
        }
        const et = meta.eventType;
        let clip = '';
        if (et === 'game.multikill') clip = 'multikill';
        else if (et === 'player.death') clip = 'death';
        if (!clip) {
          return { ok: false, message: 'music-play 仅支持五杀或阵亡事件' };
        }
        if (clip === 'multikill' && isEventDuringDeath(event)) {
          return skipCapability('self-dead', '阵亡中，跳过五杀 BGM');
        }
        const wantedFile = typeof params.bgmFile === 'string' ? params.bgmFile : '';
        const resolved = resolveEventBgmFile(clip, wantedFile);
        if (!resolved) {
          const spec = EVENT_BGM_CLIPS[clip];
          return { ok: false, message: '未找到 BGM 文件：' + (wantedFile || spec.preferred) };
        }
        const volume = clampVolume(params.volume, clip === 'death' ? 80 : 85);
        const loop = clip === 'death';
        const restore = true;
        let durationMs = null;
        let respawnRemaining = null;
        let respawnAt = null;
        if (clip === 'death') {
          const remRaw = Number(event && event.respawnRemaining);
          respawnRemaining = Number.isFinite(remRaw) && remRaw >= 0 ? remRaw : inGameMusic.respawnRemaining;
          const atRaw = Number(event && event.respawnAt);
          respawnAt = Number.isFinite(atRaw) && atRaw > 0 ? atRaw : inGameMusic.respawnAt;
          if (respawnRemaining != null) durationMs = Math.round(respawnRemaining * 1000);
          else if (respawnAt != null) durationMs = Math.max(0, respawnAt - Date.now());
        }
        buildEventMusicCommand('play-bgm', Object.assign({}, meta, {
          clip,
          url: eventBgmUrl(clip, resolved.file),
          file: resolved.file,
          volume,
          loop,
          restore,
          durationMs,
          respawnRemaining,
          respawnAt,
          mode: 'play',
        }));
        inGameMusic.eventBgmActive = true;
        if (clip === 'death') {
          inGameMusic.deathBgmActive = true;
          scheduleDeathBgmFallback(respawnAt, respawnRemaining);
        }
        return { ok: true, message: clip === 'death' ? '已下发阵亡 BGM 播放命令' : '已下发五杀 BGM 播放命令' };
      }

      return { ok: false, message: '未知能力: ' + capId };
    } catch (err) {
      logger('error', '[event-music] capability failed: ' + (err && err.stack ? err.stack : err));
      return { ok: false, message: (err && err.message) || '音乐控制失败' };
    }
  }

  function handleHostEvent(name, payload) {
    const type = String(name || '');
    // 宿主规则变化不再影响本插件的对局音乐策略
    if (type === 'events.rules.changed') return;
    if (type !== 'game.multikill' && type !== 'player.death' && type !== 'player.respawn' && type !== 'game.started' && type !== 'game.ended') {
      return;
    }
    const event = payload && typeof payload === 'object' ? payload : null;
    if (!event) return;
    const evt = event.type ? event : Object.assign({ type }, event);
    if (type === 'game.ended') {
      stopEventBgmAndResume(capabilityEventMeta(evt, ''), true);
      applyInGameEvent(evt);
      return;
    }
    applyInGameEvent(evt);
    if (type === 'game.started') {
      // 双保险：进入对局时再广播一次当前策略
      try { broadcastEventMusicPolicy(); } catch (_) {}
      return;
    }
    if (type === 'player.respawn' && eventPlayerIsSelf(evt)) {
      stopEventBgmAndResume(capabilityEventMeta(evt, ''), false);
    }
  }

  // -------------------------------------------------------------------------
  // 登录窗口流程（宿主 auth.openWindow 可能耗时数分钟，而 SDK backend.call 超时 15 秒：
  // 流程在后台继续，等待 LOGIN_WAIT_MS 未完成先返回 { started:true, pending:true }，
  // 完成后通过 ui-event 'auth.login' / 'auth.changed' 通知界面，界面另有状态轮询兜底）
  // -------------------------------------------------------------------------
  const loginFlows = { netease: null, qq: null };
  const LOGIN_WAIT_MS = Math.max(200, Number(process.env.LB_PLUGIN_LOGIN_WAIT_MS) || 8000);
  const LOGIN_SYNC_WAIT_MS = Math.max(1000, Number(process.env.LB_PLUGIN_LOGIN_SYNC_WAIT_MS) || 200000);

  function sanitizeFlow(flow) {
    if (!flow) return null;
    const out = {
      provider: flow.provider,
      pending: flow.pending,
      ok: flow.ok,
      startedAt: flow.startedAt,
      error: flow.error || null,
    };
    if (flow.ok && flow.info && flow.info.cookie) out.cookie = flow.info.cookie;
    if (flow.ok && flow.info && flow.info.info) out.info = flow.info.info;
    return out;
  }

  function startLoginFlow(provider, fn) {
    const flow = { provider, startedAt: Date.now(), pending: true, ok: null, info: null, error: null, done: null, settled: null };
    loginFlows[provider] = flow;
    const done = Promise.resolve()
      .then(fn)
      .then(
        (result) => {
          flow.pending = false;
          flow.ok = true;
          flow.info = result;
          const info = result && result.info ? result.info : result;
          broadcast('auth.login', { provider, ok: true, info, cookie: result && result.cookie });
          broadcast('auth.changed', { provider, info });
          return result;
        },
        (err) => {
          flow.pending = false;
          flow.ok = false;
          flow.error = { message: (err && err.message) || '登录失败', code: (err && err.code) || 'LOGIN_FAILED' };
          broadcast('auth.login', { provider, ok: false, error: flow.error });
          throw err;
        }
      );
    flow.done = done;
    flow.settled = done.then(
      () => {},
      () => {}
    );
    return flow;
  }

  function waitLoginFlow(flow, waitMs) {
    return new Promise((resolve, reject) => {
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        resolve({ started: true, pending: true, provider: flow.provider, startedAt: flow.startedAt });
      }, waitMs == null ? LOGIN_WAIT_MS : waitMs);
      flow.done.then(
        (result) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          resolve(Object.assign({ started: true, pending: false }, result));
        },
        (err) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  async function loginNeteaseWithHostWindowImpl() {
    if (typeof hostRequest !== 'function') {
      const err = new Error('宿主未提供登录窗口能力（auth.openWindow）');
      err.code = 'AUTH_WINDOW_UNAVAILABLE';
      throw err;
    }
    const result = await hostRequest('auth.openWindow', {
      id: 'netease',
      mode: 'netease',
      url: 'https://music.163.com/#/login',
      cookieNames: ['MUSIC_U'],
      timeoutMs: 180000,
    });
    const cookieHeader = extractNeteaseCookieHeader(result);
    const obj = parseCookieString(cookieHeader);
    if (!obj.MUSIC_U) {
      const err = new Error('登录窗口未返回 MUSIC_U cookie');
      err.code = 'INVALID_NETEASE_COOKIE';
      throw err;
    }
    const info = await core.saveNeteaseCookieInput(cookieHeader);
    return { ok: true, provider: 'netease', cookie: cookieHeader, info };
  }

  async function loginQQWithHostWindowImpl() {
    if (typeof hostRequest !== 'function') {
      const err = new Error('宿主未提供登录窗口能力（auth.openWindow）');
      err.code = 'AUTH_WINDOW_UNAVAILABLE';
      throw err;
    }
    let result;
    try {
      result = await hostRequest('auth.openWindow', {
        id: 'qq',
        mode: 'qqmusic',
        url: 'https://y.qq.com/n/ryqq/profile',
        cookieNames: ['uin', 'qm_keyst'],
        timeoutMs: 180000,
      });
    } catch (e) {
      const err = new Error(e && e.message ? e.message : '打开 QQ 音乐登录窗口失败');
      err.code = (e && e.code) || 'AUTH_WINDOW_FAILED';
      throw err;
    }
    let cookieHeader = '';
    if (result && result.cookieString) cookieHeader = normalizeCookieHeader(result.cookieString);
    if (!cookieHeader && result && Array.isArray(result.cookies) && result.cookies.length) {
      cookieHeader = buildQQCookieHeaderFromCookies(result.cookies);
    }
    if (!cookieHeader) {
      const err = new Error('登录窗口未返回有效 cookie');
      err.code = 'INVALID_QQ_COOKIE';
      throw err;
    }
    const info = await core.saveQQCookieInput(cookieHeader);
    return { ok: true, provider: 'qq', cookie: cookieHeader, info };
  }

  function loginQqWindow(waitMs) {
    const existing = loginFlows.qq;
    const wait = waitMs == null ? LOGIN_WAIT_MS : waitMs;
    if (existing && existing.pending) return waitLoginFlow(existing, wait);
    return waitLoginFlow(startLoginFlow('qq', () => loginQQWithHostWindowImpl()), wait);
  }

  function loginNeteaseWindow(waitMs) {
    const existing = loginFlows.netease;
    const wait = waitMs == null ? LOGIN_WAIT_MS : waitMs;
    if (existing && existing.pending) return waitLoginFlow(existing, wait);
    return waitLoginFlow(startLoginFlow('netease', () => loginNeteaseWithHostWindowImpl()), wait);
  }

  function loginState() {
    return { netease: sanitizeFlow(loginFlows.netease), qq: sanitizeFlow(loginFlows.qq), qishui: null };
  }

  async function openAuthProvider(provider, opts) {
    opts = opts || {};
    const waitMs = opts.async === true ? LOGIN_WAIT_MS : LOGIN_SYNC_WAIT_MS;
    if (provider === 'netease') return loginNeteaseWindow(waitMs);
    if (provider === 'qq') return loginQqWindow(waitMs);
    if (provider === 'qishui') {
      const qr = await core.createQishuiQrPayload();
      return { ok: true, provider: 'qishui', mode: 'qr', ...qr };
    }
    throw Object.assign(new Error('未知登录平台：' + provider), { code: 'UNKNOWN_PROVIDER', statusCode: 400 });
  }

  async function clearAuthProvider(provider) {
    let result;
    if (provider === 'netease') result = await core.logoutNetease();
    else if (provider === 'qq') result = core.logoutQq();
    else if (provider === 'qishui') result = await core.logoutQishui();
    else throw Object.assign(new Error('未知登录平台：' + provider), { code: 'UNKNOWN_PROVIDER', statusCode: 400 });
    if (typeof hostRequest === 'function') {
      try {
        await hostRequest('auth.clear', { id: provider });
      } catch (_) {}
    }
    broadcast('auth.changed', { provider, info: { loggedIn: false } });
    return Object.assign({ ok: true, provider }, result || {});
  }

  async function authStatus() {
    return core.getAuthStatus();
  }

  // -------------------------------------------------------------------------
  // 三入口播放状态镜像（前端 ui/lb/surface-sync.js 使用；不参与业务逻辑）
  // -------------------------------------------------------------------------
  const PANEL_LEASE_MS = 4500;
  const player = {
    track: null,
    isPlaying: false,
    positionMs: 0,
    durationMs: 0,
    volume: 0.8,
    muted: false,
    queue: [],
    queueIndex: -1,
    playMode: 'list',
    owner: 'widget',
    ownerClientId: '',
    leaseAt: 0,
    updatedAt: Date.now(),
  };

  // 真实音频分析（analysis-bridge.js 通过本地 HTTP 上报，轻量背景通过 SSE/轮询读取）
  let lastAnalysis = null;
  const analysisClients = new Set();

  let playerCommandSeq = 0;

  // 界面命令广播：播放列表面板等非 owner 界面通过它请求当前 owner（widget / 主面板）执行动作
  function buildPlayerCommand(action, extra) {
    playerCommandSeq += 1;
    const cmd = {
      id: 'player-cmd-' + Date.now() + '-' + playerCommandSeq,
      action: String(action || ''),
      at: Date.now(),
    };
    const e = extra && typeof extra === 'object' ? extra : {};
    Object.keys(e).forEach((k) => {
      if (e[k] !== undefined) cmd[k] = e[k];
    });
    broadcast('player.command', cmd);
    return cmd;
  }

  function playerSnapshot() {
    return {
      track: player.track,
      isPlaying: player.isPlaying,
      positionMs: player.positionMs,
      durationMs: player.durationMs,
      volume: player.volume,
      muted: player.muted,
      queue: player.queue,
      queueIndex: player.queueIndex,
      playMode: player.playMode,
      owner: player.owner,
      updatedAt: player.updatedAt,
      serverTime: Date.now(),
    };
  }

  function broadcastPlayerState() {
    broadcast('player.state', playerSnapshot());
  }

  function broadcastOwner() {
    broadcast('player.owner', { owner: player.owner, updatedAt: Date.now() });
  }

  const leaseTimer = setInterval(() => {
    if (player.owner === 'panel' && Date.now() - player.leaseAt > PANEL_LEASE_MS) {
      player.owner = 'widget';
      player.ownerClientId = '';
      broadcastOwner();
    }
  }, 1000);
  if (leaseTimer.unref) leaseTimer.unref();

  async function handlePlayerApi(req, res, url) {
    const pn = url.pathname;
    const method = req.method || 'GET';
    if (pn === '/api/player/state' && method === 'GET') {
      sendJson(res, 200, playerSnapshot());
      return true;
    }
    if (pn === '/api/player/claim' && method === 'POST') {
      const body = await readBody(req);
      const owner = body.owner === 'panel' ? 'panel' : 'widget';
      const clientId = String(body.clientId || '');
      if (owner === 'panel') {
        player.owner = 'panel';
        player.ownerClientId = clientId;
        player.leaseAt = Date.now();
        broadcastOwner();
      } else if (player.owner !== 'panel' || Date.now() - player.leaseAt > PANEL_LEASE_MS) {
        player.owner = 'widget';
        player.ownerClientId = clientId;
        player.leaseAt = Date.now();
        broadcastOwner();
      }
      sendJson(res, 200, { owner: player.owner, state: playerSnapshot() });
      return true;
    }
    if (pn === '/api/player/heartbeat' && method === 'POST') {
      const body = await readBody(req);
      const owner = body.owner === 'panel' ? 'panel' : 'widget';
      const clientId = String(body.clientId || '');
      if (player.owner === owner && (!player.ownerClientId || player.ownerClientId === clientId)) {
        player.leaseAt = Date.now();
        if (owner === 'panel') player.ownerClientId = clientId || player.ownerClientId;
      }
      sendJson(res, 200, { owner: player.owner, state: playerSnapshot() });
      return true;
    }
    if (pn === '/api/player/release' && method === 'POST') {
      const body = await readBody(req);
      const owner = body.owner === 'panel' ? 'panel' : 'widget';
      const clientId = String(body.clientId || '');
      if (player.owner === owner && (!player.ownerClientId || player.ownerClientId === clientId)) {
        player.owner = owner === 'panel' ? 'widget' : player.owner;
        player.ownerClientId = '';
        player.leaseAt = 0;
        broadcastOwner();
      }
      sendJson(res, 200, { owner: player.owner });
      return true;
    }
    if (pn === '/api/player/command' && method === 'POST') {
      const body = await readBody(req);
      const action = String(body.action || '').trim();
      if (action === 'play-index') {
        const rawIndex = Number(body.index);
        if (!Number.isFinite(rawIndex) || rawIndex < 0 || Math.floor(rawIndex) !== rawIndex) {
          sendJson(res, 400, { error: '无效的歌曲序号', code: 'INVALID_INDEX' });
          return true;
        }
        const cmd = buildPlayerCommand('play-index', {
          index: Math.floor(rawIndex),
          source: String(body.source || 'queue-panel'),
        });
        sendJson(res, 200, { ok: true, command: cmd, owner: player.owner });
        return true;
      }
      sendJson(res, 400, { error: '未知命令', code: 'UNKNOWN_COMMAND' });
      return true;
    }
    if (pn === '/api/player/update' && method === 'POST') {
      const body = await readBody(req);
      const owner = body.owner === 'panel' ? 'panel' : 'widget';
      const clientId = String(body.clientId || '');
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : {};
      const isOwner = player.owner === owner && (!player.ownerClientId || player.ownerClientId === clientId);
      if (!isOwner) {
        sendJson(res, 409, { error: '当前页面不是音频控制方', code: 'NOT_OWNER', owner: player.owner });
        return true;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'track')) player.track = bridge.normalizeTrack(patch.track);
      if (typeof patch.isPlaying === 'boolean') player.isPlaying = patch.isPlaying;
      if (Number.isFinite(Number(patch.positionMs))) player.positionMs = Math.max(0, Number(patch.positionMs));
      if (Number.isFinite(Number(patch.durationMs))) player.durationMs = Math.max(0, Number(patch.durationMs));
      if (Number.isFinite(Number(patch.volume))) player.volume = Math.max(0, Math.min(1, Number(patch.volume)));
      if (typeof patch.muted === 'boolean') player.muted = patch.muted;
      if (Array.isArray(patch.queue)) {
        player.queue = patch.queue.map(bridge.normalizeTrack).filter(Boolean).slice(0, 2000);
      }
      if (Number.isFinite(Number(patch.queueIndex))) player.queueIndex = Number(patch.queueIndex);
      if (typeof patch.playMode === 'string' && ['list', 'single', 'shuffle'].includes(patch.playMode)) player.playMode = patch.playMode;
      if (player.durationMs <= 0 && player.track && player.track.duration > 0) player.durationMs = player.track.duration;
      player.updatedAt = Date.now();
      if (player.owner === 'panel') player.leaseAt = Date.now();
      broadcastPlayerState();
      sendJson(res, 200, { ok: true, state: playerSnapshot() });
      return true;
    }
    if (pn === '/api/player/analysis' && method === 'POST') {
      const body = await readBody(req, 64 * 1024);
      const owner = body.owner === 'panel' ? 'panel' : body.owner === 'widget' ? 'widget' : '';
      if (!owner || owner !== player.owner) {
        sendJson(res, 409, { error: '当前页面不是音频控制方', code: 'NOT_OWNER', owner: player.owner });
        return true;
      }
      lastAnalysis = Object.assign({}, body, { owner, at: Date.now() });
      const payload = 'data: ' + JSON.stringify(lastAnalysis) + '\n\n';
      analysisClients.forEach((client) => {
        try { client.write(payload); } catch (_) {}
      });
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pn === '/api/player/analysis' && method === 'GET') {
      sendJson(res, 200, lastAnalysis || { type: 'analysis', playing: false, idle: true });
      return true;
    }
    if (pn === '/api/player/analysis/stream' && method === 'GET') {
      res.writeHead(200, corsHeaders({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      }));
      res.write(': connected\n\n');
      if (lastAnalysis) {
        try { res.write('data: ' + JSON.stringify(lastAnalysis) + '\n\n'); } catch (_) {}
      }
      analysisClients.add(res);
      const keepalive = setInterval(() => {
        try { res.write(': keepalive\n\n'); } catch (_) {}
      }, 10000);
      if (keepalive.unref) keepalive.unref();
      req.on('close', () => {
        clearInterval(keepalive);
        analysisClients.delete(res);
      });
      return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // 旧版 /api/image 图片缓存代理（与 data/cache 中既有 cache/images 兼容）
  // -------------------------------------------------------------------------
  async function fetchAllowed(url, kind, opts, redirectsLeft) {
    if (!isAllowedProxyUrl(url, kind)) {
      const err = new Error('URL_NOT_ALLOWED');
      err.statusCode = 403;
      throw err;
    }
    const resp = await fetchWithTimeout(url, Object.assign({ redirect: 'manual' }, opts || {}), (opts && opts.timeoutMs) || 10000);
    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const location = resp.headers.get('location');
      try {
        if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel();
      } catch (_) {}
      if (!location || !(redirectsLeft > 0)) {
        const err = new Error('UPSTREAM_REDIRECT_FAILED');
        err.statusCode = 502;
        throw err;
      }
      const next = new URL(location, url).toString();
      return fetchAllowed(next, kind, opts, redirectsLeft - 1);
    }
    return resp;
  }

  async function handleLegacyImage(req, res, url) {
    const target = url.searchParams.get('url') || '';
    if (!isAllowedProxyUrl(target, 'image')) return sendError(res, 403, '图片地址不在允许列表内', 'URL_NOT_ALLOWED');
    try {
      const hash = crypto.createHash('sha1').update(target).digest('hex');
      const cacheBase = path.join(config.paths.imagesCacheDir, hash);
      const metaFile = cacheBase + '.json';
      const meta = readJsonFile(metaFile, null);
      if (meta && meta.file && fs.existsSync(meta.file)) {
        const buf = fs.readFileSync(meta.file);
        res.writeHead(200, corsHeaders({
          'Content-Type': meta.contentType || 'image/jpeg',
          'Content-Length': buf.length,
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        }));
        res.end(buf);
        return;
      }
      const up = await fetchAllowed(target, 'image', { headers: { 'User-Agent': UA, Referer: 'https://y.qq.com/' } }, 3);
      if (up.status >= 400) {
        try { await up.body?.cancel?.(); } catch (_) {}
        return sendError(res, 502, '图片源返回 HTTP ' + up.status, 'IMAGE_UPSTREAM_ERROR');
      }
      const contentType = String(up.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
      if (!contentType.startsWith('image/')) {
        try { await up.body?.cancel?.(); } catch (_) {}
        return sendError(res, 502, '上游返回的不是图片', 'IMAGE_BAD_TYPE');
      }
      const declared = Number(up.headers.get('content-length') || 0);
      if (declared && declared > MAX_IMAGE_BYTES) {
        try { await up.body?.cancel?.(); } catch (_) {}
        return sendError(res, 413, '图片过大', 'IMAGE_TOO_LARGE');
      }
      const buf = Buffer.from(await up.arrayBuffer());
      if (buf.length > MAX_IMAGE_BYTES) return sendError(res, 413, '图片过大', 'IMAGE_TOO_LARGE');
      const ext = contentType.includes('png') ? '.png' : contentType.includes('webp') ? '.webp' : contentType.includes('gif') ? '.gif' : '.jpg';
      const file = cacheBase + ext;
      try {
        ensureDir(config.paths.imagesCacheDir);
        const tmpFile = file + '.tmp-' + process.pid + '-' + Date.now();
        fs.writeFileSync(tmpFile, buf);
        fs.renameSync(tmpFile, file);
        writeFileAtomic(metaFile, JSON.stringify({ file, contentType, at: Date.now(), source: target }));
      } catch (err) {
        logger('warn', '[image] cache write failed: ' + err.message);
      }
      res.writeHead(200, corsHeaders({
        'Content-Type': contentType,
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      }));
      res.end(buf);
    } catch (err) {
      logger('warn', '[image] proxy failed: ' + (err && err.message));
      if (!res.headersSent) sendError(res, err.statusCode === 403 ? 403 : 502, '图片代理失败', 'IMAGE_PROXY_FAILED');
    }
  }

  // -------------------------------------------------------------------------
  // /api/lb/* 与认证桥接路由
  // -------------------------------------------------------------------------
  async function handleBridgeApi(req, res, url) {
    const pn = url.pathname;
    const method = req.method || 'GET';

    if (pn === '/api/health') {
      sendJson(res, 200, { ok: true, service: 'lb-music', pluginId: process.env.LB_PLUGIN_ID || 'lb-music' });
      return true;
    }
    if (await handlePlayerApi(req, res, url)) return true;
    if (pn === '/api/event-bgm/audio') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(res, 405, '方法不允许', 'METHOD_NOT_ALLOWED');
        return true;
      }
      const resolved = resolveEventBgmFile(url.searchParams.get('clip'), url.searchParams.get('file'));
      if (!resolved) {
        sendError(res, 404, 'BGM 文件不存在', 'NOT_FOUND');
        return true;
      }
      serveFileWithRange(req, res, resolved.full, audioContentTypeForExt(path.extname(resolved.full).slice(1)), {
        'Cache-Control': 'public, max-age=3600',
      });
      return true;
    }
    if (pn === '/api/event-music/policy' && method === 'GET') {
      sendJson(res, 200, { pauseInGame: bridge.getEventMusicSettings().pauseInGame !== false });
      return true;
    }
    if (await libraryApi.handle(req, res, url)) return true;
    if (pn === '/api/image') {
      await handleLegacyImage(req, res, url);
      return true;
    }
    if (pn === '/api/auth/status') {
      try {
        sendJson(res, 200, await authStatus());
      } catch (err) {
        sendJson(res, 500, { error: err.message });
      }
      return true;
    }
    if (pn === '/api/auth/login/state') {
      sendJson(res, 200, loginState());
      return true;
    }
    if (pn === '/api/qq/login/window' && method === 'POST') {
      try {
        const result = await loginQqWindow();
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, 400, { provider: 'qq', ok: false, error: err.message, code: err.code || 'AUTH_WINDOW_FAILED', message: err.message });
      }
      return true;
    }

    if (pn === '/api/lb/storage' && method === 'GET') {
      sendJson(res, 200, bridge.getStorage());
      return true;
    }
    if (pn === '/api/lb/storage' && method === 'POST') {
      const body = await readBody(req);
      try {
        const result = bridge.setStorage(body);
        const fxRaw = findStorageEntryValue(body, 'mineradio-current-fx-autosave-v1');
        const fxPayload = parsePlainObject(fxRaw);
        if (fxPayload) broadcast('fx.autosave', fxPayload);
        sendJson(res, 200, result);
      } catch (err) {
        sendError(res, err.statusCode || 400, err.message, err.code || 'STORAGE_WRITE_FAILED');
      }
      return true;
    }
    if (pn === '/api/lb/auth/open' && method === 'POST') {
      const body = await readBody(req);
      const provider = String(body.provider || '').toLowerCase();
      const asyncMode = body.async === true || url.searchParams.get('async') === '1';
      try {
        const result = await openAuthProvider(provider, { async: asyncMode });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 400, {
          ok: false,
          provider,
          error: (err && err.message) || '登录失败',
          code: (err && err.code) || 'LOGIN_FAILED',
          message: (err && err.message) || '登录失败',
          partial: !!(err && err.partial),
        });
      }
      return true;
    }
    if (pn === '/api/lb/auth/clear' && method === 'POST') {
      const body = await readBody(req);
      const provider = String(body.provider || '').toLowerCase();
      try {
        sendJson(res, 200, await clearAuthProvider(provider));
      } catch (err) {
        sendError(res, err.statusCode || 400, err.message, err.code || 'AUTH_CLEAR_FAILED');
      }
      return true;
    }
    if (pn === '/api/lb/lyric-cache' && method === 'GET') {
      sendJson(res, 200, bridge.readLyricCache(url.searchParams.get('key') || ''));
      return true;
    }
    if (pn === '/api/lb/lyric-cache' && method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, bridge.writeLyricCache(String(body.key || ''), body.payload));
      return true;
    }
    if (pn === '/api/lb/fx-autosave' && method === 'GET') {
      sendJson(res, 200, bridge.readFxAutosave());
      return true;
    }
    if (pn === '/api/lb/fx-autosave' && method === 'POST') {
      const body = await readBody(req);
      const result = bridge.saveFxAutosave(body);
      if (result && result.ok !== false) {
        const payload = parsePlainObject(body && body.payload && typeof body.payload === 'object' && Object.keys(body).length <= 2 ? body.payload : body);
        if (payload) broadcast('fx.autosave', payload);
      }
      sendJson(res, 200, result);
      return true;
    }
    return false;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pn = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }
    if (!pn.startsWith('/api/')) {
      sendError(res, 404, '接口不存在', 'NOT_FOUND');
      return;
    }
    const headerToken = req.headers['x-lb-token'];
    const queryTokens = url.searchParams.getAll('token');
    const headerOk = typeof headerToken === 'string' && headerToken && headerToken === token;
    const queryOk = queryTokens.includes(token);
    if (!headerOk && !queryOk) {
      sendJson(res, 401, { error: '未授权的访问', code: 'UNAUTHORIZED' });
      return;
    }
    try {
      const handled = await handleBridgeApi(req, res, url);
      if (handled) return;
      await core.handleRequest(req, res, url);
    } catch (err) {
      logger('error', `[api] ${pn} failed: ${err && err.stack ? err.stack : err}`);
      if (!res.headersSent) {
        sendError(res, err.statusCode || 500, (err && err.message) || '服务器内部错误', err.code || 'INTERNAL_ERROR');
      } else if (!res.writableEnded) {
        try { res.end(); } catch (_) {}
      }
    }
  });

  function setUiEventSink(fn) {
    uiEventSink = typeof fn === 'function' ? fn : () => {};
  }

  function clearCache() {
    try {
      for (const name of fs.readdirSync(cacheDir)) {
        fs.rmSync(path.join(cacheDir, name), { recursive: true, force: true });
      }
      ensureDir(config.paths.lyricsCacheDir);
      ensureDir(config.paths.imagesCacheDir);
      ensureDir(config.paths.neteaseTmpDir);
      ensureDir(config.paths.localMusicDir);
      config.ensureLocalMusicGuide();
      ensureDir(config.paths.mvDir);
      ensureDir(config.paths.downloadsDir);
      ensureDir(config.paths.audioCacheDir);
      const anon = path.join(config.paths.neteaseTmpDir, 'anonymous_token');
      if (!fs.existsSync(anon)) fs.writeFileSync(anon, '', 'utf8');
    } catch (err) {
      logger('warn', '[cache] clear failed: ' + err.message);
      throw err;
    }
    broadcast('cache.cleared', { at: Date.now() });
    return { ok: true };
  }

  function exportRulePackageConfig(packageId) {
    return bridge.exportRulePackageConfig(packageId);
  }

  function importRulePackageConfig(packageId, config) {
    const result = bridge.importRulePackageConfig(packageId, config);
    if (result && result.fxPayload) {
      try { broadcast('fx.autosave', result.fxPayload); } catch (_) {}
    }
    try { broadcastEventMusicPolicy(); } catch (_) {}
    return { ok: true };
  }

  return {
    server,
    token,
    setUiEventSink,
    clearCache,
    authStatus,
    exportRulePackageConfig,
    importRulePackageConfig,
    loginNeteaseWithHostWindow: loginNeteaseWindow,
    loginQqWindow,
    loginState,
    broadcast,
    handleCapability: handleEventCapability,
    handleHostEvent,
    syncInGameRules,
    resolveEventBgmFile,
    getEventMusicSettings,
    setEventMusicSettings,
    getBgm: getEventBgmInfo,
    broadcastEventMusicPolicy,
    logoutNetease: async () => {
      const r = await core.logoutNetease();
      broadcast('auth.changed', { provider: 'netease', info: { loggedIn: false } });
      return r;
    },
    logoutQq: () => {
      const r = core.logoutQq();
      broadcast('auth.changed', { provider: 'qq', info: { loggedIn: false } });
      return r;
    },
    logoutQishui: async () => {
      const r = await core.logoutQishui();
      broadcast('auth.changed', { provider: 'qishui', info: { loggedIn: false } });
      return r;
    },
    netease: { logout: async () => core.logoutNetease() },
    qq: { logout: () => core.logoutQq() },
    qishui: { logout: async () => core.logoutQishui() },
  };
}

module.exports = { createService, corsHeaders };
