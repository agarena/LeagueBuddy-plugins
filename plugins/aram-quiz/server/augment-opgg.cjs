'use strict';

/**
 * OP.GG 海克斯大乱斗（ARAM Mayhem）公开接口客户端
 *
 * 接口：
 *   - 强化元数据：GET /api/meta/aram-augments?hl=zh_CN
 *   - 单英雄强化：GET /api/contents/stats/champions/{championId}/aram-augments?hl=zh_CN
 *   - 大乱斗榜单：GET /api/contents/tiers?type=aram_mayhem
 *   - 英雄大乱斗原始胜率：GET /api/kr/champions/aram/{championId}/none（仅取 summary.average_stats）
 *
 * 缓存：<cacheDir>/opgg/*.json（原子写），带 TTL；网络失败时回退到过期缓存。
 * 所有请求都通过注入的 fetchImpl 发出（测试可注入假 fetch，不访问真实外网）。
 */

const path = require('node:path');
const {
  OPGG_HEADERS,
  ensureDir,
  writeJsonAtomic,
  readJsonFile,
  clampInt,
  fetchWithTimeout,
  errorWithCode,
} = require('./util.cjs');

const META_URL = 'https://lol-api-champion.op.gg/api/meta/aram-augments?hl=zh_CN';
const TIERS_URL = 'https://lol-api-champion.op.gg/api/contents/tiers?type=aram_mayhem';
const CHAMPION_AUGMENTS_BASE = 'https://lol-api-champion.op.gg/api/contents/stats/champions/';
const ARAM_CHAMPION_BASE = 'https://lol-api-champion.op.gg/api/kr/champions/aram/';

const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const META_TTL_MS = 24 * 60 * 60 * 1000;
const SUMMARY_TTL_MS = 6 * 60 * 60 * 1000;
const RARITY_SET = new Set([1, 4, 8]);

function championAugmentsUrl(championId) {
  return `${CHAMPION_AUGMENTS_BASE}${championId}/aram-augments?hl=zh_CN`;
}

function championSummaryUrl(championId) {
  return `${ARAM_CHAMPION_BASE}${championId}/none`;
}

function normalizeMeta(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = Number(row && row.id);
    const rarity = Number(row && row.rarity);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id) || !RARITY_SET.has(rarity)) continue;
    const name = typeof row.name === 'string' ? row.name.trim() : '';
    if (!name) continue;
    seen.add(id);
    out.push({
      id,
      name,
      key: typeof row.key === 'string' ? row.key : '',
      rarity,
      largeIcon: typeof row.largeIcon === 'string' ? row.largeIcon : '',
      smallIcon: typeof row.smallIcon === 'string' ? row.smallIcon : '',
      desc: typeof row.desc === 'string' ? row.desc : '',
      tooltip: typeof row.tooltip === 'string' ? row.tooltip : '',
    });
  }
  return out;
}

function normalizeAugmentRows(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = Number(row && row.id);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    const performance = Number(row.performance);
    if (!Number.isFinite(performance) || performance < 0) continue;
    const popular = Number(row.popular);
    const tier = Number(row.tier);
    seen.add(id);
    out.push({
      id,
      tier: Number.isInteger(tier) ? tier : 5,
      performance,
      popular: Number.isFinite(popular) && popular > 0 ? Math.round(popular * 100) / 100 : 0,
    });
  }
  return out;
}

/** 从 /api/kr/champions/aram/{id}/none 响应中取英雄大乱斗原始胜率（无数据返回空数组）。 */
function normalizeChampionSummary(input) {
  // 磁盘缓存命中时传入的是已规范化数组，直接校验后复用
  const rows = Array.isArray(input) ? input : [];
  if (Array.isArray(input)) {
    const out = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const winRate = Number(row.winRate);
      if (!Number.isFinite(winRate) || winRate < 0 || winRate > 1) continue;
      const pickRate = Number(row.pickRate);
      const games = Number(row.games);
      const tier = Number(row.tier);
      const rank = Number(row.rank);
      out.push({
        winRate: Math.round(winRate * 10000) / 10000,
        pickRate:
          Number.isFinite(pickRate) && pickRate >= 0 ? Math.round(pickRate * 10000) / 10000 : 0,
        games: Number.isFinite(games) && games > 0 ? Math.trunc(games) : 0,
        tier: row.tier === null || row.tier === undefined ? null : Number.isFinite(tier) ? tier : null,
        rank: Number.isFinite(rank) && rank > 0 ? Math.trunc(rank) : null,
      });
    }
    return out;
  }
  const stats =
    input && input.data && input.data.summary && input.data.summary.average_stats
      ? input.data.summary.average_stats
      : null;
  if (!stats || typeof stats !== 'object') return [];
  const winRate = Number(stats.win_rate);
  const pickRate = Number(stats.pick_rate);
  const games = Number(stats.play);
  const tier = Number(stats.tier);
  const rank = Number(stats.rank);
  if (!Number.isFinite(winRate) || winRate < 0 || winRate > 1) return [];
  return [
    {
      winRate: Math.round(winRate * 10000) / 10000,
      pickRate: Number.isFinite(pickRate) && pickRate >= 0 ? Math.round(pickRate * 10000) / 10000 : 0,
      games: Number.isFinite(games) && games > 0 ? Math.trunc(games) : 0,
      tier: Number.isFinite(tier) ? tier : null,
      rank: Number.isFinite(rank) && rank > 0 ? Math.trunc(rank) : null,
    },
  ];
}

function normalizeTiers(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const championId = Number(row && (row.champion_id != null ? row.champion_id : row.id));
    if (!Number.isInteger(championId) || championId <= 0 || seen.has(championId)) continue;
    seen.add(championId);
    out.push({
      championId,
      tier: Number(row.tier) || 0,
      rank: Number(row.rank) || 0,
    });
  }
  out.sort((a, b) => a.rank - b.rank || a.championId - b.championId);
  return out;
}

function createOpggClient({
  cacheDir,
  fetchImpl,
  now = () => Date.now(),
  log,
  timeoutMs = 15000,
  ttlMs = DEFAULT_TTL_MS,
  metaTtlMs = META_TTL_MS,
} = {}) {
  const cacheRoot = path.join(cacheDir, 'opgg');
  ensureDir(cacheRoot);
  const memory = new Map();
  let cacheEpoch = 0;
  const logger = typeof log === 'function' ? log : () => {};

  async function requestJson(url, { requireArray = true } = {}) {
    let resp;
    try {
      resp = await fetchWithTimeout(
        fetchImpl,
        url,
        { headers: OPGG_HEADERS, redirect: 'follow' },
        timeoutMs
      );
    } catch (err) {
      const reason =
        err && err.name === 'AbortError' ? '请求超时' : (err && err.message) || '网络错误';
      throw errorWithCode(`请求 OP.GG 失败：${reason}`, 'OPGG_NETWORK_ERROR');
    }
    if (!resp || !resp.ok) {
      try {
        if (resp && resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel();
      } catch (_) {
        /* ignore */
      }
      throw errorWithCode(`OP.GG 返回 HTTP ${resp ? resp.status : '未知'}`, 'OPGG_HTTP_ERROR');
    }
    let json;
    try {
      json = await resp.json();
    } catch (_) {
      throw errorWithCode('OP.GG 返回内容不是合法 JSON', 'OPGG_BAD_JSON');
    }
    if (!json || typeof json !== 'object') {
      throw errorWithCode('OP.GG 返回数据结构异常', 'OPGG_BAD_SHAPE');
    }
    if (requireArray && !Array.isArray(json.data)) {
      throw errorWithCode('OP.GG 返回数据结构异常', 'OPGG_BAD_SHAPE');
    }
    return requireArray ? json.data : json;
  }

  async function cached({ key, file, ttl, loader, normalize, staleFallback = true }) {
    const nowMs = now();
    const mem = memory.get(key);
    if (mem && nowMs - mem.fetchedAt < ttl) {
      return { data: mem.data, fetchedAt: mem.fetchedAt, stale: false, cached: true };
    }
    const disk = readJsonFile(file, null);
    const diskValid =
      disk && Array.isArray(disk.data) && Number.isFinite(Number(disk.fetchedAt));
    if (diskValid && nowMs - Number(disk.fetchedAt) < ttl) {
      const data = normalize(disk.data);
      if (data.length) {
        const entry = { data, fetchedAt: Number(disk.fetchedAt) };
        memory.set(key, entry);
        return { data, fetchedAt: entry.fetchedAt, stale: false, cached: true };
      }
    }
    try {
      const epochAtStart = cacheEpoch;
      const raw = await loader();
      const data = normalize(raw);
      if (!data.length) throw errorWithCode('OP.GG 返回空数据', 'OPGG_EMPTY');
      const fetchedAt = now();
      // 期间缓存被清理（如后台预取与 clearCache 并发）时不再回写内存/磁盘
      if (epochAtStart === cacheEpoch) {
        memory.set(key, { data, fetchedAt });
        try {
          writeJsonAtomic(file, { fetchedAt, data });
        } catch (err) {
          logger('warn', `写入 OP.GG 缓存失败：${err && err.message}`);
        }
      }
      return { data, fetchedAt, stale: false, cached: false };
    } catch (err) {
      if (staleFallback && diskValid) {
        const data = normalize(disk.data);
        if (data.length) {
          memory.set(key, { data, fetchedAt: Number(disk.fetchedAt) });
          logger('warn', `OP.GG 请求失败，回退过期缓存（${key}）：${err && err.message}`);
          return {
            data,
            fetchedAt: Number(disk.fetchedAt),
            stale: true,
            cached: true,
            error: (err && err.message) || String(err),
          };
        }
      }
      throw err;
    }
  }

  async function getMeta({ force = false } = {}) {
    const key = 'meta';
    if (force) memory.delete(key);
    try {
      return await cached({
        key,
        file: path.join(cacheRoot, 'meta-zh_CN.json'),
        ttl: metaTtlMs,
        loader: () => requestJson(META_URL),
        normalize: normalizeMeta,
      });
    } catch (err) {
      logger('warn', `获取 OP.GG 强化元数据失败：${err && err.message}`);
      throw errorWithCode(
        '无法获取 OP.GG 强化符文数据，请检查网络后重试',
        'OPGG_UNAVAILABLE',
        502
      );
    }
  }

  async function getChampionAugments(championId, { force = false } = {}) {
    const id = clampInt(championId, 1, 999999, 0);
    if (!id) throw errorWithCode('无效的英雄编号', 'INVALID_CHAMPION', 400);
    const key = `augments:${id}`;
    if (force) memory.delete(key);
    try {
      return await cached({
        key,
        file: path.join(cacheRoot, `augments-${id}.json`),
        ttl: ttlMs,
        loader: () => requestJson(championAugmentsUrl(id)),
        normalize: normalizeAugmentRows,
      });
    } catch (err) {
      logger('warn', `获取英雄 ${id} 的强化数据失败：${err && err.message}`);
      throw errorWithCode('无法获取该英雄的 OP.GG 强化数据，请稍后重试', 'OPGG_UNAVAILABLE', 502);
    }
  }

  async function getChampionSummary(championId, { force = false } = {}) {
    const id = clampInt(championId, 1, 999999, 0);
    if (!id) throw errorWithCode('无效的英雄编号', 'INVALID_CHAMPION', 400);
    const key = `summary:${id}`;
    if (force) memory.delete(key);
    try {
      return await cached({
        key,
        file: path.join(cacheRoot, `summary-${id}.json`),
        ttl: SUMMARY_TTL_MS,
        loader: () => requestJson(championSummaryUrl(id), { requireArray: false }),
        normalize: normalizeChampionSummary,
      });
    } catch (err) {
      logger('warn', `获取英雄 ${id} 的大乱斗胜率失败：${err && err.message}`);
      throw errorWithCode('无法获取该英雄的大乱斗胜率数据，请稍后重试', 'OPGG_UNAVAILABLE', 502);
    }
  }

  async function getTiers({ force = false } = {}) {
    const key = 'tiers';
    if (force) memory.delete(key);
    try {
      return await cached({
        key,
        file: path.join(cacheRoot, 'tiers-aram_mayhem.json'),
        ttl: ttlMs,
        loader: () => requestJson(TIERS_URL),
        normalize: normalizeTiers,
      });
    } catch (err) {
      logger('warn', `获取 OP.GG 海克斯大乱斗榜单失败，将使用内置英雄池：${err && err.message}`);
      return { data: [], fetchedAt: 0, stale: true, cached: false, error: err && err.message };
    }
  }

  function clearMemory() {
    cacheEpoch += 1;
    memory.clear();
  }

  return {
    cacheRoot,
    getMeta,
    getChampionAugments,
    getChampionSummary,
    getTiers,
    clearMemory,
  };
}

module.exports = {
  META_URL,
  TIERS_URL,
  CHAMPION_AUGMENTS_BASE,
  ARAM_CHAMPION_BASE,
  DEFAULT_TTL_MS,
  META_TTL_MS,
  SUMMARY_TTL_MS,
  championAugmentsUrl,
  championSummaryUrl,
  normalizeMeta,
  normalizeAugmentRows,
  normalizeChampionSummary,
  normalizeTiers,
  createOpggClient,
};
