'use strict';

/**
 * 英雄问答（lb-quiz）· 出装问答服务逻辑（挂载在统一 HTTP 服务上）
 *
 * - 组题调度（缓存 + 失败换英雄 + 兜底；后台预生成下一题）
 * - 英雄数据（原始大乱斗胜率 + 装备胜率排行）
 * - /api/image 兼容接口仅读取本地 cache/images 缓存，不再联网下载图片
 * 缓存写入 <cacheDir>/meta、<cacheDir>/aram、<cacheDir>/images；不写 data/。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const quiz = require('./item-quiz.cjs');
const { corsHeaders, sendJson, sendError } = require('./http-util.cjs');
const { createOpggClient } = require('./item-opgg.cjs');

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const FAILED_CHAMPION_TTL_MS = 5 * 60 * 1000;
const MAX_CHAMPION_ATTEMPTS = 10;
const RECENT_CHAMPION_LIMIT = 6;
const RECENT_AVOID_MIN_POOL = 20;
// 候选英雄数据并发拉取上限（按候选顺序取第一个可行英雄，结果与串行一致）
const CANDIDATE_CONCURRENCY = 4;
// 后台预生成下一题：保持队列里有 2 道待发题目，点击“下一题/换一题”时直接出队
const PREFETCH_TARGET = 2;
const PREFETCH_MAX_AGE_MS = 10 * 60 * 1000;

function readJsonFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return null;
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : null;
  } catch (_) {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      /* ignore */
    }
    throw err;
  }
}

/** 解析排除英雄列表（支持数组或逗号分隔字符串；也接受 params 对象） */
function normalizeExcludeIds(input) {
  let raw = input;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    raw = raw.excludeChampionIds !== undefined ? raw.excludeChampionIds : raw.exclude;
  }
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

function friendlyMessage(err) {
  const code = err && err.code;
  switch (code) {
    case 'UPSTREAM_TIMEOUT':
      return '连接 OP.GG 数据服务超时，请检查网络后重试';
    case 'UPSTREAM_NETWORK_ERROR':
      return '无法连接 OP.GG 数据服务，请检查网络后重试';
    case 'UPSTREAM_HTTP_ERROR':
    case 'UPSTREAM_BAD_RESPONSE':
    case 'UPSTREAM_BAD_JSON':
      return 'OP.GG 数据服务暂时不可用，请稍后重试';
    case 'UPSTREAM_NOT_FOUND':
    case 'UPSTREAM_NO_DATA':
      return 'OP.GG 暂未提供该英雄的大乱斗装备数据';
    case 'NO_QUESTION_AVAILABLE':
      return '暂时没有找到数据足够充分的英雄题目，请稍后重试';
    case 'NO_CHAMPIONS':
      return '暂时无法获取英雄列表，请稍后重试';
    case 'INVALID_CHAMPION_ID':
      return '无效的英雄编号';
    case 'CHAMPION_NOT_FOUND':
      return '未找到指定英雄';
    default:
      return (err && err.message) || '请求失败，请稍后重试';
  }
}

function wrapFriendly(err) {
  const code = (err && err.code) || 'QUIZ_ERROR';
  let status = err && Number.isFinite(Number(err.statusCode)) ? Number(err.statusCode) : 502;
  if (code === 'NO_QUESTION_AVAILABLE' || code === 'NO_CHAMPIONS') status = 503;
  if (code === 'UPSTREAM_TIMEOUT') status = 504;
  if (code === 'UPSTREAM_NETWORK_ERROR') status = 503;
  if (code === 'INVALID_CHAMPION_ID') status = 400;
  if (code === 'CHAMPION_NOT_FOUND') status = 404;
  return quiz.makeError(friendlyMessage(err), code, { statusCode: status });
}

/**
 * @param {object} options
 * @param {string} options.cacheDir 插件 cache/ 目录
 * @param {string} [options.dataDir]
 * @param {function} [options.log] (level, message) => void
 * @param {function} [options.fetchImpl] 可注入 fetch（测试用）
 * @param {function} [options.now] 可注入时钟
 * @param {function} [options.rng] 可注入随机函数
 * @param {object} [options.quizOptions] { minGap, minPlaysList, optionCount }
 */
function createItemService(options) {
  const opts = options || {};
  const cacheDir = opts.cacheDir;
  if (!cacheDir) throw quiz.makeError('缺少 cacheDir', 'INVALID_OPTIONS');
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const fetchImpl =
    typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (...args) => globalThis.fetch(...args);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
  const quizOptions = opts.quizOptions && typeof opts.quizOptions === 'object' ? opts.quizOptions : {};
  const minGap = Number.isFinite(Number(quizOptions.minGap))
    ? Number(quizOptions.minGap)
    : quiz.MIN_WIN_RATE_GAP;
  const optionCount =
    Number.isInteger(quizOptions.optionCount) && quizOptions.optionCount >= 2
      ? quizOptions.optionCount
      : quiz.OPTION_COUNT;
  const minPlaysList =
    Array.isArray(quizOptions.minPlaysList) && quizOptions.minPlaysList.length
      ? quizOptions.minPlaysList.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [quiz.DEFAULT_MIN_PLAYS, quiz.FALLBACK_MIN_PLAYS];

  const imagesDir = path.join(cacheDir, 'images');
  try {
    fs.mkdirSync(imagesDir, { recursive: true });
  } catch (_) {
    /* 目录创建失败在首次写入时会再次尝试并记录日志 */
  }

  const opgg = createOpggClient({ cacheDir, log, fetchImpl, now });
  const recentChampionIds = [];
  const failedChampions = new Map(); // championId -> 失效时间戳

  function markFailed(championId) {
    failedChampions.set(championId, now() + FAILED_CHAMPION_TTL_MS);
    if (failedChampions.size > 200) {
      // 控制内存占用：清理最早过期的条目
      const entries = Array.from(failedChampions.entries()).sort((a, b) => a[1] - b[1]);
      for (let i = 0; i < entries.length - 100; i += 1) failedChampions.delete(entries[i][0]);
    }
  }

  function recordRecentChampion(championId) {
    const idx = recentChampionIds.indexOf(championId);
    if (idx >= 0) recentChampionIds.splice(idx, 1);
    recentChampionIds.unshift(championId);
    if (recentChampionIds.length > RECENT_CHAMPION_LIMIT) recentChampionIds.length = RECENT_CHAMPION_LIMIT;
  }

  async function generateQuestion(params) {
    const p = params && typeof params === 'object' ? params : {};
    const hasChampionParam = p.championId !== undefined && p.championId !== null && p.championId !== '';
    const requestedChampionId = hasChampionParam ? Number(p.championId) : null;
    if (requestedChampionId !== null && (!Number.isInteger(requestedChampionId) || requestedChampionId <= 0)) {
      throw wrapFriendly(quiz.makeError('无效的英雄编号', 'INVALID_CHAMPION_ID', { statusCode: 400 }));
    }

    let rawItems;
    let rawChampions;
    try {
      [rawItems, rawChampions] = await Promise.all([opgg.getItems(), opgg.getChampions()]);
    } catch (err) {
      log('warn', `[quiz] 获取 OP.GG 元数据失败：${(err && err.code) || (err && err.message)}`);
      throw wrapFriendly(err);
    }
    const itemMap = quiz.buildItemMap(rawItems);
    const champions = quiz.normalizeChampions(rawChampions);
    if (!champions.length) {
      throw wrapFriendly(quiz.makeError('OP.GG 英雄列表为空', 'NO_CHAMPIONS', { statusCode: 503 }));
    }

    let order;
    if (requestedChampionId !== null) {
      const found = champions.find((c) => c.id === requestedChampionId);
      if (!found) {
        throw wrapFriendly(quiz.makeError('未找到指定英雄', 'CHAMPION_NOT_FOUND', { statusCode: 404 }));
      }
      order = [found];
    } else {
      const nowMs = now();
      const usable = champions.filter((c) => {
        const until = failedChampions.get(c.id);
        if (until && until > nowMs) return false;
        if (until) failedChampions.delete(c.id);
        return true;
      });
      let pool = usable.length ? usable : champions;
      // 每套题内不重复同一英雄：优先排除本套已出过的英雄；全部被排除时回退，避免整套无法继续
      const excludeSet = new Set(normalizeExcludeIds(p));
      if (excludeSet.size) {
        const filtered = pool.filter((c) => !excludeSet.has(Number(c.id)));
        if (filtered.length) pool = filtered;
      }
      if (recentChampionIds.length) {
        const filtered = pool.filter((c) => !recentChampionIds.includes(c.id));
        if (filtered.length >= RECENT_AVOID_MIN_POOL) pool = filtered;
      }
      order = quiz.shuffle(pool, rng).slice(0, MAX_CHAMPION_ATTEMPTS);
    }

    let networkErrors = 0;
    let lastNetworkError = null;
    // 候选英雄分批并发拉取（每批最多 CANDIDATE_CONCURRENCY 位），仍按候选顺序取第一个可行英雄，
    // 出题规则与串行完全一致，只是减少连续网络等待。
    const batchSize = Math.max(1, Math.min(CANDIDATE_CONCURRENCY, order.length));
    for (let offset = 0; offset < order.length; offset += batchSize) {
      const batch = order.slice(offset, offset + batchSize);
      const results = await Promise.all(
        batch.map(async (champion) => {
          try {
            return { ok: true, aram: await opgg.getChampionAram(champion.id) };
          } catch (err) {
            return { ok: false, err };
          }
        })
      );
      for (let i = 0; i < batch.length; i += 1) {
        const champion = batch[i];
        const result = results[i];
        if (!result.ok) {
          const err = result.err;
          const code = err && err.code;
          if (code === 'UPSTREAM_NETWORK_ERROR' || code === 'UPSTREAM_TIMEOUT') {
            networkErrors += 1;
            lastNetworkError = err;
            if (networkErrors >= 2) {
              log('warn', `[quiz] 大乱斗数据请求连续网络失败：${code}`);
              throw wrapFriendly(err);
            }
            continue;
          }
          markFailed(champion.id);
          log('warn', `[quiz] 跳过英雄 ${champion.id}：${code || (err && err.message)}`);
          continue;
        }
        const aram = result.aram;

        let question = null;
        try {
          question = quiz.buildQuestionForChampion({
            champion,
            aramData: aram.data,
            itemMap,
            rng,
            now: now(),
            options: { minGap, minPlaysList, optionCount },
          });
        } catch (err) {
          log('warn', `[quiz] 构建题目异常（英雄 ${champion.id}）：${err && err.message}`);
          question = null;
        }
        if (!question) {
          markFailed(champion.id);
          continue;
        }
        const check = quiz.validateQuestion(question, {
          itemMap,
          minGap,
          minPlays: question.meta.minPlays,
          optionCount,
        });
        if (!check.ok) {
          log('warn', `[quiz] 题目校验失败（英雄 ${champion.id}）：${check.errors.join('; ')}`);
          markFailed(champion.id);
          continue;
        }
        if (aram.version) question.meta.dataVersion = aram.version;
        if (aram.stale) question.meta.stale = true;
        question.meta.dataUpdatedAt = aram.fetchedAt;
        recordRecentChampion(champion.id);
        failedChampions.delete(champion.id);
        log(
          'info',
          `[quiz] 生成题目：英雄 ${champion.id}（${champion.title || champion.name}），depth=${question.meta.depth}，样本阈值=${question.meta.minPlays}`
        );
        return question;
      }
    }

    if (networkErrors > 0 && networkErrors >= order.length && lastNetworkError) {
      throw wrapFriendly(lastNetworkError);
    }
    throw wrapFriendly(
      quiz.makeError('暂时没有找到数据足够充分的英雄题目，请稍后重试', 'NO_QUESTION_AVAILABLE', { statusCode: 503 })
    );
  }

  // ---- 后台预生成下一题（隐藏网络等待） ----
  const prefetched = [];
  let prefetchPromise = null;
  let prefetchTimer = null;
  let prefetchEpoch = 0;
  let prefetchStopped = false;

  function prunePrefetched() {
    const nowMs = now();
    while (prefetched.length && nowMs - prefetched[0].at > PREFETCH_MAX_AGE_MS) {
      prefetched.shift();
    }
  }

  function kickPrefetch() {
    if (prefetchStopped || prefetchPromise) return;
    if (prefetched.length >= PREFETCH_TARGET) return;
    const epoch = prefetchEpoch;
    let p = null;
    p = (async () => {
      try {
        while (!prefetchStopped && epoch === prefetchEpoch && prefetched.length < PREFETCH_TARGET) {
          let question;
          try {
            question = await generateQuestion({});
          } catch (err) {
            log('warn', `[quiz] 预生成下一题失败：${(err && err.code) || (err && err.message) || err}`);
            break;
          }
          if (prefetchStopped || epoch !== prefetchEpoch) return;
          if (question) prefetched.push({ question, at: now() });
        }
      } finally {
        if (prefetchPromise === p) prefetchPromise = null;
      }
    })();
    prefetchPromise = p;
  }

  function schedulePrefetch() {
    if (prefetchStopped || prefetchTimer) return;
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      kickPrefetch();
    }, 0);
    if (prefetchTimer && typeof prefetchTimer.unref === 'function') prefetchTimer.unref();
  }

  function resetPrefetch() {
    prefetchEpoch += 1;
    prefetched.length = 0;
    prefetchPromise = null;
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
  }

  function takePrefetched(excludeSet) {
    prunePrefetched();
    if (excludeSet && excludeSet.size) {
      for (let i = prefetched.length - 1; i >= 0; i -= 1) {
        const cid = Number(
          prefetched[i].question && prefetched[i].question.champion && prefetched[i].question.champion.id
        );
        if (excludeSet.has(cid)) prefetched.splice(i, 1);
      }
    }
    if (!prefetched.length) return null;
    const question = prefetched.shift().question;
    schedulePrefetch();
    return question;
  }

  async function nextQueuedQuestion(params) {
    const excludeSet = new Set(normalizeExcludeIds(params));
    const ready = takePrefetched(excludeSet);
    if (ready) return ready;
    if (prefetchPromise) {
      const epoch = prefetchEpoch;
      try {
        await prefetchPromise;
      } catch (_) {
        /* 后台预生成失败时走下方直接生成，错误由直接生成抛出 */
      }
      if (epoch === prefetchEpoch) {
        const queued = takePrefetched(excludeSet);
        if (queued) return queued;
      }
    }
    const question = await generateQuestion(params);
    schedulePrefetch();
    return question;
  }

  // ---- 英雄数据面板：英雄列表 + 单英雄原始胜率与装备胜率排行 ----
  function isStandardChampion(champ) {
    const id = Number(champ && champ.id);
    if (!Number.isInteger(id) || id <= 0) return false;
    if (id >= 60000) return false;
    const key = typeof champ.key === 'string' ? champ.key : '';
    if (/^Jade_/i.test(key)) return false;
    return true;
  }

  async function listChampions() {
    const rawChampions = await opgg.getChampions();
    const champions = quiz.normalizeChampions(rawChampions).filter(isStandardChampion);
    return champions.map((c) => ({
      id: c.id,
      key: c.key,
      name: c.name,
      title: c.title,
      imageUrl: c.imageUrl,
    }));
  }

  async function championDetail(championId) {
    const id = Number(championId);
    if (!Number.isInteger(id) || id <= 0) {
      throw wrapFriendly(quiz.makeError('无效的英雄编号', 'INVALID_CHAMPION_ID', { statusCode: 400 }));
    }
    let rawItems;
    let rawChampions;
    try {
      [rawItems, rawChampions] = await Promise.all([opgg.getItems(), opgg.getChampions()]);
    } catch (err) {
      throw wrapFriendly(err);
    }
    const champions = quiz.normalizeChampions(rawChampions).filter(isStandardChampion);
    const champion = champions.find((c) => c.id === id);
    if (!champion) {
      throw wrapFriendly(quiz.makeError('未找到指定英雄', 'CHAMPION_NOT_FOUND', { statusCode: 404 }));
    }
    let aram;
    try {
      aram = await opgg.getChampionAram(id);
    } catch (err) {
      throw wrapFriendly(err);
    }
    const itemMap = quiz.buildItemMap(rawItems);
    const avg =
      aram.data && aram.data.summary && aram.data.summary.average_stats
        ? aram.data.summary.average_stats
        : null;
    let original = null;
    if (avg && typeof avg === 'object') {
      const winRate = Number(avg.win_rate);
      if (Number.isFinite(winRate) && winRate >= 0 && winRate <= 1) {
        const pickRate = Number(avg.pick_rate);
        const games = Number(avg.play);
        const tier = Number(avg.tier);
        const rank = Number(avg.rank);
        original = {
          winRate: Math.round(winRate * 10000) / 10000,
          pickRate: Number.isFinite(pickRate) && pickRate >= 0 ? Math.round(pickRate * 10000) / 10000 : 0,
          games: Number.isFinite(games) && games > 0 ? Math.trunc(games) : 0,
          tier: Number.isFinite(tier) ? tier : null,
          rank: Number.isFinite(rank) && rank > 0 ? Math.trunc(rank) : null,
          stale: Boolean(aram.stale),
          fetchedAt: aram.fetchedAt,
        };
      }
    }
    const ranking = quiz.buildItemRanking(aram.data, itemMap, { optionCount });
    const items = (ranking.items || []).map((it) => ({
      itemId: it.itemId,
      name: it.name,
      imageUrl: it.imageUrl,
      plaintext: it.plaintext || '',
      gold: it.gold,
      winRate: it.winRate,
      win: it.win,
      play: it.play,
      pickRate: it.pickRate,
      depth: it.depth,
    }));
    return {
      champion: {
        id: champion.id,
        key: champion.key,
        name: champion.name,
        title: champion.title,
        imageUrl: champion.imageUrl,
      },
      original,
      items,
      meta: {
        source: 'OP.GG',
        region: 'kr',
        mode: 'aram',
        depth: ranking.depth,
        minPlays: ranking.minPlays,
        stale: Boolean(aram.stale),
        fetchedAt: aram.fetchedAt,
      },
      note: '胜率与出场率来自 OP.GG 韩服大乱斗数据；装备排行按与出题相同的过滤规则（常用成装、同出装阶段、样本量达标）按胜率从高到低排序。',
    };
  }

  function serveImageBuffer(res, buffer, contentType) {
    res.writeHead(
      200,
      corsHeaders({
        'Content-Type': contentType,
        'Content-Length': buffer.length,
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      })
    );
    res.end(buffer);
  }

  // 兼容接口：只读取本地 cache/images，不再解析上游地址或联网下载图片
  async function handleImage(req, res, url) {
    if ((req.method || 'GET') !== 'GET') return sendError(res, 405, '请求方法不支持', 'METHOD_NOT_ALLOWED');
    const kind = url.searchParams.get('kind') || '';
    const idRaw = (url.searchParams.get('id') || '').trim();
    if (kind !== 'item' && kind !== 'champion') {
      return sendError(res, 400, '不支持的图片类型', 'INVALID_IMAGE_KIND');
    }
    if (!/^[1-9][0-9]{0,8}$/.test(idRaw)) {
      return sendError(res, 400, '无效的图片编号', 'INVALID_IMAGE_ID');
    }
    const id = Number(idRaw);

    const hash = crypto.createHash('sha1').update(`${kind}:${id}`).digest('hex');
    const binFile = path.join(imagesDir, `${hash}.bin`);
    const metaFile = path.join(imagesDir, `${hash}.json`);
    const cachedMeta = readJsonFile(metaFile);
    if (
      cachedMeta &&
      typeof cachedMeta.contentType === 'string' &&
      cachedMeta.contentType.startsWith('image/')
    ) {
      try {
        if (fs.existsSync(binFile)) {
          const buf = fs.readFileSync(binFile);
          if (buf.length > 0 && buf.length <= MAX_IMAGE_BYTES) {
            serveImageBuffer(res, buf, cachedMeta.contentType);
            return;
          }
        }
      } catch (_) {
        /* 本地缓存读取失败按未命中处理 */
      }
    }
    return sendError(res, 404, '本地未缓存该图片', 'IMAGE_NOT_FOUND');
  }

  function resetState() {
    resetPrefetch();
    opgg.clearMemoryCache();
    failedChampions.clear();
    recentChampionIds.length = 0;
  }

  function stop() {
    prefetchStopped = true;
    resetPrefetch();
  }

  return {
    cacheDir,
    imagesDir,
    generateQuestion,
    nextQueuedQuestion,
    listChampions,
    championDetail,
    handleImage,
    resetState,
    stop,
    _opgg: opgg,
  };
}

module.exports = {
  MAX_IMAGE_BYTES,
  FAILED_CHAMPION_TTL_MS,
  MAX_CHAMPION_ATTEMPTS,
  CANDIDATE_CONCURRENCY,
  PREFETCH_TARGET,
  friendlyMessage,
  createItemService,
};
