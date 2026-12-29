'use strict';

/**
 * 本地音乐 / 播放缓存 / 下载 相关 HTTP 路由：
 *   GET  /api/local/playlists
 *   GET  /api/local/audio?path=
 *   POST /api/local/audio/delete
 *   GET  /api/cache/audio
 *   GET  /api/audio/cache?key=
 *   POST /api/cache/audio/delete
 *   POST /api/cache/audio/clear
 *   POST /api/download
 *   GET  /api/mv/resolve?title=&artist=
 *   GET  /api/mv/file?id=
 *   GET  /api/mv/lyric?id=
 *   GET  /api/mv/list
 * token 鉴权与 OPTIONS 由 app.cjs 统一处理。
 */

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const config = require('./config.cjs');
const { ensureDir } = require('./util.cjs');
const audioCache = require('./audio-cache.cjs');
const localMusic = require('./local-music.cjs');
const mvLibrary = require('./mv-library.cjs');
const { audioContentTypeForExt, audioExtForContentType, serveFileWithRange } = require('./media.cjs');

function getCore() {
  return require('./mineradio-core.cjs');
}

function corsHeaders(extra) {
  return Object.assign(
    {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'content-type, x-lb-token, range',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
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
    })
  );
  res.end(body);
}

function sendError(res, status, message, code) {
  sendJson(res, status, { ok: false, error: message || '请求失败', code: code || undefined });
}

function methodNotAllowed(res, allow) {
  if (res.writableEnded) return true;
  res.writeHead(
    405,
    corsHeaders({
      'Content-Type': 'application/json; charset=utf-8',
      Allow: allow,
      'Cache-Control': 'no-store',
    })
  );
  res.end(JSON.stringify({ ok: false, error: '方法不允许', code: 'METHOD_NOT_ALLOWED' }));
  return true;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(Object.assign(new Error('请求体过大'), { statusCode: 413, code: 'BODY_TOO_LARGE' }));
        try { req.destroy(); } catch (_) {}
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
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch (_) {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', (err) => reject(Object.assign(err || new Error('读取请求体失败'), { statusCode: 400 })));
  });
}

// ---------------------------------------------------------------------------
// 下载文件名与落盘
// ---------------------------------------------------------------------------

function sanitizePart(value) {
  return String(value == null ? '' : value)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '')
    .trim();
}

function buildBaseName(name, artist) {
  const n = sanitizePart(name).slice(0, 80);
  const a = sanitizePart(artist).slice(0, 60);
  let base = a ? (n ? n + ' - ' + a : a) : n;
  base = base.replace(/[ .]+$/g, '');
  if (base.length > 120) base = base.slice(0, 120).replace(/[ .]+$/g, '');
  return base || 'audio';
}

function normalizeExt(ext) {
  const cleaned = String(ext || '').trim().toLowerCase().replace(/^\./, '');
  if (/^[a-z0-9]{2,5}$/.test(cleaned)) return '.' + cleaned;
  return '.mp3';
}

function uniqueTarget(dir, base, ext) {
  const safeExt = normalizeExt(ext);
  let file = base + safeExt;
  let target = path.join(dir, file);
  let index = 2;
  while (fs.existsSync(target)) {
    file = base + ' (' + index + ')' + safeExt;
    target = path.join(dir, file);
    index += 1;
  }
  return { file, target };
}

function inferDownloadExt(audioUrl, contentType) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('flac')) return '.flac';
  if (ct.includes('mpeg') || ct.includes('mp3')) return '.mp3';
  if (ct.includes('mp4') || ct.includes('m4a') || ct.includes('aac')) return '.m4a';
  if (ct.includes('ogg') || ct.includes('opus')) return '.ogg';
  if (ct.includes('wav')) return '.wav';
  try {
    const m = /\.(mp3|flac|m4a|aac|wav|ogg|opus|mp4)$/i.exec(new URL(audioUrl).pathname);
    if (m) {
      const ext = m[1].toLowerCase();
      return ext === 'mp4' ? '.m4a' : '.' + ext;
    }
  } catch (_) {}
  return '.mp3';
}

function saveDownloadFile(dir, name, artist, ext, source) {
  const base = buildBaseName(name, artist);
  const { file, target } = uniqueTarget(dir, base, ext);
  const tmp = target + '.tmp-' + process.pid + '-' + Date.now();
  try {
    if (source && source.buffer) fs.writeFileSync(tmp, source.buffer);
    else if (source && source.copyFrom) fs.copyFileSync(source.copyFrom, tmp);
    else throw new Error('缺少下载数据源');
    fs.renameSync(tmp, target);
    return { file, path: target, size: fs.statSync(target).size };
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw err;
  }
}

async function saveDownloadFromStream(dir, name, artist, ext, stream) {
  const base = buildBaseName(name, artist);
  const { file, target } = uniqueTarget(dir, base, ext);
  const tmp = target + '.tmp-' + process.pid + '-' + Date.now();
  try {
    await pipeline(stream, fs.createWriteStream(tmp));
    const size = fs.statSync(tmp).size;
    if (size <= 0) throw new Error('下载的音频为空');
    fs.renameSync(tmp, target);
    return { file, path: target, size };
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw err;
  }
}

async function handleDownload(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendError(res, err.statusCode || 400, err.message || '请求体无效', err.code || 'INVALID_BODY');
    return;
  }
  const provider = String(body.provider || '').trim().toLowerCase();
  const id = String(body.id != null ? body.id : '').trim();
  if (!provider) {
    sendError(res, 400, '缺少 provider', 'MISSING_PROVIDER');
    return;
  }
  if (!['netease', 'qq', 'qishui'].includes(provider)) {
    sendError(res, 400, '不支持的平台：' + provider, 'UNSUPPORTED_PROVIDER');
    return;
  }
  if (!id) {
    sendError(res, 400, '缺少歌曲 id', 'MISSING_ID');
    return;
  }

  const downloadsDir = path.join(config.paths.dataDir, 'downloads');
  ensureDir(downloadsDir);

  const cacheKey = provider + ':' + id;
  const cachedEntry = audioCache.getEntry(cacheKey);
  const indexItem = cachedEntry ? cachedEntry.item : audioCache.getIndexItem(cacheKey);

  let name = String(body.title || '').trim();
  let artist = String(body.artist || '').trim();
  if (!name && indexItem && indexItem.name) name = String(indexItem.name);
  if (!artist && indexItem && indexItem.artist) artist = String(indexItem.artist);
  if (!name) name = id;

  try {
    if (cachedEntry) {
      const ext = audioExtForContentType(cachedEntry.item.contentType) || path.extname(cachedEntry.item.file);
      const saved = saveDownloadFile(downloadsDir, name, artist, ext, { copyFrom: cachedEntry.file });
      sendJson(res, 200, { ok: true, file: saved.file, path: saved.path, size: saved.size });
      return;
    }

    let audioUrl = String(body.url || '').trim();
    if (!audioUrl) {
      const resolved = await getCore().resolveDownloadSource(body);
      audioUrl = resolved && resolved.url ? String(resolved.url) : '';
      if (!audioUrl) {
        const info = (resolved && resolved.info) || {};
        sendError(res, 502, info.message || info.error || '无法解析音频地址', 'RESOLVE_FAILED');
        return;
      }
    }
    let parsedUrl = null;
    try { parsedUrl = new URL(audioUrl); } catch (_) {}
    if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
      sendError(res, 400, '音频地址无效', 'INVALID_URL');
      return;
    }

    if (audioUrl.includes('#auth=')) {
      const decrypted = await getCore().getQishuiDecryptedAudio(audioUrl);
      if (!decrypted || !decrypted.buffer) {
        sendError(res, 502, '汽水音频解密失败', 'DECRYPT_FAILED');
        return;
      }
      const ext = decrypted.extension || audioExtForContentType(decrypted.contentType);
      const saved = saveDownloadFile(downloadsDir, name, artist, ext, { buffer: decrypted.buffer });
      sendJson(res, 200, { ok: true, file: saved.file, path: saved.path, size: saved.size });
      return;
    }

    const headers = getCore().audioProxyHeadersFor(audioUrl, '');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180000);
    try {
      const up = await fetch(audioUrl, { headers, signal: controller.signal });
      if (!up.ok) {
        try { if (up.body && typeof up.body.cancel === 'function') await up.body.cancel(); } catch (_) {}
        sendError(res, 502, '上游返回 HTTP ' + up.status, 'UPSTREAM_ERROR');
        return;
      }
      const contentType = up.headers.get('content-type') || '';
      const ext = inferDownloadExt(audioUrl, contentType);
      if (!up.body) {
        sendError(res, 502, '上游未返回音频数据', 'EMPTY_UPSTREAM');
        return;
      }
      const saved = await saveDownloadFromStream(downloadsDir, name, artist, ext, Readable.fromWeb(up.body));
      sendJson(res, 200, { ok: true, file: saved.file, path: saved.path, size: saved.size });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.error('[Download]', err && (err.code || err.name || err.message || err));
    if (!res.headersSent) {
      const status = err && err.statusCode ? err.statusCode : 502;
      sendError(res, status, (err && err.message) || '下载失败', (err && err.code) || 'DOWNLOAD_FAILED');
    } else if (!res.writableEnded) {
      try { res.end(); } catch (_) {}
    }
  }
}

// ---------------------------------------------------------------------------
// 路由分发
// ---------------------------------------------------------------------------

async function handle(req, res, url) {
  const pn = url.pathname;
  const method = req.method || 'GET';

  if (pn === '/api/local/playlists') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    sendJson(res, 200, localMusic.listPlaylists());
    return true;
  }
  if (pn === '/api/local/audio') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET');
    const target = localMusic.resolveAudioPath(url.searchParams.get('path'));
    if (target.error === 'forbidden') {
      sendError(res, 403, '路径不允许访问', 'PATH_FORBIDDEN');
      return true;
    }
    if (target.error) {
      sendError(res, 404, '音频文件不存在', 'NOT_FOUND');
      return true;
    }
    serveFileWithRange(req, res, target.full, audioContentTypeForExt(target.ext), {
      'Cache-Control': 'public, max-age=3600',
    });
    return true;
  }
  if (pn === '/api/local/lyric') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    const result = localMusic.readLyric(url.searchParams.get('path'));
    if (!result.ok) {
      sendJson(res, result.code === 'FORBIDDEN' ? 403 : 404, result);
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }
  if (pn === '/api/local/audio/delete') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const body = await readJsonBody(req);
    const result = localMusic.deleteAudio(body && body.path);
    if (!result.ok) {
      const status = result.code === 'FORBIDDEN' ? 403 : (result.code === 'NOT_FOUND' ? 404 : 409);
      sendJson(res, status, result);
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }
  if (pn === '/api/cache/audio') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    sendJson(res, 200, audioCache.list());
    return true;
  }
  if (pn === '/api/cache/audio/delete') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    const body = await readJsonBody(req);
    const result = audioCache.remove(body && body.key, {
      title: body && body.title,
      artist: body && body.artist,
    });
    if (!result.ok) {
      sendJson(res, 400, result);
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }
  if (pn === '/api/cache/audio/clear') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    sendJson(res, 200, { ok: true, removed: audioCache.clear() });
    return true;
  }
  if (pn === '/api/audio/cache') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET');
    const key = url.searchParams.get('key') || '';
    const entry = audioCache.getEntry(key);
    if (!entry) {
      sendError(res, 404, '缓存不存在', 'CACHE_MISS');
      return true;
    }
    audioCache.touch(key);
    const contentType = entry.item.contentType || audioContentTypeForExt(path.extname(entry.file).slice(1));
    serveFileWithRange(req, res, entry.file, contentType, { 'Cache-Control': 'no-store' });
    return true;
  }
  if (pn === '/api/download') {
    if (method !== 'POST') return methodNotAllowed(res, 'POST');
    await handleDownload(req, res);
    return true;
  }
  if (pn === '/api/mv/resolve') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    const title = String(url.searchParams.get('title') || '').trim();
    const artist = String(url.searchParams.get('artist') || '').trim();
    if (!title || !artist) {
      sendJson(res, 200, { found: false });
      return true;
    }
    sendJson(res, 200, mvLibrary.resolve(title, artist));
    return true;
  }
  if (pn === '/api/mv/file') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET');
    const mv = mvLibrary.getMv(url.searchParams.get('id') || '');
    if (!mv || !mv.videoPath) {
      sendError(res, 404, 'MV 不存在', 'MV_NOT_FOUND');
      return true;
    }
    const served = serveFileWithRange(req, res, mv.videoPath, 'video/mp4', { 'Cache-Control': 'no-store' });
    if (!served) sendError(res, 404, 'MV 不存在', 'MV_NOT_FOUND');
    return true;
  }
  if (pn === '/api/mv/lyric') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    const id = url.searchParams.get('id') || '';
    const mv = mvLibrary.getMv(id);
    if (!mv || !mv.lyricsPath) {
      sendError(res, 404, '歌词不存在', 'LYRIC_NOT_FOUND');
      return true;
    }
    const lyric = mvLibrary.readLyric(id);
    if (lyric == null) {
      sendError(res, 404, '歌词不存在', 'LYRIC_NOT_FOUND');
      return true;
    }
    sendJson(res, 200, { ok: true, lyric });
    return true;
  }
  if (pn === '/api/mv/list') {
    if (method !== 'GET') return methodNotAllowed(res, 'GET');
    sendJson(res, 200, { ok: true, items: mvLibrary.list() });
    return true;
  }
  return false;
}

module.exports = { handle };
