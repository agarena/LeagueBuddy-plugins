'use strict';

/**
 * 英雄问答（aram-quiz）· 海克斯问答服务逻辑（挂载在统一 HTTP 服务上）
 *
 * 负责：海克斯强化出题（后台预取队列 + 缓存）、后端判分、答题统计持久化、
 * 英雄数据（原始大乱斗胜率 + 强化强度排行）。
 * 图标由宿主本地资源协议提供，本服务不再联网下载图片（/api/icon 仅兼容读取本地缓存）。
 * 只允许写 <dataDir>（quiz-stats.json）与 <cacheDir>（opgg/、icons/）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  ensureDir,
  writeJsonAtomic,
  readJsonFile,
  sha1,
  isAllowedIconUrl,
  errorWithCode,
} = require('./util.cjs');
const { corsHeaders, sendJson, sendError } = require('./http-util.cjs');
const { createOpggClient } = require('./augment-opgg.cjs');
const quizLib = require('./augment-quiz.cjs');

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
const QUESTION_MEMORY_LIMIT = 16;
const CHAMPION_POOL_LIMIT = 60;
const STATS_FILE_NAME = 'quiz-stats.json';
// 后台预生成下一题：保持队列里有 2 道待发题目，点击“下一题/换一题”时直接出队
const PREFETCH_TARGET = 2;
const PREFETCH_MAX_AGE_MS = 10 * 60 * 1000;

const ANSWER_NOTE =
  'OP.GG 未公开原始胜率，这里以强度分 performance 作为综合表现/胜率参考；登场率为该强化在该英雄上的选取占比。';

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

function loadChampions(pluginDir, logger) {
  const file = path.join(pluginDir, 'assets', 'champions.json');
  const raw = readJsonFile(file, null);
  const list = raw && Array.isArray(raw.champions) ? raw.champions : [];
  const out = [];
  const seen = new Set();
  for (const row of list) {
    const id = Number(row && row.id);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    const title = typeof row.title === 'string' ? row.title.trim() : '';
    const alias = typeof row.alias === 'string' ? row.alias.trim() : '';
    if (!name || !/^[A-Za-z0-9]+$/.test(alias)) continue;
    seen.add(id);
    out.push({ id, name, title: title || name, alias });
  }
  out.sort((a, b) => a.id - b.id);
  if (!out.length) logger('error', `英雄池为空或无法读取：${file}`);
  return out;
}

function createAugmentService({
  pluginDir,
  dataDir,
  cacheDir,
  log,
  fetchImpl,
  now = () => Date.now(),
  opggOptions,
  quizOptions,
} = {}) {
  const logger = typeof log === 'function' ? log : () => {};
  const rootDir = pluginDir || path.join(__dirname, '..');
  const dataRoot = dataDir || path.join(rootDir, 'data');
  const cacheRoot = cacheDir || path.join(rootDir, 'cache');
  const iconsDir = path.join(cacheRoot, 'icons');
  ensureDir(dataRoot);
  ensureDir(cacheRoot);
  ensureDir(path.join(cacheRoot, 'opgg'));
  ensureDir(iconsDir);

  const statsFile = path.join(dataRoot, STATS_FILE_NAME);
  let stats = quizLib.normalizeStats(readJsonFile(statsFile, null));

  const opgg = createOpggClient({
    cacheDir: cacheRoot,
    fetchImpl,
    now,
    log: logger,
    ...(opggOptions || {}),
  });
  const champions = loadChampions(rootDir, logger);
  const questions = new Map();
  const recentChampionIds = [];

  const rng = quizOptions && typeof quizOptions.rng === 'function' ? quizOptions.rng : Math.random;
  const minGap =
    quizOptions && Number.isFinite(Number(quizOptions.minGap)) ? Number(quizOptions.minGap) : quizLib.MIN_GAP;
  const maxAttempts =
    quizOptions && Number.isInteger(Number(quizOptions.maxChampionAttempts))
      ? Number(quizOptions.maxChampionAttempts)
      : quizLib.MAX_CHAMPION_ATTEMPTS;

  async function candidateChampions() {
    if (!champions.length) return [];
    let ranked = [];
    try {
      const tiers = await opgg.getTiers();
      ranked = tiers && Array.isArray(tiers.data) ? tiers.data : [];
    } catch (_) {
      ranked = [];
    }
    if (!ranked.length) return champions;
    const byId = new Map(champions.map((c) => [c.id, c]));
    const ordered = [];
    const seen = new Set();
    for (const t of ranked) {
      const c = byId.get(Number(t && t.championId));
      if (c && !seen.has(c.id)) {
        seen.add(c.id);
        ordered.push(c);
      }
    }
    for (const c of champions) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        ordered.push(c);
      }
    }
    return ordered.slice(0, CHAMPION_POOL_LIMIT);
  }

  function sanitizePublicQuestion(record) {
    return {
      questionId: record.questionId,
      champion: record.champion,
      rarity: record.rarity,
      options: record.options.map((o) => ({
        id: o.id,
        name: o.name,
        desc: o.desc,
        icon: o.icon,
      })),
      source: { name: 'OP.GG', label: 'OP.GG 海克斯大乱斗数据', stale: record.stale },
    };
  }

  function registerQuestion(record) {
    questions.set(record.questionId, record);
    while (questions.size > QUESTION_MEMORY_LIMIT) {
      const oldest = questions.keys().next().value;
      questions.delete(oldest);
    }
  }

  /** 生成一道完整题目记录（不登记到题目表，供直接出题与后台预生成共用）。 */
  async function buildQuestionRecord(params) {
    const pool = await candidateChampions();
    if (!pool.length) {
      throw errorWithCode('英雄池为空，无法出题', 'NO_CHAMPIONS', 500);
    }
    const generated = await quizLib.generateQuestion({
      champions: pool,
      opgg,
      rng,
      recentChampionIds,
      excludeChampionIds: normalizeExcludeIds(params),
      minGap,
      maxChampionAttempts: maxAttempts,
      log: logger,
    });
    const rarity = quizLib.RARITIES[generated.rarity];
    const questionId = `q-${now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const fullOptions = generated.options.map((opt) => ({
      id: opt.id,
      name: opt.name,
      desc: opt.desc,
      tooltip: opt.tooltip,
      icon: opt.icon,
      performance: Math.round(opt.performance * 100) / 100,
      popular: opt.popular,
      tier: opt.tier,
      tierLabel: opt.tierLabel,
    }));
    const record = {
      questionId,
      createdAt: now(),
      champion: generated.champion,
      rarity: {
        id: rarity.id,
        name: rarity.name,
        label: rarity.label,
        key: rarity.key,
      },
      correctId: generated.correctId,
      gap: generated.gap,
      options: fullOptions,
      answered: null,
      stale: Boolean(generated.stale),
    };
    recentChampionIds.unshift(generated.champion.id);
    while (recentChampionIds.length > quizLib.RECENT_CHAMPION_LIMIT) recentChampionIds.pop();
    return record;
  }

  async function nextQuestion(params) {
    const record = await buildQuestionRecord(params);
    registerQuestion(record);
    return sanitizePublicQuestion(record);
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
          let record;
          try {
            record = await buildQuestionRecord();
          } catch (err) {
            logger('warn', `预生成下一题失败：${(err && err.code) || (err && err.message) || err}`);
            break;
          }
          if (prefetchStopped || epoch !== prefetchEpoch) return;
          prefetched.push({ record, at: now() });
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
        const cid = Number(prefetched[i].record && prefetched[i].record.champion && prefetched[i].record.champion.id);
        if (excludeSet.has(cid)) prefetched.splice(i, 1);
      }
    }
    if (!prefetched.length) return null;
    const record = prefetched.shift().record;
    registerQuestion(record);
    schedulePrefetch();
    return sanitizePublicQuestion(record);
  }

  async function nextQuestionQueued(params) {
    const excludeChampionIds = normalizeExcludeIds(params);
    const excludeSet = new Set(excludeChampionIds);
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
    const record = await buildQuestionRecord({ excludeChampionIds });
    registerQuestion(record);
    schedulePrefetch();
    return sanitizePublicQuestion(record);
  }

  function buildAnswerResult(record) {
    const answered = record.answered;
    return {
      questionId: record.questionId,
      correct: answered.correct,
      correctId: answered.correctId,
      chosenId: answered.chosenId,
      champion: record.champion,
      rarity: record.rarity,
      gap: record.gap,
      explanation: answered.explanation,
      note: answered.note,
      stats: answered.stats,
      options: record.options.map((o) => ({
        id: o.id,
        name: o.name,
        desc: o.desc,
        tooltip: o.tooltip,
        icon: o.icon,
        performance: o.performance,
        popular: o.popular,
        tier: o.tier,
        tierLabel: o.tierLabel,
        isCorrect: o.id === record.correctId,
        isChosen: o.id === answered.chosenId,
      })),
    };
  }

  async function answerQuestion(params) {
    const questionId = typeof (params && params.questionId) === 'string' ? params.questionId.trim() : '';
    const optionId = Number(params && params.optionId);
    if (!questionId) throw errorWithCode('缺少题目编号', 'INVALID_QUESTION', 400);
    if (!Number.isInteger(optionId)) throw errorWithCode('无效的选项', 'INVALID_OPTION', 400);
    const record = questions.get(questionId);
    if (!record) throw errorWithCode('题目已过期，请刷新下一题', 'QUESTION_EXPIRED', 404);
    if (!record.options.some((o) => o.id === optionId)) {
      throw errorWithCode('无效的选项', 'INVALID_OPTION', 400);
    }
    if (!record.answered) {
      const isCorrect = optionId === record.correctId;
      const nextStats = quizLib.recordAnswer(stats, isCorrect);
      try {
        writeJsonAtomic(statsFile, nextStats);
      } catch (err) {
        logger('error', `写入答题统计失败：${err && err.message}`);
        throw errorWithCode('写入答题统计失败，请检查插件数据目录权限', 'PERSIST_FAILED', 500);
      }
      stats = nextStats;
      const correctOption = record.options.find((o) => o.id === record.correctId);
      const distractors = record.options.filter((o) => o.id !== record.correctId);
      const explanation = quizLib.buildExplanation({
        championName: record.champion.name,
        rarityName: record.rarity.name,
        correct: correctOption,
        distractors,
        gap: record.gap,
      });
      record.answered = {
        correct: isCorrect,
        correctId: record.correctId,
        chosenId: optionId,
        explanation,
        note: ANSWER_NOTE,
        stats: quizLib.statsView(stats),
      };
    }
    return buildAnswerResult(record);
  }

  function statsSnapshot() {
    return quizLib.statsView(stats);
  }

  // -------------------------------------------------------------------------
  // 英雄数据面板：英雄列表 + 单英雄原始胜率与强化强度排行
  // -------------------------------------------------------------------------

  function championListView() {
    return champions.map((c) => ({
      id: c.id,
      name: c.name,
      title: c.title,
      alias: c.alias,
      image: quizLib.championImageUrl(c.alias),
    }));
  }

  async function championDetail(championId) {
    const id = Number(championId);
    if (!Number.isInteger(id) || id <= 0) {
      throw errorWithCode('无效的英雄编号', 'INVALID_CHAMPION', 400);
    }
    const champion = champions.find((c) => c.id === id);
    if (!champion) {
      throw errorWithCode('未找到指定英雄', 'CHAMPION_NOT_FOUND', 404);
    }
    const summaryPromise = opgg.getChampionSummary(id).catch((err) => ({ error: err }));
    const [metaRes, augRes, summaryRes] = await Promise.all([
      opgg.getMeta(),
      opgg.getChampionAugments(id),
      summaryPromise,
    ]);
    const metaById = new Map(metaRes.data.map((m) => [m.id, m]));
    const pool = quizLib.buildAugmentPool(augRes.data, metaById);
    pool.sort((a, b) => b.performance - a.performance || b.popular - a.popular || a.id - b.id);
    const augments = pool.map((a) => {
      const rarity = quizLib.RARITIES[a.rarity];
      return {
        id: a.id,
        name: a.name,
        desc: a.desc,
        icon: a.icon,
        rarity: a.rarity,
        rarityName: rarity ? rarity.name : '',
        rarityLabel: rarity ? rarity.label : '',
        rarityKey: rarity ? rarity.key : '',
        performance: Math.round(a.performance * 100) / 100,
        popular: a.popular,
        tier: a.tier,
        tierLabel: a.tierLabel,
      };
    });

    let original = null;
    let originalError = '';
    if (summaryRes && summaryRes.error) {
      originalError = (summaryRes.error && summaryRes.error.message) || '获取英雄胜率失败';
    } else if (summaryRes && Array.isArray(summaryRes.data) && summaryRes.data.length) {
      const s = summaryRes.data[0];
      original = {
        winRate: s.winRate,
        pickRate: s.pickRate,
        games: s.games,
        tier: s.tier,
        rank: s.rank,
        stale: Boolean(summaryRes.stale),
        fetchedAt: summaryRes.fetchedAt,
      };
    }

    return {
      champion: {
        id: champion.id,
        name: champion.name,
        title: champion.title,
        alias: champion.alias,
        image: quizLib.championImageUrl(champion.alias),
      },
      original,
      originalError: originalError || undefined,
      augments,
      note: ANSWER_NOTE,
      source: {
        name: 'OP.GG',
        label: 'OP.GG 海克斯大乱斗数据（韩服）',
        stale: Boolean(metaRes.stale || augRes.stale || (original && original.stale)),
      },
    };
  }

  // -------------------------------------------------------------------------
  // 图标兼容接口（仅读取本地 cache/icons，不再联网下载）
  // -------------------------------------------------------------------------

  async function handleIcon(req, res, url) {
    const target = url.searchParams.get('url') || '';
    if (!isAllowedIconUrl(target)) {
      return sendError(res, 403, '图片地址不在允许列表内', 'URL_NOT_ALLOWED');
    }
    try {
      const hash = sha1(target);
      const cacheBase = path.join(iconsDir, hash);
      const meta = readJsonFile(`${cacheBase}.json`, null);
      if (meta && typeof meta.file === 'string' && path.basename(meta.file) === meta.file) {
        const cachedFile = path.join(iconsDir, meta.file);
        if (fs.existsSync(cachedFile)) {
          const buf = fs.readFileSync(cachedFile);
          res.writeHead(
            200,
            corsHeaders({
              'Content-Type': meta.contentType || 'image/png',
              'Content-Length': buf.length,
              'Cache-Control': 'public, max-age=86400',
              'X-Content-Type-Options': 'nosniff',
            })
          );
          res.end(buf);
          return;
        }
      }
      return sendError(res, 404, '本地未缓存该图标', 'IMAGE_NOT_FOUND');
    } catch (err) {
      logger('warn', `读取本地图标缓存失败：${err && err.message}`);
      if (!res.headersSent) {
        sendError(res, 500, '读取本地图标缓存失败', 'IMAGE_CACHE_ERROR');
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch (_) {
          /* ignore */
        }
      }
    }
  }

  function resetState() {
    resetPrefetch();
    try {
      opgg.clearMemory();
    } catch (_) {
      /* ignore */
    }
  }

  function stop() {
    prefetchStopped = true;
    resetPrefetch();
  }

  return {
    nextQuestion,
    nextQuestionQueued,
    answerQuestion,
    stats: statsSnapshot,
    championListView,
    championDetail,
    handleIcon,
    resetState,
    stop,
    opgg,
    champions,
    statsFile,
  };
}

module.exports = {
  STATS_FILE_NAME,
  ANSWER_NOTE,
  MAX_IMAGE_BYTES,
  ALLOWED_IMAGE_TYPES,
  loadChampions,
  createAugmentService,
};
