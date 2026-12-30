'use strict';

/**
 * 播放缓存：<cacheDir>/audio/ 下的音频文件与 index.json 索引。
 * 上限 100MB，按 lastAccessAt 最旧的先淘汰（LRU）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config.cjs');
const { ensureDir, readJsonFile, writeJsonFile } = require('./util.cjs');
const { audioExtForContentType, serveFileWithRange } = require('./media.cjs');
const mvLibrary = require('./mv-library.cjs');

const LIMIT_BYTES = 100 * 1024 * 1024;
// 正在写入的临时文件，孤儿清理时跳过
const activeTemps = new Set();

function cacheDir() {
  const dir = path.join(config.paths.cacheDir, 'audio');
  ensureDir(dir);
  return dir;
}

function indexPath() {
  return path.join(cacheDir(), 'index.json');
}

function readIndex() {
  const raw = readJsonFile(indexPath(), null);
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
    return { version: 1, items: raw.items };
  }
  return { version: 1, items: {} };
}

function writeIndex(index) {
  try {
    writeJsonFile(indexPath(), { version: 1, items: (index && index.items) || {} });
  } catch (_) {}
}

function makeKey(provider, id) {
  return String(provider == null ? '' : provider) + ':' + String(id == null ? '' : id);
}

function safeFileName(key, ext) {
  const safe = String(key || '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 64) || 'audio';
  const hash = crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 12);
  return safe + '-' + hash + (ext || '.mp3');
}

function normalizeMeta(meta) {
  meta = meta || {};
  return {
    provider: String(meta.provider == null ? '' : meta.provider),
    id: String(meta.id == null ? '' : meta.id),
    name: String(meta.name == null ? '' : meta.name),
    artist: String(meta.artist == null ? '' : meta.artist),
    album: String(meta.album == null ? '' : meta.album),
    cover: String(meta.cover == null ? '' : meta.cover),
    duration: Number(meta.duration) || 0,
  };
}

function entryFile(item) {
  if (!item || !item.file) return '';
  return path.join(cacheDir(), path.basename(String(item.file)));
}

// 清理不在索引里的文件（含被占用删除失败后残留的旧缓存），占用中的文件留到下次再删
function sweepOrphans() {
  const dir = cacheDir();
  const index = readIndex();
  const keep = new Set(['index.json']);
  for (const key of Object.keys(index.items)) {
    const file = index.items[key] && index.items[key].file;
    if (file) keep.add(path.basename(String(file)));
  }
  for (const tmp of activeTemps) keep.add(path.basename(tmp));
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  for (const name of names) {
    if (keep.has(name)) continue;
    try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch (_) {}
  }
}

function getIndexItem(key) {
  if (!key) return null;
  const index = readIndex();
  const item = index.items[key];
  return item && typeof item === 'object' ? item : null;
}

function getEntry(key) {
  const item = getIndexItem(key);
  if (!item) return null;
  const file = entryFile(item);
  if (!file) return null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    if (Number(item.size) > 0 && stat.size !== Number(item.size)) return null;
    return { item: Object.assign({}, item, { key: item.key || key }), file };
  } catch (_) {
    return null;
  }
}

function touch(key) {
  if (!key) return;
  const index = readIndex();
  const item = index.items[key];
  if (!item) return;
  item.lastAccessAt = Date.now();
  writeIndex(index);
}

function evict() {
  sweepOrphans();
  const index = readIndex();
  let changed = false;
  let total = 0;
  const entries = [];
  for (const key of Object.keys(index.items)) {
    const item = index.items[key];
    const file = entryFile(item);
    let stat = null;
    try {
      stat = file ? fs.statSync(file) : null;
    } catch (_) {}
    if (!stat || !stat.isFile()) {
      delete index.items[key];
      changed = true;
      continue;
    }
    if (Number(item.size) !== stat.size) {
      item.size = stat.size;
      changed = true;
    }
    total += stat.size;
    entries.push(item);
  }
  if (total > LIMIT_BYTES) {
    entries.sort((a, b) => (Number(a.lastAccessAt) || 0) - (Number(b.lastAccessAt) || 0));
    for (const item of entries) {
      if (total <= LIMIT_BYTES) break;
      try { fs.unlinkSync(entryFile(item)); } catch (_) {}
      delete index.items[item.key];
      total -= Number(item.size) || 0;
      changed = true;
    }
  }
  if (changed) writeIndex(index);
}

function commitTemp(meta, key, file, tmp, size, contentType) {
  const dir = cacheDir();
  const index = readIndex();
  const old = index.items[key];
  if (old && old.file) {
    try { fs.unlinkSync(path.join(dir, path.basename(String(old.file)))); } catch (_) {}
  }
  const dest = path.join(dir, path.basename(file));
  fs.renameSync(tmp, dest);
  const now = Date.now();
  const item = Object.assign(normalizeMeta(meta), {
    key,
    file: path.basename(file),
    size,
    contentType: contentType || 'audio/mpeg',
    savedAt: now,
    lastAccessAt: now,
  });
  index.items[key] = item;
  writeIndex(index);
  evict();
  sweepOrphans();
  return item;
}

function tempPathFor(dir, file) {
  return path.join(
    dir,
    file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
  );
}

function beginWrite(meta, contentType) {
  const dir = cacheDir();
  const normalized = normalizeMeta(meta);
  const key = makeKey(normalized.provider, normalized.id);
  const ext = audioExtForContentType(contentType);
  const file = safeFileName(key, ext);
  const tmp = tempPathFor(dir, file);
  const session = {
    key,
    file,
    tmp,
    meta: normalized,
    contentType: contentType || 'audio/mpeg',
    stream: null,
    writeError: false,
  };
  activeTemps.add(tmp);
  session.stream = fs.createWriteStream(tmp);
  session.stream.on('error', () => {
    session.writeError = true;
  });
  return session;
}

function discardWrite(session) {
  if (!session) return;
  const unlink = () => {
    try {
      if (session.tmp) fs.unlinkSync(session.tmp);
    } catch (_) {}
    if (session.tmp) activeTemps.delete(session.tmp);
  };
  const stream = session.stream;
  if (stream && !stream.destroyed && !stream.closed) {
    try {
      stream.once('close', unlink);
      stream.destroy();
      return;
    } catch (_) {}
  }
  unlink();
}

function finishWrite(session, expectedBytes) {
  return new Promise((resolve) => {
    if (!session || !session.stream) {
      resolve(null);
      return;
    }
    let settled = false;
    const finalize = () => {
      if (settled) return;
      settled = true;
      activeTemps.delete(session.tmp);
      if (session.writeError) {
        discardWrite(session);
        resolve(null);
        return;
      }
      let size = 0;
      try {
        size = fs.statSync(session.tmp).size;
      } catch (_) {
        discardWrite(session);
        resolve(null);
        return;
      }
      if (size <= 0 || (expectedBytes != null && Number(expectedBytes) > 0 && size !== Number(expectedBytes))) {
        discardWrite(session);
        resolve(null);
        return;
      }
      try {
        resolve(commitTemp(session.meta, session.key, session.file, session.tmp, size, session.contentType));
      } catch (_) {
        discardWrite(session);
        resolve(null);
      }
    };
    const stream = session.stream;
    if (stream.closed) {
      finalize();
      return;
    }
    stream.once('error', () => {
      session.writeError = true;
    });
    stream.once('close', finalize);
    try {
      stream.end();
    } catch (_) {
      session.writeError = true;
      finalize();
    }
  });
}

function saveBuffer(meta, buffer, contentType) {
  if (!meta || !meta.provider || !meta.id || !Buffer.isBuffer(buffer) || !buffer.length) return null;
  try {
    const dir = cacheDir();
    const normalized = normalizeMeta(meta);
    const key = makeKey(normalized.provider, normalized.id);
    const file = safeFileName(key, audioExtForContentType(contentType));
    const tmp = tempPathFor(dir, file);
    fs.writeFileSync(tmp, buffer);
    return commitTemp(normalized, key, file, tmp, buffer.length, contentType || 'audio/mpeg');
  } catch (_) {
    return null;
  }
}

function list() {
  sweepOrphans();
  const index = readIndex();
  const items = [];
  let totalBytes = 0;
  for (const key of Object.keys(index.items)) {
    const item = index.items[key];
    const file = entryFile(item);
    let stat = null;
    try {
      stat = file ? fs.statSync(file) : null;
    } catch (_) {}
    if (!stat || !stat.isFile()) continue;
    const itemKey = item.key || key;
    totalBytes += stat.size;
    items.push({
      key: itemKey,
      provider: item.provider || '',
      id: item.id || '',
      name: item.name || '',
      artist: item.artist || '',
      album: item.album || '',
      cover: item.cover || '',
      duration: Number(item.duration) || 0,
      size: stat.size,
      savedAt: Number(item.savedAt) || 0,
      lastAccessAt: Number(item.lastAccessAt) || 0,
      url: '/api/audio/cache?key=' + encodeURIComponent(itemKey),
    });
  }
  items.sort((a, b) => (b.lastAccessAt || 0) - (a.lastAccessAt || 0));
  return { limitBytes: LIMIT_BYTES, totalBytes, items };
}

function clear() {
  const dir = cacheDir();
  let removed = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'index.json') continue;
      try {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true });
        removed += 1;
      } catch (_) {}
    }
  } catch (_) {}
  writeIndex({ version: 1, items: {} });
  sweepOrphans();
  return removed;
}

function remove(key, opts) {
  opts = opts || {};
  const k = String(key == null ? '' : key).trim();
  if (!k) return { ok: false, error: '缺少缓存标识', code: 'INVALID_KEY' };
  const index = readIndex();
  const item = index.items[k] || null;
  let fileRemoved = false;
  if (item) {
    const file = entryFile(item);
    delete index.items[k];
    writeIndex(index);
    if (file) {
      try {
        fs.unlinkSync(file);
        fileRemoved = true;
      } catch (_) {}
    }
  }
  sweepOrphans();
  const title = String(opts.title || (item && item.name) || '').trim();
  const artist = String(opts.artist || (item && item.artist) || '').trim();
  const mvRemoved = title && artist ? mvLibrary.removeBySong(title, artist) : [];
  return { ok: true, found: !!item, key: k, fileRemoved, mvRemoved };
}

function serveFile(req, res, filePath, contentType) {
  return serveFileWithRange(req, res, filePath, contentType, { 'Cache-Control': 'no-store' });
}

module.exports = {
  LIMIT_BYTES,
  cacheDir,
  makeKey,
  safeFileName,
  getIndexItem,
  getEntry,
  touch,
  evict,
  beginWrite,
  finishWrite,
  discardWrite,
  saveBuffer,
  list,
  clear,
  remove,
  serveFile,
};
