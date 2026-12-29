'use strict';

/**
 * 本地音乐歌单：<dataDir>/local-music/ 下一级子文件夹 = 一个歌单，
 * 子文件夹只取直接放着的音频文件（嵌套子文件夹忽略）；
 * 根目录直接放的音频文件归入“本地音乐”歌单。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config.cjs');
const { ensureDir } = require('./util.cjs');
const { AUDIO_MIME_BY_EXT } = require('./media.cjs');
const mvLibrary = require('./mv-library.cjs');

const AUDIO_EXTS = Object.keys(AUDIO_MIME_BY_EXT);

function rootDir() {
  const dir = path.join(config.paths.dataDir, 'local-music');
  ensureDir(dir);
  return dir;
}

function isAudioFile(name) {
  const ext = path.extname(String(name || '')).slice(1).toLowerCase();
  return AUDIO_EXTS.includes(ext);
}

function parseTrackName(fileName) {
  const ext = path.extname(fileName);
  const base = ext ? fileName.slice(0, -ext.length) : fileName;
  const idx = base.indexOf(' - ');
  if (idx > 0) {
    const name = base.slice(0, idx).trim();
    const artist = base.slice(idx + 3).trim();
    if (name) return { name, artist };
  }
  return { name: base.trim() || fileName, artist: '' };
}

function makeTrack(relPath) {
  const fileName = relPath.split('/').pop() || relPath;
  const parsed = parseTrackName(fileName);
  return {
    id: 'local:' + encodeURIComponent(relPath),
    provider: 'local',
    source: 'local',
    name: parsed.name,
    artist: parsed.artist,
    album: '',
    cover: '',
    duration: 0,
    localPath: relPath,
  };
}

function listAudioFiles(dir, prefix) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && isAudioFile(entry.name))
    .map((entry) => (prefix ? prefix + '/' + entry.name : entry.name))
    .sort((a, b) => a.localeCompare(b));
}

function listPlaylists() {
  const root = rootDir();
  const playlists = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (_) {}
  const folders = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  for (const folder of folders) {
    const rels = listAudioFiles(path.join(root, folder), folder);
    if (!rels.length) continue;
    playlists.push({ id: folder, name: folder, tracks: rels.map(makeTrack) });
  }
  const rootFiles = listAudioFiles(root, '');
  if (rootFiles.length) {
    playlists.push({ id: '本地音乐', name: '本地音乐', tracks: rootFiles.map(makeTrack) });
  }
  return { root, playlists };
}

function resolveAudioPath(relParam) {
  const root = rootDir();
  const raw = String(relParam == null ? '' : relParam);
  if (!raw || raw.includes('\0')) return { error: 'not_found' };
  const rel = raw.replace(/\\/g, '/');
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return { error: 'forbidden' };
  const full = path.resolve(root, rel);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (full === root || !full.startsWith(rootPrefix)) return { error: 'forbidden' };
  let stat;
  try {
    stat = fs.statSync(full);
  } catch (_) {
    return { error: 'not_found' };
  }
  if (!stat.isFile()) return { error: 'not_found' };
  let realRoot = root;
  let realFull = full;
  try { realRoot = fs.realpathSync(root); } catch (_) {}
  try { realFull = fs.realpathSync(full); } catch (_) {}
  const realPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (!realFull.startsWith(realPrefix)) return { error: 'forbidden' };
  return { full: realFull, ext: path.extname(realFull).slice(1).toLowerCase() };
}

// 读取本地音频同名的 .lrc 歌词（用于背景歌词显示）
function readLyric(relParam) {
  const target = resolveAudioPath(relParam);
  if (target.error === 'forbidden') return { ok: false, error: '路径不允许访问', code: 'FORBIDDEN' };
  if (target.error) return { ok: false, error: '歌词不存在', code: 'NOT_FOUND' };
  const dir = path.dirname(target.full);
  const baseName = path.basename(target.full, path.extname(target.full));
  const lrcPath = path.join(dir, baseName + '.lrc');
  try {
    const st = fs.statSync(lrcPath);
    if (!st.isFile() || st.size > 1024 * 1024) return { ok: false, error: '歌词不存在', code: 'NOT_FOUND' };
    return { ok: true, lyric: fs.readFileSync(lrcPath, 'utf8') };
  } catch (_) {
    return { ok: false, error: '歌词不存在', code: 'NOT_FOUND' };
  }
}

// 删除本地音频及其同名字幕文件，并删除匹配的本地 MV
function deleteAudio(relParam) {
  const target = resolveAudioPath(relParam);
  if (target.error === 'forbidden') return { ok: false, error: '路径无效', code: 'FORBIDDEN' };
  if (target.error) return { ok: false, error: '歌曲不存在', code: 'NOT_FOUND' };
  const full = target.full;
  const dir = path.dirname(full);
  const fileName = path.basename(full);
  const baseName = path.basename(fileName, path.extname(fileName));
  const parsed = parseTrackName(fileName);
  const removed = [];
  try {
    fs.unlinkSync(full);
    removed.push(fileName);
  } catch (_) {
    return { ok: false, error: '删除失败（文件可能正在播放）', code: 'DELETE_FAILED' };
  }
  const sideExts = ['.lrc', '.srt', '.ass', '.vtt'];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) {}
  for (const name of names) {
    const ext = path.extname(name).toLowerCase();
    if (!sideExts.includes(ext)) continue;
    const b = path.basename(name, path.extname(name));
    if (b !== baseName) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      removed.push(name);
    } catch (_) {}
  }
  const mvRemoved = mvLibrary.removeBySong(parsed.name, parsed.artist);
  return { ok: true, removed, mvRemoved };
}

module.exports = {
  AUDIO_EXTS,
  rootDir,
  isAudioFile,
  parseTrackName,
  listPlaylists,
  resolveAudioPath,
  readLyric,
  deleteAudio,
};
