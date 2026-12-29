'use strict';

/**
 * 本地 MV 库：<dataDir>/mv/ 下一级子文件夹 = 一个 MV 条目。
 * 每个文件夹约定包含：
 *   video.mp4（或文件夹内唯一的 .mp4 文件）
 *   lyrics.lrc（可选）
 *   meta.json：{ title, artist, aliases: [{ title, artist }], durationMs, sourceUrl, note }
 * 只有 title/artist 都齐全的条目才参与匹配；缺 meta.json 或缺视频的文件夹会被忽略。
 * 匹配用 normalizeKey 归一化后做 title+artist 完全相等比较，不依赖文件夹名拆分。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config.cjs');

function mvRoot() {
  return config.paths.mvDir;
}

function normalizeKey(value) {
  return String(value == null ? '' : value)
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '');
}

function makeKey(title, artist) {
  const t = normalizeKey(title);
  const a = normalizeKey(artist);
  if (!t || !a) return '';
  return t + '\u0000' + a;
}

function isMp4Name(name) {
  return /\.mp4$/i.test(String(name || ''));
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// 严格校验 id 是 mvDir 下真实存在的直接子目录 basename（防目录穿越 / 符号链接）
function resolveFolder(id) {
  if (typeof id !== 'string') return null;
  const raw = id;
  if (!raw || raw === '.' || raw === '..') return null;
  if (raw.includes('/') || raw.includes('\\') || raw.includes('\0')) return null;
  if (path.basename(raw) !== raw) return null;
  if (/^[a-zA-Z]:/.test(raw)) return null;

  const root = mvRoot();
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch (_) {
    return null;
  }

  const full = path.join(root, raw);
  let lst;
  try {
    lst = fs.lstatSync(full);
  } catch (_) {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) return null;

  let realFull;
  try {
    realFull = fs.realpathSync(full);
  } catch (_) {
    return null;
  }
  if (!isInside(realRoot, realFull)) return null;
  if (path.dirname(realFull) !== realRoot) return null;

  try {
    if (!fs.statSync(realFull).isDirectory()) return null;
  } catch (_) {
    return null;
  }
  return realFull;
}

function scanFolder(folderPath) {
  let entries;
  try {
    entries = fs.readdirSync(folderPath, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  // 只认真实文件（不跟随符号链接）
  const files = entries.filter((entry) => entry.isFile() && !entry.isSymbolicLink()).map((entry) => entry.name);

  const metaName = files.find((name) => name.toLowerCase() === 'meta.json');
  if (!metaName) return null;

  let meta;
  try {
    const raw = fs.readFileSync(path.join(folderPath, metaName), 'utf8');
    meta = JSON.parse(raw);
  } catch (_) {
    return null;
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;

  const title = typeof meta.title === 'string' ? meta.title.trim() : '';
  const artist = typeof meta.artist === 'string' ? meta.artist.trim() : '';
  if (!title || !artist) return null;

  const mp4Names = files.filter(isMp4Name);
  const videoName =
    mp4Names.find((name) => name.toLowerCase() === 'video.mp4') || (mp4Names.length === 1 ? mp4Names[0] : '');
  if (!videoName) return null;

  const lyricsName = files.find((name) => name.toLowerCase() === 'lyrics.lrc') || '';

  const aliases = [];
  if (Array.isArray(meta.aliases)) {
    for (const item of meta.aliases) {
      if (!item || typeof item !== 'object') continue;
      const t = typeof item.title === 'string' ? item.title.trim() : '';
      const a = typeof item.artist === 'string' ? item.artist.trim() : '';
      if (t && a) aliases.push({ title: t, artist: a });
    }
  }

  const durationNum = Number(meta.durationMs);
  const durationMs = Number.isFinite(durationNum) && durationNum > 0 ? Math.round(durationNum) : 0;

  return {
    meta: {
      title,
      artist,
      aliases,
      durationMs,
      sourceUrl: typeof meta.sourceUrl === 'string' ? meta.sourceUrl : '',
      note: typeof meta.note === 'string' ? meta.note : '',
    },
    videoPath: path.join(folderPath, videoName),
    lyricsPath: lyricsName ? path.join(folderPath, lyricsName) : null,
    hasLyrics: !!lyricsName,
  };
}

function buildEntry(id, scanned) {
  const meta = scanned.meta;
  return {
    id,
    title: meta.title,
    artist: meta.artist,
    durationMs: meta.durationMs,
    videoUrl: '/api/mv/file?id=' + encodeURIComponent(id),
    lyricUrl: scanned.hasLyrics ? '/api/mv/lyric?id=' + encodeURIComponent(id) : '',
  };
}

// 扫描全部有效条目，按目录名排序
function scanAll() {
  let entries;
  try {
    entries = fs.readdirSync(mvRoot(), { withFileTypes: true });
  } catch (_) {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const out = [];
  for (const name of names) {
    const folder = resolveFolder(name);
    if (!folder) continue;
    const scanned = scanFolder(folder);
    if (!scanned) continue;
    out.push({ id: name, scanned });
  }
  return out;
}

function list() {
  return scanAll().map(({ id, scanned }) => buildEntry(id, scanned));
}

function resolve(title, artist) {
  const key = makeKey(title, artist);
  if (!key) return { found: false };
  for (const { id, scanned } of scanAll()) {
    const meta = scanned.meta;
    if (makeKey(meta.title, meta.artist) === key) return { found: true, mv: buildEntry(id, scanned) };
    for (const alias of meta.aliases) {
      if (makeKey(alias.title, alias.artist) === key) return { found: true, mv: buildEntry(id, scanned) };
    }
  }
  return { found: false };
}

function getMv(id) {
  const folder = resolveFolder(id);
  if (!folder) return null;
  const scanned = scanFolder(folder);
  if (!scanned) return null;
  return { meta: scanned.meta, videoPath: scanned.videoPath, lyricsPath: scanned.lyricsPath };
}

function readLyric(id) {
  const mv = getMv(id);
  if (!mv || !mv.lyricsPath) return null;
  try {
    return fs.readFileSync(mv.lyricsPath, 'utf8');
  } catch (_) {
    return null;
  }
}

// 删除与歌曲匹配的全部 MV 文件夹（含其中的 video.mp4 与 lyrics.lrc）
function removeBySong(title, artist) {
  const key = makeKey(title, artist);
  if (!key) return [];
  const removed = [];
  for (const { id, scanned } of scanAll()) {
    const meta = scanned.meta;
    let matched = makeKey(meta.title, meta.artist) === key;
    if (!matched) {
      for (const alias of meta.aliases) {
        if (makeKey(alias.title, alias.artist) === key) { matched = true; break; }
      }
    }
    if (!matched) continue;
    const folder = resolveFolder(id);
    if (!folder) continue;
    try {
      fs.rmSync(folder, { recursive: true, force: true });
      removed.push(id);
    } catch (_) {}
  }
  return removed;
}

module.exports = {
  normalizeKey,
  list,
  resolve,
  getMv,
  readLyric,
  removeBySong,
};
