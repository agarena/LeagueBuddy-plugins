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
      sendJson(res, 200, { ok: true, service: 'mineradio-music', pluginId: process.env.LB_PLUGIN_ID || 'mineradio-music' });
      return true;
    }
    if (await handlePlayerApi(req, res, url)) return true;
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

  return {
    server,
    token,
    setUiEventSink,
    clearCache,
    authStatus,
    loginNeteaseWithHostWindow: loginNeteaseWindow,
    loginQqWindow,
    loginState,
    broadcast,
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
