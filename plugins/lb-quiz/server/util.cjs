'use strict';

/**
 * 海斗知识问答 · 通用工具
 * 仅依赖 Node 内置模块；所有文件写入辅助函数只接受调用方传入的
 * dataDir / cacheDir 内路径，不自行拼接插件目录之外的路径。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// 与主程序 electron/opgg-ipc.js 保持一致的请求头
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0';

const OPGG_HEADERS = {
  'User-Agent': UA,
  Accept: 'application/json',
  Origin: 'https://op.gg',
  Referer: 'https://op.gg/lol/champions',
};

// 图标代理白名单：只允许 OP.GG 静态图片主机上的 /meta/images/lol/ 路径（防 SSRF）
const ALLOWED_ICON_HOST = 'opgg-static.akamaized.net';
const ALLOWED_ICON_PATH_PREFIX = '/meta/images/lol/';

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/** 原子写文件：同目录临时文件 + rename；失败时清理临时文件。 */
function writeFileAtomic(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      /* ignore */
    }
    throw err;
  }
}

function writeJsonAtomic(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonFile(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function sha1(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex');
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Fisher–Yates 洗牌；支持注入 rng（测试用）。 */
function shuffle(list, rng) {
  const random = typeof rng === 'function' ? rng : Math.random;
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** 校验图标/头像 URL 是否在 OP.GG 静态图片白名单内。 */
function isAllowedIconUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch (_) {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  if (u.hostname.toLowerCase() !== ALLOWED_ICON_HOST) return false;
  if (!u.pathname.startsWith(ALLOWED_ICON_PATH_PREFIX)) return false;
  return true;
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch (_) {
          return ' ';
        }
      }
      return ' ';
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

/**
 * 把 OP.GG 的 desc / tooltip 富文本清洗为纯文本：
 * - <br>、块级结束标签替换为空格；
 * - 标签与 HTML 实体交替清洗两轮，防止 &lt;tag&gt; 绕过；
 * - 移除控制字符、压缩空白、限制长度。
 * 前端仍一律使用 textContent 渲染，双重防 XSS。
 */
function cleanHtml(input, maxLen = 420) {
  let text = String(input == null ? '' : input);
  if (!text) return '';
  text = text
    .replace(/<\s*br\s*\/?\s*>/gi, ' ')
    .replace(/<\/\s*(p|div|li|tr|rules|attention|keyword|scale[a-z]+|status)\s*>/gi, ' ');
  for (let i = 0; i < 2; i += 1) {
    text = text.replace(/<[^>]*>/g, '');
    text = decodeEntities(text);
  }
  text = text.replace(/<[^>]*>/g, '');
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  text = text.replace(/\s+/g, ' ').trim();
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 8 ? Number(maxLen) : 420;
  if (text.length > limit) text = `${text.slice(0, limit - 1).trimEnd()}…`;
  return text;
}

function cleanName(input, maxLen = 48) {
  return cleanHtml(input, maxLen);
}

async function fetchWithTimeout(fetchImpl, url, opts = {}, timeoutMs = 12000) {
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, Object.assign({}, opts, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function errorWithCode(message, code, statusCode) {
  const err = new Error(message);
  err.code = code || 'ERROR';
  if (statusCode) err.statusCode = statusCode;
  return err;
}

module.exports = {
  UA,
  OPGG_HEADERS,
  ALLOWED_ICON_HOST,
  ALLOWED_ICON_PATH_PREFIX,
  ensureDir,
  writeFileAtomic,
  writeJsonAtomic,
  readJsonFile,
  sha1,
  clampInt,
  shuffle,
  isAllowedIconUrl,
  decodeEntities,
  cleanHtml,
  cleanName,
  fetchWithTimeout,
  errorWithCode,
};
