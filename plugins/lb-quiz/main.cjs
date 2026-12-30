'use strict';

/**
 * 英雄问答（lb-quiz）· 插件后端入口（独立子进程，Node IPC）
 *
 * 环境变量（宿主注入）：
 *   LB_PLUGIN_ID / LB_PLUGIN_DIR / LB_PLUGIN_DATA_DIR / LB_PLUGIN_CACHE_DIR / LB_PLUGIN_API_VERSION
 *
 * 协议（docs/plugins/README.md 5.3）：
 *   宿主 → 插件：{ type: 'request', id, method, params } / { type: 'event', name, payload }
 *   插件 → 宿主：{ type: 'response', id, result|error } / { type: 'ui-event', channel, payload }
 *   启动完成：{ type: 'ready' }
 *
 * 一个进程内同时提供海克斯问答（augment）与出装问答（item）两套能力，共用一个本地
 * HTTP 服务（127.0.0.1 随机端口 + token），接口通过 `mode=augment|item` 区分。
 * 方法：server.info / ping / quiz.next（params.mode）/ quiz.answer / quiz.stats /
 *       quiz.augment.next / quiz.augment.answer / quiz.augment.stats / quiz.item.next /
 *       cache.clear / onCacheClear / deactivate
 */

const fs = require('node:fs');
const path = require('node:path');
const { createService } = require('./server/app.cjs');

const pluginDir = process.env.LB_PLUGIN_DIR || __dirname;
const dataDir = process.env.LB_PLUGIN_DATA_DIR || path.join(pluginDir, 'data');
const cacheDir = process.env.LB_PLUGIN_CACHE_DIR || path.join(pluginDir, 'cache');
const pluginId = process.env.LB_PLUGIN_ID || 'lb-quiz';

function log(level, message) {
  try {
    const lv = level === 'error' || level === 'warn' ? level : 'info';
    const line = `[${pluginId}][${lv}] ${message}`;
    if (lv === 'error') console.error(line);
    else if (lv === 'warn') console.warn(line);
    else console.log(line);
  } catch (_) {
    /* ignore */
  }
}

function send(message) {
  if (typeof process.send !== 'function' || process.connected === false) return false;
  try {
    process.send(message);
    return true;
  } catch (err) {
    log('warn', `IPC 发送失败：${err && err.message ? err.message : err}`);
    return false;
  }
}

let service = null;
let info = null;
let shuttingDown = false;

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  const finish = () => {
    setTimeout(() => {
      try {
        process.exit(code == null ? 0 : code);
      } catch (_) {
        /* ignore */
      }
    }, 30).unref();
  };
  if (service && typeof service.close === 'function') {
    service
      .close()
      .then(finish)
      .catch(finish);
  } else if (service && service.server) {
    try {
      service.server.close();
    } catch (_) {
      /* ignore */
    }
    finish();
  } else {
    finish();
  }
}

async function start() {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch (err) {
    log('warn', `创建插件目录失败：${err && err.message ? err.message : err}`);
  }

  service = createService({ pluginDir, dataDir, cacheDir, log });
  info = await service.listen();
  log('info', `本地服务已启动：${info.baseUrl}（数据目录 ${dataDir}）`);

  if (typeof process.send !== 'function') {
    // 独立运行（非宿主拉起）时输出连接信息，便于开发调试
    console.log('LB_PLUGIN_SERVER_INFO ' + JSON.stringify(info));
  }
  send({ type: 'ready' });

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'event') {
      const name = String(msg.name || '');
      if (name === 'cache.cleared' || name === 'cache.clear') {
        try {
          service.clearCache();
        } catch (_) {
          /* ignore */
        }
      }
      return;
    }
    if (msg.type !== 'request') return;
    const id = msg.id;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    try {
      let result;
      switch (method) {
        case 'server.info':
          result = info;
          break;
        case 'ping':
          result = { ok: true, at: Date.now() };
          break;
        case 'quiz.next': {
          const mode = params.mode === 'item' ? 'item' : 'augment';
          if (mode === 'item') {
            result = { question: await service.item.generateQuestion(params) };
          } else {
            result = await service.augment.nextQuestionQueued(params);
          }
          break;
        }
        case 'quiz.augment.next':
          result = await service.augment.nextQuestionQueued(params);
          break;
        case 'quiz.augment.answer':
          result = await service.augment.answerQuestion(params);
          break;
        case 'quiz.augment.stats':
        case 'quiz.stats':
          result = service.augment.stats();
          break;
        case 'quiz.answer':
          result = await service.augment.answerQuestion(params);
          break;
        case 'quiz.item.next':
          result = { question: await service.item.generateQuestion(params) };
          break;
        case 'cache.clear':
        case 'onCacheClear':
          result = service.clearCache();
          break;
        case 'deactivate':
          send({ type: 'response', id, result: { ok: true } });
          shutdown(0);
          return;
        default:
          throw Object.assign(new Error(`未知方法：${method}`), { code: 'METHOD_NOT_FOUND' });
      }
      send({ type: 'response', id, result: result === undefined ? null : result });
    } catch (err) {
      const code = (err && err.code) || 'BACKEND_ERROR';
      if (method === 'quiz.next' || method === 'quiz.augment.next' || method === 'quiz.item.next') {
        log('warn', `${method} 失败：${code}`);
      }
      send({
        type: 'response',
        id,
        error: {
          message: (err && err.message) || '插件后端错误',
          code,
        },
      });
    }
  });
}

process.on('disconnect', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('uncaughtException', (err) => {
  log('error', `uncaughtException：${err && err.stack ? err.stack : err}`);
});
process.on('unhandledRejection', (err) => {
  log('error', `unhandledRejection：${err && err.stack ? err.stack : err}`);
});

start().catch((err) => {
  log('error', `启动失败：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
