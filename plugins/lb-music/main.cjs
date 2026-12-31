'use strict';

/**
 * LeagueBuddy 音乐播放器插件后端入口（独立子进程）。
 *
 * 环境变量（宿主注入）：
 *   LB_PLUGIN_ID / LB_PLUGIN_DIR / LB_PLUGIN_DATA_DIR / LB_PLUGIN_CACHE_DIR / LB_PLUGIN_API_VERSION
 *
 * 协议（docs/plugins/README.md 5.3）：
 *   宿主 → 插件：{ type: 'request', id, method, params } / { type: 'event', name, payload }
 *   插件 → 宿主：{ type: 'response', id, result|error } / { type: 'host-request', id, method, params } / { type: 'ui-event', channel, payload }
 *   启动完成：{ type: 'ready' }
 */

const path = require('path');
const fs = require('fs');

const pluginDir = process.env.LB_PLUGIN_DIR || __dirname;
const dataDir = process.env.LB_PLUGIN_DATA_DIR || path.join(pluginDir, 'data');
const cacheDir = process.env.LB_PLUGIN_CACHE_DIR || path.join(pluginDir, 'cache');
const pluginId = process.env.LB_PLUGIN_ID || 'lb-music';

// 必须在 require('NeteaseCloudMusicApi') 之前设置：其匿名 token 文件落在插件 cache/ 内，
// 绝不写系统临时目录（见 node_modules/NeteaseCloudMusicApi/main.js 的 LeagueBuddy 补丁）。
const neteaseTmpDir = path.join(cacheDir, 'netease-tmp');
process.env.LB_NETEASE_TMP_DIR = neteaseTmpDir;
// 让 server/config.cjs 与 main.cjs 使用同一组目录（缺省为插件目录下 data/、cache/）。
process.env.LB_PLUGIN_DIR = pluginDir;
process.env.LB_PLUGIN_DATA_DIR = dataDir;
process.env.LB_PLUGIN_CACHE_DIR = cacheDir;
try {
  fs.mkdirSync(neteaseTmpDir, { recursive: true });
} catch (_) {}

function log(level, message) {
  try {
    const line = `[lb-music][${level}] ${message}`;
    if (level === 'error') console.error(line);
    else console.log(line);
  } catch (_) {}
}

const pendingHostRequests = new Map();
let hostRequestSeq = 0;

function send(message) {
  if (typeof process.send === 'function') {
    try {
      process.send(message);
    } catch (err) {
      log('warn', 'IPC send failed: ' + err.message);
    }
  }
}

function hostRequest(method, params) {
  if (typeof process.send !== 'function') {
    return Promise.reject(Object.assign(new Error('宿主 IPC 不可用'), { code: 'IPC_UNAVAILABLE' }));
  }
  const id = `host-${process.pid}-${++hostRequestSeq}`;
  const timeoutMs = method === 'auth.openWindow' ? 200000 : 15000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHostRequests.delete(id);
      reject(Object.assign(new Error('宿主请求超时：' + method), { code: 'HOST_REQUEST_TIMEOUT' }));
    }, timeoutMs);
    pendingHostRequests.set(id, { resolve, reject, timer });
    send({ type: 'host-request', id, method, params });
  });
}

function handleHostResponse(msg) {
  const pending = pendingHostRequests.get(msg.id);
  if (!pending) return;
  pendingHostRequests.delete(msg.id);
  clearTimeout(pending.timer);
  if (msg.error) {
    const err = new Error((msg.error && msg.error.message) || '宿主请求失败');
    err.code = (msg.error && msg.error.code) || 'HOST_REQUEST_FAILED';
    pending.reject(err);
  } else {
    pending.resolve(msg.result);
  }
}

function emitUiEvent(channel, payload) {
  send({ type: 'ui-event', channel, payload });
}

let service = null;
let shuttingDown = false;

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const [, pending] of pendingHostRequests) {
    clearTimeout(pending.timer);
    try { pending.reject(Object.assign(new Error('插件正在关闭'), { code: 'PLUGIN_SHUTDOWN' })); } catch (_) {}
  }
  pendingHostRequests.clear();
  try {
    if (service && service.server) service.server.close();
  } catch (_) {}
  setTimeout(() => process.exit(code == null ? 0 : code), 30).unref();
}

async function start() {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  let api = null;
  try {
    api = require('NeteaseCloudMusicApi');
  } catch (err) {
    log('error', 'NeteaseCloudMusicApi 加载失败：' + (err && err.stack ? err.stack : err));
  }

  const { createService } = require('./server/app.cjs');
  service = createService({
    dataDir,
    cacheDir,
    pluginDir,
    hostRequest,
    log,
    api,
  });
  service.setUiEventSink(emitUiEvent);

  await new Promise((resolve, reject) => {
    service.server.once('error', reject);
    service.server.listen(0, '127.0.0.1', () => {
      service.server.removeListener('error', reject);
      resolve();
    });
  });
  const address = service.server.address();
  const port = address && address.port;
  const info = {
    port,
    token: service.token,
    baseUrl: `http://127.0.0.1:${port}`,
    pluginId,
    apiVersion: Number(process.env.LB_PLUGIN_API_VERSION || 1),
  };
  log('info', `本地服务已启动：${info.baseUrl}（数据目录 ${dataDir}）`);
  if (typeof process.send !== 'function') {
    // 独立运行（非宿主拉起）时把连接信息打到 stdout，便于开发调试
    console.log('LB_PLUGIN_SERVER_INFO ' + JSON.stringify(info));
  }
  send({ type: 'ready' });

  // ready 后广播一次当前对局内音乐策略，并清理旧版规则参数（失败时安静降级）
  if (service && typeof service.syncInGameRules === 'function') {
    service.syncInGameRules().catch((err) => {
      log('warn', '同步对局音乐策略失败：' + ((err && err.message) || err));
    });
  }

  // 订阅局内事件：后端感知本人阵亡/复活/换局（宿主规则调用能力时也带事件，订阅作为双保险）。
  // 不阻塞 ready，也不因宿主不支持/拒绝而影响插件启动。
  hostRequest('events.subscribe', {
    events: ['game.multikill', 'player.death', 'player.respawn', 'game.started', 'game.ended'],
  })
    .then((res) => {
      if (res && Array.isArray(res.rejected) && res.rejected.length) {
        log('warn', '部分局内事件订阅被拒绝：' + res.rejected.join(', '));
      }
    })
    .catch((err) => {
      log('warn', '订阅局内事件失败（宿主可能不支持或未启用 events:in-game）：' + ((err && err.message) || err));
    });

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'host-response') {
      handleHostResponse(msg);
      return;
    }
    if (msg.type === 'event') {
      const name = String(msg.name || '');
      if (name === 'cache.cleared' || name === 'cache.clear') {
        try {
          service.clearCache();
        } catch (_) {}
      }
      try {
        if (service && typeof service.handleHostEvent === 'function') service.handleHostEvent(name, msg.payload);
      } catch (_) {}
      return;
    }
    if (msg.type !== 'request') return;
    const id = msg.id;
    const method = String(msg.method || '');
    const params = msg.params || {};
    try {
      let result;
      switch (method) {
        case 'server.info':
          result = info;
          break;
        case 'ping':
          result = { ok: true, at: Date.now() };
          break;
        case 'auth.status':
          result = await service.authStatus();
          break;
        case 'qq.login':
          // 后台继续等待宿主登录窗口；8 秒内未完成时返回 { started:true, pending:true }，
          // 结果通过 ui-event 'auth.login' / 'auth.changed' 广播（SDK backend.call 超时 15 秒）。
          result = await service.loginQqWindow();
          break;
        case 'netease.loginWindow':
          result = await service.loginNeteaseWithHostWindow();
          break;
        case 'auth.loginState':
          result = service.loginState();
          break;
        case 'netease.logout':
          result = await service.logoutNetease();
          break;
        case 'qq.logout':
          result = await service.logoutQq();
          break;
        case 'qishui.logout':
          result = await service.logoutQishui();
          break;
        case 'cache.clear':
        case 'onCacheClear':
          result = service.clearCache();
          break;
        case 'deactivate':
          result = { ok: true };
          send({ type: 'response', id, result });
          shutdown(0);
          return;
        case 'rulePackage.exportConfig':
          result = service.exportRulePackageConfig(params && params.packageId);
          break;
        case 'rulePackage.importConfig':
          result = service.importRulePackageConfig(params && params.packageId, params && params.config);
          break;
        case 'eventMusic.getSettings':
          result = service.getEventMusicSettings();
          break;
        case 'eventMusic.setSettings':
          result = service.setEventMusicSettings(params);
          break;
        case 'eventMusic.getBgm':
          result = service.getBgm();
          break;
        default:
          if (method.startsWith('capability.')) {
            result = await service.handleCapability(method.slice('capability.'.length), params);
            break;
          }
          throw Object.assign(new Error('未知方法：' + method), { code: 'METHOD_NOT_FOUND' });
      }
      send({ type: 'response', id, result });
    } catch (err) {
      send({
        type: 'response',
        id,
        error: {
          message: (err && err.message) || '插件后端错误',
          code: (err && err.code) || 'BACKEND_ERROR',
        },
      });
    }
  });
}

process.on('disconnect', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('uncaughtException', (err) => {
  log('error', 'uncaughtException: ' + (err && err.stack ? err.stack : err));
});
process.on('unhandledRejection', (err) => {
  log('error', 'unhandledRejection: ' + (err && err.stack ? err.stack : err));
});

start().catch((err) => {
  log('error', '启动失败：' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
