'use strict';

/**
 * LeagueBuddy 插件桥接：本地存储（原版 localStorage 键值）、旧数据迁移、歌词缓存、
 * FX 自动保存。数据全部落在插件 data/ 与 cache/ 内，并保持与旧版插件文件格式兼容。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config.cjs');
const { readJsonFile, writeFileAtomic, ensureDir } = require('./util.cjs');

const MAX_LYRIC_ENTRY_BYTES = 1024 * 1024;
const MAX_FX_AUTOSAVE_BYTES = 12 * 1024 * 1024;

const VISUAL_PRESET_TO_INDEX = {
  starry: 5,
  emily: 0,
  tunnel: 1,
  planet: 2,
  void: 3,
  vinyl: 4,
  galaxy: 5,
  skull: 6,
  sonic: 7,
  eclipse: 9,
  drizzle: 10,
  flock: 11,
  bloom: 12,
};
const INDEX_TO_VISUAL_PRESET = {
  0: 'emily',
  1: 'tunnel',
  2: 'planet',
  3: 'void',
  4: 'vinyl',
  5: 'galaxy',
  6: 'skull',
  7: 'sonic',
  8: 'sonic',
  9: 'eclipse',
  10: 'drizzle',
  11: 'flock',
  12: 'bloom',
};

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeTrack(track) {
  if (!isPlainObject(track)) return null;
  const providerRaw = String(track.provider || track.source || track.type || '').toLowerCase();
  let provider = 'netease';
  if (providerRaw === 'qq') provider = 'qq';
  else if (providerRaw === 'qishui') provider = 'qishui';
  else if (providerRaw === 'local') provider = 'local';
  else if (providerRaw === 'cache') provider = 'cache';
  const rawId = track.id != null && track.id !== '' ? track.id : (track.mid || track.trackId || track.providerSongId || '');
  const id = String(rawId == null ? '' : rawId).trim();
  if (!id) return null;
  const out = {
    provider,
    id,
    mid: String(track.mid || track.songmid || (provider === 'qq' ? id : '') || ''),
    mediaMid: String(track.mediaMid || track.media_mid || ''),
    qqId: track.qqId || '',
    name: String(track.name || track.title || ''),
    artist: String(track.artist || ''),
    album: String(track.album || ''),
    cover: String(track.cover || ''),
    duration: Number(track.duration || track.dt) || 0,
    fee: track.fee != null ? track.fee : 0,
  };
  if (provider === 'local') {
    out.localPath = String(track.localPath || track.local_path || '');
  }
  if (provider === 'cache') {
    out.cacheKey = String(track.cacheKey || track.cache_key || id);
  }
  if (provider === 'qishui') {
    if (track.trackId) out.trackId = track.trackId;
    if (track.providerSongId) out.providerSongId = track.providerSongId;
    if (track.mixSongId) out.mixSongId = track.mixSongId;
    if (track.hash) out.hash = track.hash;
  }
  if (track.lb_list_id) out.lb_list_id = String(track.lb_list_id);
  if (track.lb_list_title) out.lb_list_title = String(track.lb_list_title);
  return out;
}

function trackKey(track) {
  if (!track) return '';
  if (track.provider === 'qq') return 'qq:' + (track.mid || track.id || '');
  if (track.provider === 'qishui') return 'qishui:' + (track.trackId || track.providerSongId || track.id || '');
  if (track.provider === 'local') return 'local:' + (track.localPath || track.id || '');
  if (track.provider === 'cache') return 'cache:' + (track.cacheKey || track.id || '');
  return 'song:' + (track.id || '');
}

function providerLabel(provider) {
  if (provider === 'qq') return 'QQ 音乐';
  if (provider === 'qishui') return '汽水音乐';
  if (provider === 'local') return '本地音乐';
  if (provider === 'cache') return '播放缓存';
  return '网易云音乐';
}

function readStorageFile() {
  const parsed = readJsonFile(config.paths.storageFile, {});
  return isPlainObject(parsed) ? parsed : {};
}

function writeStorageFile(value) {
  writeFileAtomic(config.paths.storageFile, JSON.stringify(value || {}, null, 2));
}

const EVENT_MUSIC_SETTINGS_KEY = 'lb-event-music:settings';

function normalizeEventMusicSettings(raw) {
  let src = raw;
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch (_) { src = null; }
  }
  if (!isPlainObject(src)) src = {};
  return { pauseInGame: typeof src.pauseInGame === 'boolean' ? src.pauseInGame : true };
}

function getEventMusicSettings(storage) {
  const map = storage && isPlainObject(storage) ? storage : readStorageFile();
  const raw = Object.prototype.hasOwnProperty.call(map, EVENT_MUSIC_SETTINGS_KEY)
    ? map[EVENT_MUSIC_SETTINGS_KEY]
    : null;
  return normalizeEventMusicSettings(raw);
}

function setEventMusicSettings(patch) {
  const storage = readStorageFile();
  const current = getEventMusicSettings(storage);
  const next = { pauseInGame: current.pauseInGame };
  if (patch && typeof patch === 'object' && typeof patch.pauseInGame === 'boolean') {
    next.pauseInGame = patch.pauseInGame;
  }
  storage[EVENT_MUSIC_SETTINGS_KEY] = next;
  writeStorageFile(storage);
  return next;
}

function readSettings() {
  const parsed = readJsonFile(config.paths.settingsFile, {});
  return isPlainObject(parsed) ? parsed : {};
}

function readVisual() {
  const parsed = readJsonFile(config.paths.visualFile, null);
  return isPlainObject(parsed) ? parsed : null;
}

function readRecent() {
  const parsed = readJsonFile(config.paths.recentFile, []);
  return Array.isArray(parsed) ? parsed : [];
}

// ---------------------------------------------------------------------------
// 旧数据 -> 原版前端 localStorage 键
// ---------------------------------------------------------------------------

function buildLastPlaybackSnapshot(settings) {
  settings = settings || {};
  const track = normalizeTrack(settings.track);
  if (!track) return null;
  let queue = Array.isArray(settings.queue) ? settings.queue.map(normalizeTrack).filter(Boolean) : [];
  let currentIdx = Number.isFinite(Number(settings.queueIndex)) ? Math.floor(Number(settings.queueIndex)) : -1;
  if (!queue.length) queue = [track];
  if (!queue[currentIdx] || trackKey(queue[currentIdx]) !== trackKey(track)) {
    const found = queue.findIndex((item) => trackKey(item) === trackKey(track));
    if (found >= 0) currentIdx = found;
    else {
      queue.unshift(track);
      currentIdx = 0;
    }
  }
  const durationMs = Number(settings.durationMs) || Number(track.duration) || 0;
  return {
    version: 1,
    savedAt: Date.now(),
    reason: 'migrated-from-settings-json',
    currentIdx,
    currentTime: 0,
    duration: Math.max(0, durationMs / 1000),
    playing: false,
    current: track,
    queue: queue.slice(0, 120),
  };
}

function buildFxAutosavePayload(visual) {
  if (!isPlainObject(visual)) return null;
  const presetKey = String(visual.preset || '').trim().toLowerCase();
  const presetIndex = Object.prototype.hasOwnProperty.call(VISUAL_PRESET_TO_INDEX, presetKey)
    ? VISUAL_PRESET_TO_INDEX[presetKey]
    : 0;
  const params = isPlainObject(visual.params) ? visual.params : {};
  return {
    currentAutosaveSchema: 'current-fx-autosave-v2',
    autosavedAt: Number(visual.updatedAt) || Date.now(),
    autosaveUser: true,
    autosaveReason: 'migrated-from-visual-json',
    visualPresetSchema: 'skull-preset-v2',
    desktopLyricsSchema: 'desktop-lyrics-v3',
    preset: presetIndex,
    intensity: clampNumber(params.intensity, 0.2, 1.6, 0.85),
    speed: clampNumber(params.speed, 0.2, 2.5, 1),
    backgroundOpacity: clampNumber(params.opacity, 0, 1, 1),
  };
}

function readFxAutosaveFile() {
  const parsed = readJsonFile(config.paths.fxAutosaveFile, null);
  return isPlainObject(parsed) ? parsed : null;
}

function buildListenStatsFromRecent(recent) {
  if (!Array.isArray(recent) || !recent.length) return null;
  const tracks = recent.map(normalizeTrack).filter(Boolean);
  if (!tracks.length) return null;
  const base = Date.now();
  const history = [];
  const songs = {};
  const artists = {};
  tracks.forEach((track, index) => {
    const key = trackKey(track);
    if (!key) return;
    const playedAt = base - index * 1000;
    history.push({
      sessionId: '',
      key,
      id: track.id || '',
      mid: track.mid || '',
      mediaMid: track.mediaMid || '',
      hash: track.hash || '',
      mixSongId: track.mixSongId || '',
      albumId: '',
      providerSongId: track.providerSongId || track.qqId || '',
      spotifyId: '',
      uri: '',
      type: 'song',
      sourceKey: track.provider || '',
      provider: track.provider || '',
      resolvedPlaybackProvider: '',
      name: track.name || '未知歌曲',
      artist: track.artist || '',
      cover: track.cover || '',
      source: providerLabel(track.provider),
      playedAt,
      listenMs: 0,
      completed: false,
      context: null,
    });
    if (!songs[key]) {
      songs[key] = {
        key,
        name: track.name || '未知歌曲',
        artist: track.artist || '',
        cover: track.cover || '',
        source: providerLabel(track.provider),
        plays: 0,
        listenMs: 0,
        completed: 0,
        lastPlayedAt: playedAt,
      };
    }
    songs[key].plays += 1;
    songs[key].lastPlayedAt = Math.max(songs[key].lastPlayedAt, playedAt);
    String(track.artist || '').split(/\s*\/\s*|\s*,\s*|、|&/).forEach((name) => {
      name = String(name || '').trim();
      if (!name) return;
      if (!artists[name]) artists[name] = { name, plays: 0, listenMs: 0, lastPlayedAt: 0 };
      artists[name].plays += 1;
      artists[name].lastPlayedAt = Math.max(artists[name].lastPlayedAt, playedAt);
    });
  });
  return { history, songs, artists, updatedAt: Date.now() };
}

function deriveLegacyStorage() {
  const out = {};
  const settings = readSettings();
  if (Number.isFinite(Number(settings.volume))) {
    out['apex-player-volume'] = String(clampNumber(settings.volume, 0, 1, 0.8));
  }
  const snapshot = buildLastPlaybackSnapshot(settings);
  if (snapshot) out['mineradio-last-playback-v1'] = JSON.stringify(snapshot);

  const fxFile = readFxAutosaveFile();
  if (fxFile) {
    out['mineradio-current-fx-autosave-v1'] = JSON.stringify(fxFile);
  } else {
    const fxPayload = buildFxAutosavePayload(readVisual());
    if (fxPayload) out['mineradio-current-fx-autosave-v1'] = JSON.stringify(fxPayload);
  }

  const listenStats = buildListenStatsFromRecent(readRecent());
  if (listenStats) out['mineradio-listen-stats-v1'] = JSON.stringify(listenStats);
  return out;
}

function getStorage() {
  const stored = readStorageFile();
  return { data: Object.assign({}, deriveLegacyStorage(), stored) };
}

// ---------------------------------------------------------------------------
// 新前端 localStorage 键 -> 旧版文件兼容镜像
// ---------------------------------------------------------------------------

function parseJsonValue(value) {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed;
    } catch (_) {
      return null;
    }
  }
  return isPlainObject(value) || Array.isArray(value) ? value : null;
}

function writeSettings(patch) {
  const current = readSettings();
  const next = Object.assign({}, current, patch);
  if (!next.volume && next.volume !== 0) next.volume = 0.8;
  if (typeof next.muted !== 'boolean') next.muted = !!next.muted;
  if (!next.playMode) next.playMode = 'list';
  writeFileAtomic(config.paths.settingsFile, JSON.stringify(next, null, 2));
}

function writeVisualFromFxPayload(payload) {
  if (!isPlainObject(payload)) return;
  const presetIndex = clampNumber(payload.preset, 0, 12, 0);
  const existing = readVisual() || {};
  const existingParams = isPlainObject(existing.params) ? existing.params : {};
  const nextVisual = {
    version: 1,
    preset: INDEX_TO_VISUAL_PRESET[Math.round(presetIndex)] || 'emily',
    params: {
      intensity: clampNumber(payload.intensity, 0.2, 1.6, clampNumber(existingParams.intensity, 0.2, 1.6, 0.85)),
      speed: clampNumber(payload.speed, 0.2, 2.5, clampNumber(existingParams.speed, 0.2, 2.5, 1)),
      opacity: clampNumber(
        payload.backgroundOpacity != null ? payload.backgroundOpacity : existingParams.opacity,
        0.3,
        1,
        clampNumber(existingParams.opacity, 0.3, 1, 1)
      ),
    },
    updatedAt: Number(payload.autosavedAt) || Date.now(),
  };
  writeFileAtomic(config.paths.visualFile, JSON.stringify(nextVisual, null, 2));
  writeFileAtomic(config.paths.fxAutosaveFile, JSON.stringify(payload));
}

function applySnapshotToSettings(snapshot) {
  if (!isPlainObject(snapshot)) return;
  const current = readSettings();
  const track = normalizeTrack(snapshot.current);
  const patch = {};
  if (track) patch.track = track;
  if (Array.isArray(snapshot.queue)) {
    patch.queue = snapshot.queue.map(normalizeTrack).filter(Boolean).slice(0, 2000);
  }
  if (Number.isFinite(Number(snapshot.currentIdx))) patch.queueIndex = Math.floor(Number(snapshot.currentIdx));
  const durationSec = Number(snapshot.duration);
  if (Number.isFinite(durationSec) && durationSec > 0) {
    patch.durationMs = Math.round(durationSec * 1000);
  } else if (track && track.duration > 0) {
    patch.durationMs = track.duration;
  }
  if (patch.track || patch.queue) {
    if (!Object.prototype.hasOwnProperty.call(patch, 'durationMs')) {
      patch.durationMs = Number(current.durationMs) || (track && track.duration) || 0;
    }
    writeSettings(patch);
  }
}

function applyListenStatsToRecent(state) {
  if (!isPlainObject(state) || !Array.isArray(state.history)) return;
  const mapped = [];
  state.history.slice(0, 50).forEach((record) => {
    if (!isPlainObject(record)) return;
    const track = normalizeTrack({
      provider: record.provider || record.sourceKey,
      id: record.id || record.mid || record.providerSongId,
      mid: record.mid,
      mediaMid: record.mediaMid,
      qqId: record.providerSongId,
      trackId: record.providerSongId,
      providerSongId: record.providerSongId,
      mixSongId: record.mixSongId,
      hash: record.hash,
      name: record.name,
      artist: record.artist,
      cover: record.cover,
      duration: record.duration,
    });
    if (track) mapped.push(track);
  });
  if (!mapped.length) return;
  const seen = new Set();
  const merged = [];
  mapped.concat(readRecent().map(normalizeTrack).filter(Boolean)).forEach((track) => {
    const key = trackKey(track);
    if (!key || seen.has(key)) return;
    seen.add(key);
    merged.push(track);
  });
  writeFileAtomic(config.paths.recentFile, JSON.stringify(merged.slice(0, 50), null, 2));
}

function applyLegacyMirrorForEntry(key, value) {
  if (key === 'apex-player-volume') {
    const volume = Number(value);
    if (Number.isFinite(volume)) writeSettings({ volume: clampNumber(volume, 0, 1, 0.8) });
    return;
  }
  if (key === 'mineradio-last-playback-v1') {
    const snapshot = parseJsonValue(value);
    if (isPlainObject(snapshot)) applySnapshotToSettings(snapshot);
    return;
  }
  if (key === 'mineradio-current-fx-autosave-v1') {
    const payload = parseJsonValue(value);
    if (isPlainObject(payload)) writeVisualFromFxPayload(payload);
    return;
  }
  if (key === 'mineradio-listen-stats-v1') {
    const state = parseJsonValue(value);
    if (isPlainObject(state)) applyListenStatsToRecent(state);
  }
}

function collectStorageEntries(body) {
  const entries = [];
  if (!isPlainObject(body)) return entries;
  if (typeof body.key === 'string') entries.push([body.key, body.value]);
  const lists = [body.items, body.entries];
  lists.forEach((list) => {
    if (!Array.isArray(list)) return;
    list.forEach((item) => {
      if (isPlainObject(item) && typeof item.key === 'string') entries.push([item.key, item.value]);
    });
  });
  [body.data, body.values].forEach((map) => {
    if (!isPlainObject(map)) return;
    Object.keys(map).forEach((key) => entries.push([key, map[key]]));
  });
  return entries.filter(([key]) => typeof key === 'string' && key.length > 0 && key.length <= 512);
}

function setStorage(body) {
  const entries = collectStorageEntries(body);
  if (!entries.length) {
    const err = new Error('缺少存储键值');
    err.statusCode = 400;
    err.code = 'INVALID_STORAGE_PAYLOAD';
    throw err;
  }
  const storage = readStorageFile();
  const keys = [];
  entries.forEach(([key, value]) => {
    keys.push(key);
    if (value === null || value === undefined) {
      delete storage[key];
      return;
    }
    storage[key] = value;
    try {
      applyLegacyMirrorForEntry(key, value);
    } catch (err) {
      console.warn('[lb-storage] legacy mirror failed:', key, err && err.message);
    }
  });
  writeStorageFile(storage);
  return { ok: true, saved: keys.length, keys };
}

// ---------------------------------------------------------------------------
// 歌词缓存（原版 desktopWindow.readLyricCache/writeLyricCache）
// ---------------------------------------------------------------------------

function lyricCacheFile(key) {
  const digest = crypto.createHash('sha256').update(String(key || '')).digest('hex');
  return path.join(config.paths.lyricsCacheDir, digest + '.json');
}

function readLyricCache(key) {
  if (!key) return { ok: true, hit: false };
  try {
    const file = lyricCacheFile(key);
    if (!fs.existsSync(file)) return { ok: true, hit: false };
    const stat = fs.statSync(file);
    if (!stat || stat.size <= 0 || stat.size > MAX_LYRIC_ENTRY_BYTES) return { ok: true, hit: false };
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!record || record.version !== 1 || !isPlainObject(record.payload)) return { ok: true, hit: false };
    return { ok: true, hit: true, payload: record.payload, cachedAt: record.cachedAt || 0 };
  } catch (err) {
    return { ok: false, hit: false, error: (err && err.message) || 'LYRIC_CACHE_READ_FAILED' };
  }
}

function writeLyricCache(key, payload) {
  if (!key || !isPlainObject(payload)) return { ok: false, error: 'INVALID_LYRIC_CACHE_PAYLOAD' };
  try {
    const record = { version: 1, cachedAt: Date.now(), payload };
    const text = JSON.stringify(record);
    if (Buffer.byteLength(text, 'utf8') > MAX_LYRIC_ENTRY_BYTES) return { ok: false, error: 'LYRIC_CACHE_ENTRY_TOO_LARGE' };
    ensureDir(config.paths.lyricsCacheDir);
    writeFileAtomic(lyricCacheFile(key), text);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'LYRIC_CACHE_WRITE_FAILED' };
  }
}

// ---------------------------------------------------------------------------
// FX 自动保存（原版 desktopWindow.readCurrentFxAutosaveSync / saveCurrentFxAutosave）
// ---------------------------------------------------------------------------

function readFxAutosave() {
  const fromFile = readFxAutosaveFile();
  if (fromFile) return { ok: true, payload: fromFile };
  const storage = readStorageFile();
  const fromStorage = parseJsonValue(storage['mineradio-current-fx-autosave-v1']);
  if (isPlainObject(fromStorage)) return { ok: true, payload: fromStorage };
  const fromVisual = buildFxAutosavePayload(readVisual());
  return { ok: true, payload: fromVisual };
}

function saveFxAutosave(body) {
  const payload = isPlainObject(body) && isPlainObject(body.payload) && Object.keys(body).length <= 2
    ? body.payload
    : body;
  if (!isPlainObject(payload)) return { ok: false, error: 'INVALID_AUTOSAVE_PAYLOAD' };
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text, 'utf8') > MAX_FX_AUTOSAVE_BYTES) return { ok: false, error: 'AUTOSAVE_PAYLOAD_TOO_LARGE' };
  try {
    writeVisualFromFxPayload(payload);
    const storage = readStorageFile();
    storage['mineradio-current-fx-autosave-v1'] = text;
    writeStorageFile(storage);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'AUTOSAVE_WRITE_FAILED' };
  }
}

// ---------------------------------------------------------------------------
// 规则包设置导出/导入（宿主 rulePackage.exportConfig / rulePackage.importConfig）
//
// 只包含可跨电脑恢复效果、且不含账号/本机路径的设置：
//   - background：背景视觉/歌词设置（storage.json 的 lb-light-bg:settings）
//   - visual：视觉预设与参数（visual.json / current-fx-autosave.json）
//   - player：音量、静音、播放模式（settings.json）
// 不导出：cookies、汽水 token、github/lastfm token、本地音乐路径/列表、
// 最近播放/听歌统计、缓存、下载目录等机器或账号相关数据。
// ---------------------------------------------------------------------------

const RULE_PACKAGE_ID = 'bgm';
const MAX_RULE_PACKAGE_CONFIG_BYTES = 256 * 1024;
const BG_SETTINGS_STORAGE_KEY = 'lb-light-bg:settings';
const BG_SETTINGS_DEFAULTS = {
  presetId: 'aurora-particles',
  intensity: 1,
  particleCount: 46,
  lyricsEnabled: true,
  lyricsOpacity: 0.42,
  lyricsScale: 1,
  lyricsOffsetX: 50,
  lyricsOffsetY: 58,
  showTranslation: true,
};
const PLAY_MODES = ['list', 'single', 'shuffle'];

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clampRange(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function isValidPresetId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value.trim());
}

// 与前端 ui/light/bridge.js、ui/app/js/controller/lb_panel.js 的 normalizeBgSettings 一致
function normalizeBgSettings(raw) {
  let src = raw;
  if (typeof src === 'string') {
    try { src = JSON.parse(src); } catch (_) { src = null; }
  }
  if (!isPlainObject(src)) src = {};
  const out = {};
  Object.keys(BG_SETTINGS_DEFAULTS).forEach((key) => { out[key] = BG_SETTINGS_DEFAULTS[key]; });
  if (isValidPresetId(src.presetId)) out.presetId = src.presetId.trim();
  out.intensity = clampRange(src.intensity, 0.4, 1.6, BG_SETTINGS_DEFAULTS.intensity);
  out.particleCount = Math.round(clampRange(src.particleCount, 0, 120, BG_SETTINGS_DEFAULTS.particleCount));
  if (typeof src.lyricsEnabled === 'boolean') out.lyricsEnabled = src.lyricsEnabled;
  out.lyricsOpacity = clampRange(src.lyricsOpacity, 0.15, 0.9, BG_SETTINGS_DEFAULTS.lyricsOpacity);
  out.lyricsScale = clampRange(src.lyricsScale, 0.75, 1.35, BG_SETTINGS_DEFAULTS.lyricsScale);
  out.lyricsOffsetX = clampRange(src.lyricsOffsetX, 10, 90, BG_SETTINGS_DEFAULTS.lyricsOffsetX);
  out.lyricsOffsetY = clampRange(src.lyricsOffsetY, 20, 85, BG_SETTINGS_DEFAULTS.lyricsOffsetY);
  if (typeof src.showTranslation === 'boolean') out.showTranslation = src.showTranslation;
  return out;
}

function readBgSettingsFromStorage(storage) {
  const raw = storage && Object.prototype.hasOwnProperty.call(storage, BG_SETTINGS_STORAGE_KEY)
    ? storage[BG_SETTINGS_STORAGE_KEY]
    : null;
  return normalizeBgSettings(raw);
}

function readVisualSnapshot() {
  const visual = readVisual();
  if (visual) {
    const presetKey = String(visual.preset || '').trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VISUAL_PRESET_TO_INDEX, presetKey)) {
      const params = isPlainObject(visual.params) ? visual.params : {};
      return {
        preset: presetKey,
        params: {
          intensity: clampRange(params.intensity, 0.2, 1.6, 0.85),
          speed: clampRange(params.speed, 0.2, 2.5, 1),
          opacity: clampRange(params.opacity, 0.3, 1, 1),
        },
      };
    }
  }
  const fx = readFxAutosaveFile();
  if (fx) {
    const preset = INDEX_TO_VISUAL_PRESET[Math.round(clampRange(fx.preset, 0, 12, 0))];
    if (preset) {
      return {
        preset,
        params: {
          intensity: clampRange(fx.intensity, 0.2, 1.6, 0.85),
          speed: clampRange(fx.speed, 0.2, 2.5, 1),
          opacity: clampRange(fx.backgroundOpacity, 0.3, 1, 1),
        },
      };
    }
  }
  return null;
}

function readPlayerSettingsFromStorage(storage) {
  const raw = storage && Object.prototype.hasOwnProperty.call(storage, 'player-settings')
    ? storage['player-settings']
    : null;
  const parsed = parseJsonValue(raw);
  return isPlainObject(parsed) ? parsed : null;
}

function readPlayerSnapshot(storage) {
  const settings = readSettings();
  let volume = clampRange(settings.volume, 0, 1, 0.8);
  let playMode = PLAY_MODES.includes(settings.playMode) ? settings.playMode : 'list';
  // 当前播放器界面实际使用 storage 的 player-settings（volume 0-100、playmode 0/1/2）
  const playerSettings = readPlayerSettingsFromStorage(storage);
  if (playerSettings) {
    if (isFiniteNumber(playerSettings.volume)) {
      volume = clampRange(playerSettings.volume / 100, 0, 1, volume);
    }
    const mode = Number(playerSettings.playmode);
    if (mode === 0) playMode = 'list';
    else if (mode === 1) playMode = 'shuffle';
    else if (mode === 2) playMode = 'single';
  }
  return {
    volume,
    muted: settings.muted === true,
    playMode,
  };
}

function assertRulePackageId(packageId) {
  if (packageId === undefined || packageId === null || packageId === '') return;
  if (String(packageId).trim() !== RULE_PACKAGE_ID) {
    const err = new Error('不支持的规则包：' + packageId);
    err.code = 'INVALID_PACKAGE_ID';
    throw err;
  }
}

function invalidRulePackageConfig(message) {
  const err = new Error(message || '规则包配置无效');
  err.code = 'INVALID_CONFIG';
  return err;
}

function exportRulePackageConfig(packageId) {
  assertRulePackageId(packageId);
  const storage = readStorageFile();
  const config = {
    version: 1,
    background: readBgSettingsFromStorage(storage),
    player: readPlayerSnapshot(storage),
    eventMusic: { pauseInGame: getEventMusicSettings(storage).pauseInGame },
  };
  const visual = readVisualSnapshot();
  if (visual) config.visual = visual;
  const text = JSON.stringify(config);
  if (Buffer.byteLength(text, 'utf8') > MAX_RULE_PACKAGE_CONFIG_BYTES) {
    const err = new Error('规则包配置过大');
    err.code = 'CONFIG_TOO_LARGE';
    throw err;
  }
  return { ok: true, config };
}

function importRulePackageConfig(packageId, rawConfig) {
  assertRulePackageId(packageId);
  if (!isPlainObject(rawConfig)) throw invalidRulePackageConfig('规则包配置必须是对象');
  let text;
  try {
    text = JSON.stringify(rawConfig);
  } catch (_) {
    throw invalidRulePackageConfig('规则包配置无法序列化');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_RULE_PACKAGE_CONFIG_BYTES) {
    throw invalidRulePackageConfig('规则包配置过大');
  }
  if (rawConfig.version !== 1) {
    throw invalidRulePackageConfig('不支持的规则包配置版本：' + String(rawConfig.version));
  }

  const applied = [];
  const storage = readStorageFile();
  let storageDirty = false;
  let fxPayload = null;

  // 背景视觉/歌词设置
  if (isPlainObject(rawConfig.background)) {
    const bg = rawConfig.background;
    const merged = Object.assign({}, readBgSettingsFromStorage(storage));
    if (isValidPresetId(bg.presetId)) merged.presetId = bg.presetId.trim();
    if (isFiniteNumber(bg.intensity)) merged.intensity = bg.intensity;
    if (isFiniteNumber(bg.particleCount)) merged.particleCount = bg.particleCount;
    if (typeof bg.lyricsEnabled === 'boolean') merged.lyricsEnabled = bg.lyricsEnabled;
    if (isFiniteNumber(bg.lyricsOpacity)) merged.lyricsOpacity = bg.lyricsOpacity;
    if (isFiniteNumber(bg.lyricsScale)) merged.lyricsScale = bg.lyricsScale;
    if (isFiniteNumber(bg.lyricsOffsetX)) merged.lyricsOffsetX = bg.lyricsOffsetX;
    if (isFiniteNumber(bg.lyricsOffsetY)) merged.lyricsOffsetY = bg.lyricsOffsetY;
    if (typeof bg.showTranslation === 'boolean') merged.showTranslation = bg.showTranslation;
    storage[BG_SETTINGS_STORAGE_KEY] = normalizeBgSettings(merged);
    storageDirty = true;
    applied.push('background');
  }

  // 视觉预设与参数（visual.json + current-fx-autosave.json + storage 镜像）
  if (isPlainObject(rawConfig.visual)) {
    const v = rawConfig.visual;
    const presetKey = typeof v.preset === 'string' ? v.preset.trim().toLowerCase() : '';
    if (Object.prototype.hasOwnProperty.call(VISUAL_PRESET_TO_INDEX, presetKey)) {
      const existing = readVisual() || {};
      const existingParams = isPlainObject(existing.params) ? existing.params : {};
      const vp = isPlainObject(v.params) ? v.params : {};
      fxPayload = {
        currentAutosaveSchema: 'current-fx-autosave-v2',
        autosavedAt: Date.now(),
        autosaveUser: true,
        autosaveReason: 'rule-package-import',
        visualPresetSchema: 'skull-preset-v2',
        desktopLyricsSchema: 'desktop-lyrics-v3',
        preset: VISUAL_PRESET_TO_INDEX[presetKey],
        intensity: clampRange(isFiniteNumber(vp.intensity) ? vp.intensity : existingParams.intensity, 0.2, 1.6, 0.85),
        speed: clampRange(isFiniteNumber(vp.speed) ? vp.speed : existingParams.speed, 0.2, 2.5, 1),
        backgroundOpacity: clampRange(isFiniteNumber(vp.opacity) ? vp.opacity : existingParams.opacity, 0.3, 1, 1),
      };
      writeVisualFromFxPayload(fxPayload);
      if (Object.prototype.hasOwnProperty.call(storage, 'mineradio-current-fx-autosave-v1')) {
        storage['mineradio-current-fx-autosave-v1'] = JSON.stringify(fxPayload);
        storageDirty = true;
      }
      applied.push('visual');
    }
  }

  // 播放器偏好（音量/静音/播放模式；保留当前曲目与播放列表）
  if (isPlainObject(rawConfig.player)) {
    const p = rawConfig.player;
    const patch = {};
    if (isFiniteNumber(p.volume)) patch.volume = clampRange(p.volume, 0, 1, 0.8);
    if (typeof p.muted === 'boolean') patch.muted = p.muted;
    if (typeof p.playMode === 'string' && PLAY_MODES.includes(p.playMode)) patch.playMode = p.playMode;
    if (Object.keys(patch).length) {
      writeSettings(patch);
      // 同步当前播放器使用的 player-settings（音量 0-100、播放模式 0/1/2），保留当前曲目 id 等字段
      const existingPs = readPlayerSettingsFromStorage(storage);
      const nextPs = existingPs
        ? Object.assign({}, existingPs)
        : { playmode: 0, volume: 90, nowplaying_track_id: -1 };
      let psChanged = false;
      if (Object.prototype.hasOwnProperty.call(patch, 'volume')) {
        nextPs.volume = Math.round(patch.volume * 100);
        psChanged = true;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'playMode')) {
        nextPs.playmode = patch.playMode === 'single' ? 2 : (patch.playMode === 'shuffle' ? 1 : 0);
        psChanged = true;
      }
      if (psChanged) {
        storage['player-settings'] = nextPs;
        storageDirty = true;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'volume') &&
          Object.prototype.hasOwnProperty.call(storage, 'apex-player-volume')) {
        storage['apex-player-volume'] = String(patch.volume);
        storageDirty = true;
      }
      applied.push('player');
    }
  }

  // 对局内普通音乐设置（进入 BP 后是否暂停）
  if (isPlainObject(rawConfig.eventMusic) && typeof rawConfig.eventMusic.pauseInGame === 'boolean') {
    storage[EVENT_MUSIC_SETTINGS_KEY] = { pauseInGame: rawConfig.eventMusic.pauseInGame };
    storageDirty = true;
    applied.push('eventMusic');
  }

  if (storageDirty) writeStorageFile(storage);
  return { ok: true, applied, fxPayload };
}

module.exports = {
  getStorage,
  setStorage,
  readLyricCache,
  writeLyricCache,
  readFxAutosave,
  saveFxAutosave,
  normalizeTrack,
  getEventMusicSettings,
  setEventMusicSettings,
  exportRulePackageConfig,
  importRulePackageConfig,
  _test: {
    buildLastPlaybackSnapshot,
    buildFxAutosavePayload,
    buildListenStatsFromRecent,
    deriveLegacyStorage,
    VISUAL_PRESET_TO_INDEX,
    INDEX_TO_VISUAL_PRESET,
  },
};
