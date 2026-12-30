'use strict';

/**
 * 单词卡插件后端（轻量版）：只负责给沙箱 iframe 提供真人发音音频。
 * - 通过 IPC 响应 audio.info / audio.url（与 LeagueBuddy backend.call 协议一致）
 * - 本地 HTTP 仅监听 127.0.0.1 随机端口，校验 token，提供已缓存或实时下载的有道发音 MP3
 * - 音频只写 LB_PLUGIN_CACHE_DIR，不写其他目录；学习进度由宿主 storage API 保管
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const cacheDir = process.env.LB_PLUGIN_CACHE_DIR || path.join(__dirname, 'cache');
fs.mkdirSync(cacheDir, { recursive: true });

const token = crypto.randomBytes(18).toString('hex');
let server = null;
let baseUrl = '';
const inflight = new Map();

function downloadOnce(url, redirects) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) LeagueBuddy-WordCards/0.1',
        Referer: 'https://dict.youdao.com/'
      },
      timeout: 9000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 3) {
        res.resume();
        resolve(downloadOnce(new URL(res.headers.location, url).toString(), redirects + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          req.destroy(new Error('音频文件过大'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        if (body.length < 80) { reject(new Error('音频内容为空')); return; }
        resolve(body);
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('下载超时')));
    req.on('error', reject);
  });
}

function cleanText(text) {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function audioName(text, type) {
  return crypto.createHash('sha1').update(text + '|' + type).digest('hex') + '.mp3';
}

function ensureAudio(text, type) {
  const file = path.join(cacheDir, audioName(text, type));
  if (fs.existsSync(file)) return Promise.resolve(file);
  if (inflight.has(file)) return inflight.get(file);
  const task = (async () => {
    const url = 'https://dict.youdao.com/dictvoice?audio=' + encodeURIComponent(text) + '&type=' + type;
    const body = await downloadOnce(url, 0);
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try {
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, file);
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    }
    return file;
  })().finally(() => { inflight.delete(file); });
  inflight.set(file, task);
  return task;
}

function startHttpServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/audio') { res.writeHead(404); res.end(); return; }
        if (u.searchParams.get('token') !== token) { res.writeHead(403); res.end('forbidden'); return; }
        const text = cleanText(u.searchParams.get('text'));
        const type = u.searchParams.get('type') === '1' ? '1' : '2';
        if (!text || text.length > 80 || !/^[A-Za-z'’\- ]+$/.test(text)) {
          res.writeHead(400); res.end('invalid text'); return;
        }
        const file = await ensureAudio(text, type);
        const stat = fs.statSync(file);
        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=86400'
        });
        fs.createReadStream(file).pipe(res);
      } catch (err) {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err && err.message ? err.message : 'audio failed' }));
      }
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = 'http://127.0.0.1:' + addr.port;
      resolve(baseUrl);
    });
  });
}

async function handleMethod(method, params) {
  params = params || {};
  if (method === 'ping') return { ok: true };
  if (method === 'audio.info') {
    return { ok: true, provider: '有道真人发音（本地缓存）', accentTypes: { uk: 1, us: 2 } };
  }
  if (method === 'ui.broadcastPrefs') {
    const allowed = {};
    ['bank', 'book', 'direction', 'accent', 'goal', 'autoSpeak', 'cols', 'layout'].forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(params, k)) allowed[k] = params[k];
    });
    send({ type: 'ui-event', channel: 'prefs-sync', payload: allowed });
    return { ok: true };
  }
  if (method === 'audio.url') {
    const text = cleanText(params.text);
    if (!text || text.length > 80) throw new Error('发音文本无效');
    const type = params.accent === 'uk' ? '1' : '2';
    const cached = fs.existsSync(path.join(cacheDir, audioName(text, type)));
    const u = new URL(baseUrl + '/audio');
    u.searchParams.set('text', text);
    u.searchParams.set('type', type);
    u.searchParams.set('token', token);
    return { url: u.toString(), cached, accent: params.accent === 'uk' ? 'uk' : 'us' };
  }
  throw new Error('不支持的后端方法：' + method);
}

function send(msg) {
  if (typeof process.send === 'function' && process.connected) process.send(msg);
}

startHttpServer().then(() => {
  if (process.send) process.send({ type: 'ready' });
  else console.log('LB_AUDIO_SERVER_READY ' + baseUrl);
}).catch((err) => {
  console.error('音频服务启动失败：', err);
  process.exit(1);
});

process.on('message', async (msg) => {
  if (!msg || msg.type !== 'request') return;
  try {
    const result = await handleMethod(msg.method, msg.params);
    send({ type: 'response', id: msg.id, result });
    if (msg.method === 'deactivate') {
      if (server) server.close(() => process.exit(0));
      else process.exit(0);
      setTimeout(() => process.exit(0), 1500).unref();
    }
  } catch (err) {
    send({ type: 'response', id: msg.id, error: { message: err.message || 'backend error', code: 'BACKEND_ERROR' } });
  }
});

process.on('SIGTERM', () => { if (server) server.close(() => process.exit(0)); else process.exit(0); });
process.on('disconnect', () => { if (server) server.close(() => process.exit(0)); else process.exit(0); setTimeout(() => process.exit(0), 500).unref(); });