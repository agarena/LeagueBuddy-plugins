'use strict';

/**
 * 英雄问答（lb-quiz）· 统一本地 HTTP 服务（仅监听 127.0.0.1 随机端口）
 *
 * 一个进程内同时承载两套问答能力（海克斯问答 augment / 出装问答 item），共用同一个
 * HTTP 端口与 token，通过 `mode=augment|item` 区分同名接口；缓存与数据分别落在
 * 注入的 dataDir / cacheDir 子目录内，不写插件目录之外。
 *
 * 接口：
 *   GET  /api/health                                  健康检查
 *   GET  /api/icon?url=...                            图标兼容接口（仅读取本地 cache/icons，不联网）
 *   GET  /api/image?kind=item|champion&id=            图标兼容接口（仅读取本地 cache/images，不联网）
 *   GET/POST /api/quiz/next?mode=augment              海克斯出题（公开题目，不含答案/强度分）
 *   POST /api/quiz/answer?mode=augment                海克斯后端判分 + 解析 + 统计
 *   GET  /api/quiz/stats?mode=augment                 海克斯答题统计
 *   GET  /api/quiz/next?mode=item[&championId=]       出装出题 → { question, serverTime }
 *   GET  /api/champions?mode=augment|item             英雄数据面板：英雄列表
 *   GET  /api/champion/detail?mode=augment|item&id=   英雄数据面板：原始胜率 + 强化/装备排行
 *   GET  /api/card-mode?slot=augment|item             读取卡片当前题型偏好
 *   POST /api/card-mode                               保存卡片当前题型偏好 { slot, mode }
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { ensureDir } = require('./util.cjs');
const { createCardModeStore } = require('./card-mode.cjs');
const { corsHeaders, sendJson, sendError, readBody, tokenMatches } = require('./http-util.cjs');
const {
  STATS_FILE_NAME,
  ANSWER_NOTE,
  MAX_IMAGE_BYTES,
  ALLOWED_IMAGE_TYPES,
  loadChampions,
  createAugmentService,
} = require('./augment-service.cjs');
const { friendlyMessage, createItemService } = require('./item-service.cjs');

const PLUGIN_ID = 'lb-quiz';

/** 解析排除英雄列表（支持数组或逗号分隔字符串） */
function parseExcludeIds(raw) {
  if (Array.isArray(raw)) {
    return raw.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(',')
      .map((part) => Number(String(part).trim()))
      .filter((id) => Number.isInteger(id) && id > 0);
  }
  return [];
}

function createService({
  pluginDir,
  dataDir,
  cacheDir,
  log,
  fetchImpl,
  now = () => Date.now(),
  augmentOptions,
  itemOptions,
} = {}) {
  const logger = typeof log === 'function' ? log : () => {};
  const rootDir = pluginDir || path.join(__dirname, '..');
  const dataRoot = dataDir || path.join(rootDir, 'data');
  const cacheRoot = cacheDir || path.join(rootDir, 'cache');
  ensureDir(dataRoot);
  ensureDir(cacheRoot);
  ensureDir(path.join(cacheRoot, 'opgg'));
  ensureDir(path.join(cacheRoot, 'icons'));
  ensureDir(path.join(cacheRoot, 'images'));

  const token = crypto.randomBytes(24).toString('hex');
  const cardModes = createCardModeStore({ dataDir: dataRoot });

  const augment = createAugmentService({
    pluginDir: rootDir,
    dataDir: dataRoot,
    cacheDir: cacheRoot,
    log: logger,
    fetchImpl,
    now,
    ...(augmentOptions && typeof augmentOptions === 'object' ? augmentOptions : {}),
  });

  const item = createItemService({
    cacheDir: cacheRoot,
    dataDir: dataRoot,
    log: logger,
    fetchImpl,
    now,
    ...(itemOptions && typeof itemOptions === 'object' ? itemOptions : {}),
  });

  function requireMode(url, res, allowed) {
    const mode = url.searchParams.get('mode') || '';
    if (!allowed.includes(mode)) {
      sendError(res, 400, '缺少或无效的 mode 参数', 'INVALID_MODE');
      return null;
    }
    return mode;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pn = url.pathname;
    const method = req.method || 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    if (!pn.startsWith('/api/')) {
      sendError(res, 404, '接口不存在', 'NOT_FOUND');
      return;
    }

    const provided = req.headers['x-lb-token'] || url.searchParams.get('token') || '';
    if (!tokenMatches(provided, token)) {
      sendJson(res, 401, { error: '未授权的访问', message: '未授权的访问', code: 'UNAUTHORIZED' });
      return;
    }

    try {
      if (pn === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          pluginId: PLUGIN_ID,
          modes: ['augment', 'item'],
          time: now(),
        });
        return;
      }
      if (pn === '/api/card-mode') {
        const slot = url.searchParams.get('slot') || '';
        if (method === 'GET') {
          const mode = cardModes.getMode(slot);
          if (!mode) {
            sendError(res, 400, '缺少或无效的 slot 参数', 'INVALID_SLOT');
            return;
          }
          sendJson(res, 200, { slot, mode });
          return;
        }
        if (method === 'POST') {
          const body = await readBody(req);
          const postSlot = body && body.slot;
          const postMode = body && body.mode;
          if (!cardModes.setMode(postSlot, postMode)) {
            sendError(res, 400, 'slot 或 mode 参数无效', 'INVALID_CARD_MODE');
            return;
          }
          sendJson(res, 200, { ok: true, slot: postSlot, mode: postMode });
          return;
        }
        sendError(res, 405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
        return;
      }
      if (pn === '/api/icon') {
        await augment.handleIcon(req, res, url);
        return;
      }
      if (pn === '/api/image') {
        await item.handleImage(req, res, url);
        return;
      }
      if (pn === '/api/quiz/next') {
        const mode = requireMode(url, res, ['augment', 'item']);
        if (!mode) return;
        if (mode === 'augment') {
          if (method !== 'GET' && method !== 'POST') {
            sendError(res, 405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
            return;
          }
          const body = method === 'POST' ? await readBody(req) : {};
          const bodyExclude = parseExcludeIds(
            body && body.excludeChampionIds !== undefined ? body.excludeChampionIds : body && body.exclude
          );
          const queryExclude = parseExcludeIds(
            url.searchParams.get('exclude') || url.searchParams.get('excludeChampionIds') || ''
          );
          const excludeChampionIds = bodyExclude.length ? bodyExclude : queryExclude;
          const question = await augment.nextQuestionQueued({ excludeChampionIds });
          sendJson(res, 200, question);
          return;
        }
        if (method !== 'GET') {
          sendError(res, 405, '请求方法不支持', 'METHOD_NOT_ALLOWED');
          return;
        }
        const championRaw = url.searchParams.get('championId');
        const params = {};
        if (championRaw !== null && championRaw !== '') params.championId = championRaw;
        const itemExclude = parseExcludeIds(
          url.searchParams.get('exclude') || url.searchParams.get('excludeChampionIds') || ''
        );
        if (itemExclude.length) params.excludeChampionIds = itemExclude;
        try {
          const question =
            params.championId !== undefined
              ? await item.generateQuestion(params)
              : await item.nextQueuedQuestion(params);
          sendJson(res, 200, { question, serverTime: now() });
        } catch (err) {
          const status = err && Number.isFinite(Number(err.statusCode)) ? Number(err.statusCode) : 500;
          logger('warn', `[api] /api/quiz/next?mode=item 失败：${(err && err.code) || (err && err.message)}`);
          sendError(res, status, friendlyMessage(err), (err && err.code) || 'QUIZ_FAILED');
        }
        return;
      }
      if (pn === '/api/quiz/answer') {
        const mode = requireMode(url, res, ['augment']);
        if (!mode) return;
        if (method !== 'POST') {
          sendError(res, 405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
          return;
        }
        const body = await readBody(req);
        const result = await augment.answerQuestion(body);
        sendJson(res, 200, result);
        return;
      }
      if (pn === '/api/quiz/stats') {
        const mode = requireMode(url, res, ['augment']);
        if (!mode) return;
        if (method !== 'GET') {
          sendError(res, 405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
          return;
        }
        sendJson(res, 200, augment.stats());
        return;
      }
      if (pn === '/api/champions') {
        const mode = requireMode(url, res, ['augment', 'item']);
        if (!mode) return;
        if (method !== 'GET') {
          sendError(res, 405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
          return;
        }
        if (mode === 'augment') {
          sendJson(res, 200, { champions: augment.championListView() });
          return;
        }
        try {
          const champions = await item.listChampions();
          sendJson(res, 200, { champions });
        } catch (err) {
          const status = err && Number.isFinite(Number(err.statusCode)) ? Number(err.statusCode) : 500;
          sendError(res, status, friendlyMessage(err), (err && err.code) || 'CHAMPIONS_FAILED');
        }
        return;
      }
      if (pn === '/api/champion/detail') {
        const mode = requireMode(url, res, ['augment', 'item']);
        if (!mode) return;
        if (method !== 'GET') {
          sendError(res, 405, '不支持的请求方法', 'METHOD_NOT_ALLOWED');
          return;
        }
        if (mode === 'augment') {
          const id = Number(url.searchParams.get('id'));
          const detail = await augment.championDetail(id);
          sendJson(res, 200, detail);
          return;
        }
        const idRaw = (url.searchParams.get('id') || '').trim();
        try {
          const detail = await item.championDetail(idRaw);
          sendJson(res, 200, detail);
        } catch (err) {
          const status = err && Number.isFinite(Number(err.statusCode)) ? Number(err.statusCode) : 500;
          logger('warn', `[api] /api/champion/detail?mode=item 失败：${(err && err.code) || (err && err.message)}`);
          sendError(res, status, friendlyMessage(err), (err && err.code) || 'CHAMPION_DETAIL_FAILED');
        }
        return;
      }
      sendError(res, 404, '接口不存在', 'NOT_FOUND');
    } catch (err) {
      const status = err && err.statusCode ? err.statusCode : 500;
      const code = (err && err.code) || 'INTERNAL_ERROR';
      if (status >= 500 && code !== 'QUIZ_GENERATION_FAILED' && code !== 'OPGG_UNAVAILABLE') {
        logger('error', `[api] ${pn} 失败：${err && err.stack ? err.stack : err}`);
      }
      if (!res.headersSent) {
        sendError(res, status, (err && err.message) || '服务器内部错误', code);
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch (_) {
          /* ignore */
        }
      }
    }
  });

  server.on('close', () => {
    try {
      augment.stop();
    } catch (_) {
      /* ignore */
    }
    try {
      item.stop();
    } catch (_) {
      /* ignore */
    }
  });

  function clearCache() {
    try {
      augment.resetState();
    } catch (_) {
      /* ignore */
    }
    try {
      item.resetState();
    } catch (_) {
      /* ignore */
    }
    try {
      if (fs.existsSync(cacheRoot)) {
        for (const name of fs.readdirSync(cacheRoot)) {
          fs.rmSync(path.join(cacheRoot, name), { recursive: true, force: true });
        }
      }
      ensureDir(path.join(cacheRoot, 'opgg'));
      ensureDir(path.join(cacheRoot, 'icons'));
      ensureDir(path.join(cacheRoot, 'images'));
    } catch (err) {
      logger('warn', `清空缓存失败：${err && err.message}`);
    }
    return { ok: true };
  }

  function listen() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const address = server.address();
        const port = address && address.port;
        resolve({
          port,
          token,
          baseUrl: `http://127.0.0.1:${port}`,
          pluginId: process.env.LB_PLUGIN_ID || PLUGIN_ID,
          apiVersion: Number(process.env.LB_PLUGIN_API_VERSION || 1),
        });
      });
    });
  }

  function close() {
    try {
      augment.stop();
    } catch (_) {
      /* ignore */
    }
    try {
      item.stop();
    } catch (_) {
      /* ignore */
    }
    return new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  return {
    server,
    token,
    cardModes,
    augment,
    item,
    // 海克斯问答兼容别名（沿用旧插件 service 的顶层方法名）
    opgg: augment.opgg,
    champions: augment.champions,
    statsFile: augment.statsFile,
    nextQuestion: augment.nextQuestion,
    nextQuestionQueued: augment.nextQuestionQueued,
    answerQuestion: augment.answerQuestion,
    stats: augment.stats,
    championListView: augment.championListView,
    championDetail: augment.championDetail,
    clearCache,
    listen,
    close,
  };
}

module.exports = {
  PLUGIN_ID,
  STATS_FILE_NAME,
  ANSWER_NOTE,
  MAX_IMAGE_BYTES,
  ALLOWED_IMAGE_TYPES,
  loadChampions,
  createService,
};
