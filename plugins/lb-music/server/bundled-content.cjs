'use strict';

/**
 * 内置体验内容：插件包 bundled/ 下预置的本地歌单与 MV。
 * 首次启动（或升级后首次启动）复制到 data/local-music/ 与 data/mv/，
 * 已存在的同名目录不覆盖；复制记录写入 data/.bundled-seeded.json，
 * 用户之后删除歌单或 MV 不会在下次启动被重新塞回来。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config.cjs');

const KINDS = [
  { name: 'local-music', dest: () => config.paths.localMusicDir },
  { name: 'mv', dest: () => config.paths.mvDir },
];

// 2.0.20 起在已有内置歌单里追加的文件。老用户 data 里已有目录标记，
// 不会再整目录复制；这里按文件级标记逐个补拷新增文件。
const SUPPLEMENT_FILES = [
  { kind: 'local-music', dir: '联盟音乐', file: '生来惹火 - K／DA.mp3' },
  { kind: 'local-music', dir: '联盟音乐', file: '生来惹火 - K／DA.lrc' },
];

// 2.1.3 起《孤勇者》内置音频与歌词统一换成酷狗音乐 4:16 官方版（同源对齐）；
// 仅当用户数据里的文件仍是历史内置版本时才覆盖，用户自行改过的不动。
const BUNDLED_REFRESH = [
  {
    kind: 'local-music',
    dir: '联盟音乐',
    file: '孤勇者 - 陈奕迅.mp3',
    oldSha256s: [
      '7493a45af9976033d188e91bcbd21189ca39606d2fd5471009c1545b9181d065',
    ],
  },
  {
    kind: 'local-music',
    dir: '联盟音乐',
    file: '孤勇者 - 陈奕迅.lrc',
    oldSha256s: [
      '8bb1aef98e000b26bbbde4dad6d59bbce83b2e36284eddc07b60ca0a85ad5924',
      '7e4d866ce056a096a27ed75a2e60e2c3d17ab0db640435c882f30a1edcfdbcb4',
    ],
  },
];

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (_) {
    return '';
  }
}

function markerPath() {
  return path.join(config.paths.dataDir, '.bundled-seeded.json');
}

function readSeeded() {
  try {
    const raw = fs.readFileSync(markerPath(), 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object' && data.items && typeof data.items === 'object') return data;
  } catch (_) {}
  return { items: {} };
}

function writeSeeded(data) {
  try {
    fs.mkdirSync(config.paths.dataDir, { recursive: true });
    const file = markerPath();
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) {
    try {
      const tmp = markerPath() + '.tmp-' + process.pid;
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch (_) {}
  }
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function copyDirFresh(src, dest) {
  const parent = path.dirname(dest);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = dest + '.seed-tmp-' + process.pid;
  try {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    copyTree(src, tmp);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    throw err;
  }
}

function seedBundledContent() {
  const bundledRoot = path.join(config.paths.pluginDir, 'bundled');
  if (!fs.existsSync(bundledRoot)) return { copied: 0, skipped: 0 };
  const state = readSeeded();
  let copied = 0;
  let skipped = 0;
  let changed = false;
  for (const kind of KINDS) {
    const srcBase = path.join(bundledRoot, kind.name);
    if (!fs.existsSync(srcBase)) continue;
    let entries = [];
    try { entries = fs.readdirSync(srcBase, { withFileTypes: true }); } catch (_) { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const key = kind.name + ':' + entry.name;
      if (state.items[key]) {
        skipped += 1;
        continue;
      }
      const destBase = kind.dest();
      const destDir = path.join(destBase, entry.name);
      if (fs.existsSync(destDir)) {
        state.items[key] = { at: Date.now(), existing: true };
        changed = true;
        skipped += 1;
        continue;
      }
      try {
        copyDirFresh(path.join(srcBase, entry.name), destDir);
        state.items[key] = { at: Date.now() };
        changed = true;
        copied += 1;
      } catch (_) {
        // 单个内置目录复制失败不影响插件启动，下次启动会重试
      }
    }
  }
  // 已有内置歌单补拷新增文件（2.0.20 起）：只在目录标记已存在、文件级标记缺失时处理。
  // 歌单目录已被用户删掉则不重建，只写标记跳过；单首文件被删后也不会在下次启动塞回来。
  for (const item of SUPPLEMENT_FILES) {
    const dirKey = item.kind + ':' + item.dir;
    const fileKey = dirKey + '/' + item.file;
    if (!state.items[dirKey] || state.items[fileKey]) continue;
    const kindDef = KINDS.find((k) => k.name === item.kind);
    if (!kindDef) continue;
    const destDir = path.join(kindDef.dest(), item.dir);
    if (!fs.existsSync(destDir)) {
      state.items[fileKey] = { at: Date.now(), skipped: 'dir-removed' };
      changed = true;
      continue;
    }
    const srcFile = path.join(bundledRoot, item.kind, item.dir, item.file);
    if (!fs.existsSync(srcFile)) continue;
    const destFile = path.join(destDir, item.file);
    if (fs.existsSync(destFile)) {
      state.items[fileKey] = { at: Date.now(), existing: true };
      changed = true;
      continue;
    }
    try {
      fs.copyFileSync(srcFile, destFile);
      state.items[fileKey] = { at: Date.now() };
      changed = true;
      copied += 1;
    } catch (_) {
      // 复制失败不写标记，下次启动重试
    }
  }
  for (const item of BUNDLED_REFRESH) {
    const kindDef = KINDS.find((k) => k.name === item.kind);
    if (!kindDef) continue;
    const destFile = path.join(kindDef.dest(), item.dir, item.file);
    if (!fs.existsSync(destFile)) continue;
    if (!item.oldSha256s.includes(sha256File(destFile))) continue;
    const srcFile = path.join(bundledRoot, item.kind, item.dir, item.file);
    if (!fs.existsSync(srcFile)) continue;
    try {
      const tmpFile = destFile + '.tmp-' + process.pid;
      fs.copyFileSync(srcFile, tmpFile);
      fs.renameSync(tmpFile, destFile);
      copied += 1;
    } catch (_) {
      try {
        const tmpFile = destFile + '.tmp-' + process.pid;
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch (_) {}
    }
  }
  // 2.0.18 曾内置「联盟经典」歌单，2.0.19 起改为「联盟音乐」；
  // 仅当旧歌单里只有我们当年放进去的那首歌时才自动移除，避免误删用户自己的文件。
  const legacyKey = 'local-music:联盟经典';
  if (state.items[legacyKey]) {
    const legacyDir = path.join(config.paths.localMusicDir, '联盟经典');
    const newDir = path.join(config.paths.localMusicDir, '联盟音乐');
    if (fs.existsSync(legacyDir) && fs.existsSync(newDir)) {
      try {
        const entries = fs.readdirSync(legacyDir, { withFileTypes: true });
        const onlyBundled = entries.every((e) => e.isFile() && !e.isSymbolicLink() && e.name === '孤勇者 - 陈奕迅.mp3');
        if (onlyBundled) {
          fs.rmSync(legacyDir, { recursive: true, force: true });
          delete state.items[legacyKey];
          changed = true;
        }
      } catch (_) {}
    }
  }
  // 2.0.18 曾给孤勇者内置过测试 MV；现在内置歌曲只用律动，不再带 MV。
  // 仅当目录内容确实是我们当年放进去的那套测试素材时才移除。
  const legacyMvKey = 'mv:孤勇者 - 陈奕迅';
  if (state.items[legacyMvKey]) {
    const mvDir = path.join(config.paths.mvDir, '孤勇者 - 陈奕迅');
    if (fs.existsSync(mvDir)) {
      try {
        const entries = fs.readdirSync(mvDir, { withFileTypes: true });
        const names = new Set(entries.filter((e) => e.isFile() && !e.isSymbolicLink()).map((e) => e.name));
        const allowed = new Set(['video.mp4', 'lyrics.lrc', 'meta.json']);
        let ours = entries.length > 0 && entries.every((e) => e.isFile() && !e.isSymbolicLink() && allowed.has(e.name));
        if (ours) {
          try {
            const meta = JSON.parse(fs.readFileSync(path.join(mvDir, 'meta.json'), 'utf8'));
            ours = !!(meta && meta.title === '孤勇者' && meta.artist === '陈奕迅');
          } catch (_) { ours = false; }
        }
        if (ours) {
          fs.rmSync(mvDir, { recursive: true, force: true });
          delete state.items[legacyMvKey];
          changed = true;
        }
      } catch (_) {}
    }
  }
  if (changed) writeSeeded(state);
  return { copied, skipped };
}

module.exports = { seedBundledContent };
