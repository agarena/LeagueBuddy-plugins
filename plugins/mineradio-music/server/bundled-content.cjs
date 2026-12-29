'use strict';

/**
 * 内置体验内容：插件包 bundled/ 下预置的本地歌单与 MV。
 * 首次启动（或升级后首次启动）复制到 data/local-music/ 与 data/mv/，
 * 已存在的同名目录不覆盖；复制记录写入 data/.bundled-seeded.json，
 * 用户之后删除歌单或 MV 不会在下次启动被重新塞回来。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config.cjs');

const KINDS = [
  { name: 'local-music', dest: () => config.paths.localMusicDir },
  { name: 'mv', dest: () => config.paths.mvDir },
];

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
  if (changed) writeSeeded(state);
  return { copied, skipped };
}

module.exports = { seedBundledContent };
