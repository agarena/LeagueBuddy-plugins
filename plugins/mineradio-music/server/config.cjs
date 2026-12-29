'use strict';

/**
 * 插件路径配置（只允许写 dataDir / cacheDir，全部来自宿主注入环境变量）。
 * 缺省（独立开发运行）为插件目录下 data/、cache/。
 */

const path = require('path');
const fs = require('fs');

const pluginDir = path.resolve(process.env.LB_PLUGIN_DIR || path.join(__dirname, '..'));
const dataDir = path.resolve(process.env.LB_PLUGIN_DATA_DIR || path.join(pluginDir, 'data'));
const cacheDir = path.resolve(process.env.LB_PLUGIN_CACHE_DIR || path.join(pluginDir, 'cache'));

const paths = {
  pluginDir,
  dataDir,
  cacheDir,
  serverDir: __dirname,
  cookiesDir: path.join(dataDir, 'cookies'),
  neteaseCookieFile: path.join(dataDir, 'cookies', 'netease.cookie'),
  qqCookieFile: path.join(dataDir, 'cookies', 'qq.cookie'),
  qishuiCookieFile: path.join(dataDir, 'cookies', 'qishui.cookie'),
  qishuiTokenFile: path.join(dataDir, 'qishui-token.json'),
  qishuiQrConfigFile: path.join(dataDir, 'qishui-qr-login.json'),
  qishuiAssetsDir: path.join(__dirname, 'qishui-auth-v6'),
  storageFile: path.join(dataDir, 'storage.json'),
  fxAutosaveFile: path.join(dataDir, 'current-fx-autosave.json'),
  settingsFile: path.join(dataDir, 'settings.json'),
  visualFile: path.join(dataDir, 'visual.json'),
  recentFile: path.join(dataDir, 'recent.json'),
  lyricsCacheDir: path.join(cacheDir, 'lyrics'),
  imagesCacheDir: path.join(cacheDir, 'images'),
  neteaseTmpDir: path.join(cacheDir, 'netease-tmp'),
  localMusicDir: path.join(dataDir, 'local-music'),
  downloadsDir: path.join(dataDir, 'downloads'),
  audioCacheDir: path.join(cacheDir, 'audio'),
};

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
}

function ensureBaseDirs() {
  ensureDir(dataDir);
  ensureDir(cacheDir);
  ensureDir(paths.cookiesDir);
  ensureDir(paths.lyricsCacheDir);
  ensureDir(paths.imagesCacheDir);
  ensureDir(paths.neteaseTmpDir);
  ensureDir(paths.localMusicDir);
  ensureDir(paths.downloadsDir);
  ensureDir(paths.audioCacheDir);
  const anonToken = path.join(paths.neteaseTmpDir, 'anonymous_token');
  try {
    if (!fs.existsSync(anonToken)) fs.writeFileSync(anonToken, '', 'utf8');
  } catch (_) {}
}

let hostRequestFn = null;

function setHostRequest(fn) {
  hostRequestFn = typeof fn === 'function' ? fn : null;
}

function hostRequest(method, params) {
  if (!hostRequestFn) {
    const err = new Error('宿主未提供请求能力');
    err.code = 'HOST_UNAVAILABLE';
    return Promise.reject(err);
  }
  return hostRequestFn(method, params);
}

let eventSinkFn = null;

function setEventSink(fn) {
  eventSinkFn = typeof fn === 'function' ? fn : null;
}

function emitEvent(channel, payload) {
  if (!eventSinkFn) return;
  try {
    eventSinkFn(channel, payload);
  } catch (_) {}
}

module.exports = { paths, ensureDir, ensureBaseDirs, setHostRequest, hostRequest, setEventSink, emitEvent };
