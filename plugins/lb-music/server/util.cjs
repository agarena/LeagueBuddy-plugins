'use strict';

/**
 * 通用工具：Cookie 解析、HTTP 请求、超时、原子落盘、代理主机白名单。
 * 全部代码为 LeagueBuddy 音乐播放器插件自写（部分 Cookie/HTTP 辅助逻辑
 * 改写自 Mineradio，GPL-3.0-only，见 NOTICE.md）。
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// ---------------------------------------------------------------------------
// Cookie
// ---------------------------------------------------------------------------

function parseCookieString(cookieText) {
  const out = {};
  String(cookieText || '')
    .split(';')
    .forEach((part) => {
      const raw = String(part || '').trim();
      if (!raw) return;
      const idx = raw.indexOf('=');
      if (idx <= 0) return;
      const key = raw.slice(0, idx).trim();
      const value = raw.slice(idx + 1).trim();
      if (key) out[key] = value;
    });
  return out;
}

function serializeCookieObject(obj) {
  return Object.keys(obj || {})
    .filter((k) => obj[k] != null && String(obj[k]) !== '')
    .map((k) => k + '=' + String(obj[k]))
    .join('; ');
}

function collectCookiePair(picked, key, value) {
  if (!key) return;
  key = String(key).trim();
  if (!key || value === null || value === undefined) return;
  const text = String(value).trim();
  if (!text) return;
  picked.set(key, text);
}

function collectCookieInput(input, picked) {
  if (input === null || input === undefined) return;
  if (Array.isArray(input)) {
    input.forEach((item) => collectCookieInput(item, picked));
    return;
  }
  if (typeof input === 'object') {
    if (input.name && Object.prototype.hasOwnProperty.call(input, 'value')) {
      collectCookiePair(picked, input.name, input.value);
      return;
    }
    Object.keys(input).forEach((key) => {
      const value = input[key];
      if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'value')) {
        collectCookiePair(picked, key, value.value);
      } else if (typeof value !== 'object') {
        collectCookiePair(picked, key, value);
      }
    });
    return;
  }
  String(input)
    .split(/\r?\n/)
    .forEach((line) => {
      line.split(';').forEach((part) => {
        const raw = String(part || '').trim();
        const idx = raw.indexOf('=');
        if (idx <= 0) return;
        collectCookiePair(picked, raw.slice(0, idx), raw.slice(idx + 1));
      });
    });
}

function normalizeCookieHeader(input) {
  const picked = new Map();
  collectCookieInput(input, picked);
  return Array.from(picked.entries())
    .filter(([key, value]) => key && value != null && String(value) !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join('; ');
}

function rawCookieFallback(input) {
  if (typeof input === 'string') return input.trim();
  if (Array.isArray(input) && input.every((item) => typeof item === 'string')) return input.join('; ').trim();
  return '';
}

// ---------------------------------------------------------------------------
// 磁盘辅助（仅允许 dataDir / cacheDir 内）
// ---------------------------------------------------------------------------

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw err;
  }
}

function readTextFile(file) {
  try {
    if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  } catch (_) {}
  return '';
}

function readJsonFile(file, fallback) {
  try {
    if (file && fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      if (raw.trim()) return JSON.parse(raw);
    }
  } catch (_) {}
  return fallback;
}

function writeJsonFile(file, value) {
  writeFileAtomic(file, JSON.stringify(value, null, 2));
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function requestText(targetUrl, opts, body) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(targetUrl);
    } catch (e) {
      reject(new Error('Invalid URL'));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error('Unsupported protocol'));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      u,
      {
        method: opts.method || 'GET',
        headers: opts.headers || {},
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > (opts.maxBytes || 8 * 1024 * 1024)) {
            req.destroy(new Error('Response too large'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (response.statusCode >= 400) {
            const err = new Error('HTTP ' + response.statusCode);
            err.statusCode = response.statusCode;
            err.body = text;
            reject(err);
            return;
          }
          resolve(text);
        });
      }
    );
    req.setTimeout(opts.timeoutMs || 10000, () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function parseJSONText(text) {
  if (!text) return {};
  let s = String(text).replace(/^\uFEFF/, '').trim();
  try {
    return JSON.parse(s);
  } catch (_) {}
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch (_) {}
  }
  return {};
}

async function requestJson(targetUrl, opts, body) {
  const text = await requestText(targetUrl, opts, body);
  try {
    return JSON.parse(text);
  } catch (e) {
    const err = new Error('Invalid JSON from ' + targetUrl);
    err.cause = e;
    throw err;
  }
}

async function fetchWithTimeout(url, opts, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 12000);
  try {
    return await fetch(url, Object.assign({}, opts || {}, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function promiseWithTimeout(promise, timeoutMs, code) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(code || 'PROVIDER_REQUEST_TIMEOUT');
        err.code = code || 'PROVIDER_REQUEST_TIMEOUT';
        reject(err);
      }, Math.max(250, Number(timeoutMs) || 5000));
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function readStreamChunkWithTimeout(reader, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error('UPSTREAM_STREAM_IDLE_TIMEOUT');
          err.code = 'UPSTREAM_STREAM_IDLE_TIMEOUT';
          reject(err);
        }, timeoutMs || 12000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 代理白名单（防止 SSRF：只允许已知音乐 CDN / 图片主机）
// ---------------------------------------------------------------------------

const AUDIO_HOST_SUFFIXES = [
  'music.126.net',
  '126.net',
  '163.com',
  'qq.com',
  'qqmusic.qq.com',
  'stream.qqmusic.qq.com',
  'ws.stream.qqmusic.qq.com',
  'dl.stream.qqmusic.qq.com',
  'isure.stream.qqmusic.qq.com',
  'isure6.stream.qqmusic.qq.com',
  'aqqmusic.tc.qq.com',
  'wsbackup.qqmusic.qq.com',
  'qpic.cn',
  'gtimg.cn',
  'gtimg.com',
  'y.qq.com',
];

const IMAGE_HOST_SUFFIXES = [
  'music.126.net',
  '126.net',
  '163.com',
  'qq.com',
  'qpic.cn',
  'gtimg.cn',
  'gtimg.com',
  'qlogo.cn',
];

function hostMatches(hostname, suffixes) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  return suffixes.some((suffix) => host === suffix || host.endsWith('.' + suffix));
}

function isAllowedProxyUrl(rawUrl, kind) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch (_) {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.username || u.password) return false;
  const suffixes = kind === 'image' ? IMAGE_HOST_SUFFIXES : AUDIO_HOST_SUFFIXES;
  return hostMatches(u.hostname, suffixes);
}

module.exports = {
  UA,
  parseCookieString,
  serializeCookieObject,
  normalizeCookieHeader,
  rawCookieFallback,
  ensureDir,
  writeFileAtomic,
  readTextFile,
  readJsonFile,
  writeJsonFile,
  requestText,
  requestJson,
  parseJSONText,
  fetchWithTimeout,
  promiseWithTimeout,
  readStreamChunkWithTimeout,
  isAllowedProxyUrl,
  hostMatches,
};
