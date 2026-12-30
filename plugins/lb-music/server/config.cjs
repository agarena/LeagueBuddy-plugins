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
  localMusicGuideFile: path.join(dataDir, 'local-music', '使用说明.md'),
  mvDir: path.join(dataDir, 'mv'),
  downloadsDir: path.join(dataDir, 'downloads'),
  audioCacheDir: path.join(cacheDir, 'audio'),
};

const LOCAL_MUSIC_GUIDE = [
  '# 本地音乐使用说明',
  '',
  '把音频文件放进这个文件夹（local-music），播放器会自动扫描并显示为本地歌单。',
  '',
  '## 怎么放',
  '',
  '- 每个子文件夹就是一个本地歌单，歌单名就是文件夹名。',
  '- 直接放在本文件夹根目录的音频，会归入「本地音乐」歌单。',
  '- 只读取子文件夹里直接放着的音频文件；不支持嵌套文件夹，嵌套子目录会被忽略。',
  '',
  '## 支持格式',
  '',
  'mp3、flac、m4a、aac、wav、ogg、opus。',
  '',
  '## 推荐命名',
  '',
  '- 推荐命名为：`歌名 - 歌手.mp3`（歌名和歌手之间用一个空格 + 横杠 + 空格分隔）。',
  '- 例如：`孤勇者 - 陈奕迅.mp3`。',
  '- 文件名里没有横杠时，整个文件名（去掉扩展名）会当作歌名，歌手留空。',
  '- 歌名或歌手里本身带横杠时，以第一个「 - 」为分隔。',
  '',
  '## 提示',
  '',
  '- 这个文件只是说明，可以按自己的习惯修改，播放器不会覆盖它。',
  '- 增删文件后，刷新歌单即可看到变化。',
  '',
].join('\n');

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
}

function ensureLocalMusicGuide() {
  ensureDir(paths.localMusicDir);
  try {
    if (!fs.existsSync(paths.localMusicGuideFile)) {
      fs.writeFileSync(paths.localMusicGuideFile, LOCAL_MUSIC_GUIDE, 'utf8');
    }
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
  ensureLocalMusicGuide();
  ensureDir(paths.mvDir);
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

module.exports = {
  paths,
  LOCAL_MUSIC_GUIDE,
  ensureDir,
  ensureLocalMusicGuide,
  ensureBaseDirs,
  setHostRequest,
  hostRequest,
  setEventSink,
  emitEvent,
};
