'use strict';

/**
 * OP.GG 数据客户端：装备元数据、英雄元数据、英雄大乱斗（ARAM）装备统计。
 *
 * - 全部请求带合理 User-Agent / Origin / Referer，带超时与错误处理。
 * - 元数据缓存 24 小时、英雄大乱斗统计缓存 6 小时，落在 <cacheDir>/ 下；
 *   接口失败时若存在过期缓存则退回使用过期缓存（stale fallback）。
 * - 图片地址白名单：只允许 https://opgg-static.akamaized.net/...（防 SSRF）。
 */

const fs = require('fs');
const path = require('path');

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const OPGG_ORIGIN = 'https://op.gg';
const OPGG_REFERER = 'https://op.gg/lol/champions';
const BASE_URL = 'https://lol-api-champion.op.gg';
const ITEMS_URL = `${BASE_URL}/api/meta/items?hl=zh_CN`;
const CHAMPIONS_URL = `${BASE_URL}/api/meta/champions?hl=zh_CN`;
const ARAM_URL = (championId) => `${BASE_URL}/api/kr/champions/aram/${championId}/none?is_more=true`;

const META_TTL_MS = 24 * 60 * 60 * 1000;
const ARAM_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const ALLOWED_IMAGE_HOSTS = ['opgg-static.akamaized.net'];
const MIN_ITEMS_COUNT = 20;
const MIN_CHAMPIONS_COUNT = 5;

function makeError(message, code, extra) {
  const err = new Error(message);
  err.code = code || 'OPGG_ERROR';
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

function isAllowedImageUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch (_) {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return ALLOWED_IMAGE_HOSTS.includes(host);
}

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

function writeJsonFileAtomic(file, value) {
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

function trimItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const goldTotal = raw.gold && typeof raw.gold === 'object' ? Number(raw.gold.total) : Number(raw.gold);
  const mapIds =
    raw.availability && Array.isArray(raw.availability.map_ids)
      ? raw.availability.map_ids.map(Number).filter((n) => Number.isInteger(n))
      : Array.isArray(raw.mapIds)
        ? raw.mapIds.map(Number).filter((n) => Number.isInteger(n))
        : undefined;
  const out = {
    id,
    name: typeof raw.name === 'string' ? raw.name : '',
    image_url: typeof raw.image_url === 'string' ? raw.image_url : typeof raw.imageUrl === 'string' ? raw.imageUrl : '',
    gold: { total: Number.isFinite(goldTotal) ? goldTotal : 0 },
    plaintext: typeof raw.plaintext === 'string' ? raw.plaintext : '',
    depth: Number.isFinite(Number(raw.depth)) ? Number(raw.depth) : null,
    is_mythic: raw.is_mythic === true,
  };
  if (mapIds !== undefined) out.availability = { map_ids: mapIds };
  return out;
}

function trimChampion(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const name = typeof raw.name === 'string' ? raw.name : '';
  const title = typeof raw.title === 'string' ? raw.title : '';
  if (!name && !title) return null;
  return {
    id,
    key: typeof raw.key === 'string' ? raw.key : '',
    name,
    title,
    image_url: typeof raw.image_url === 'string' ? raw.image_url : typeof raw.imageUrl === 'string' ? raw.imageUrl : '',
  };
}

function isValidItemsCache(cache) {
  return !!(cache && Number.isFinite(Number(cache.fetchedAt)) && Array.isArray(cache.items) && cache.items.length >= MIN_ITEMS_COUNT);
}

function isValidChampionsCache(cache) {
  return !!(cache && Number.isFinite(Number(cache.fetchedAt)) && Array.isArray(cache.champions) && cache.champions.length >= MIN_CHAMPIONS_COUNT);
}

function isValidAramCache(cache) {
  return !!(
    cache &&
    Number.isFinite(Number(cache.fetchedAt)) &&
    cache.data &&
    typeof cache.data === 'object' &&
    Array.isArray(cache.data.single_items)
  );
}

/**
 * @param {object} options
 * @param {string} options.cacheDir 插件 cache/ 目录
 * @param {function} [options.log] (level, message) => void
 * @param {function} [options.fetchImpl] 可注入的 fetch（测试用）
 * @param {function} [options.now] 可注入时钟
 * @param {number} [options.timeoutMs]
 */
function createOpggClient(options) {
  const opts = options || {};
  const cacheDir = opts.cacheDir;
  if (!cacheDir) throw makeError('缺少 cacheDir', 'INVALID_OPTIONS');
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (...args) => globalThis.fetch(...args);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;

  const metaDir = path.join(cacheDir, 'meta');
  const aramDir = path.join(cacheDir, 'aram');
  const itemsFile = path.join(metaDir, 'items.json');
  const championsFile = path.join(metaDir, 'champions.json');

  let itemsMemory = null;
  let championsMemory = null;
  let cacheEpoch = 0;
  const aramMemory = new Map();
  const inflight = new Map();

  function isFresh(fetchedAt, ttlMs) {
    const ts = Number(fetchedAt);
    if (!Number.isFinite(ts) || ts <= 0) return false;
    return now() - ts < ttlMs;
  }

  function requestHeaders() {
    return {
      'User-Agent': UA,
      Accept: 'application/json, text/plain, */*',
      Origin: OPGG_ORIGIN,
      Referer: OPGG_REFERER,
    };
  }

  async function fetchJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let resp;
    try {
      resp = await fetchImpl(url, { method: 'GET', headers: requestHeaders(), signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') {
        throw makeError('请求 OP.GG 数据超时', 'UPSTREAM_TIMEOUT', { statusCode: 504 });
      }
      throw makeError('无法连接 OP.GG 数据服务', 'UPSTREAM_NETWORK_ERROR', { statusCode: 503 });
    }
    try {
      if (!resp || typeof resp !== 'object') {
        throw makeError('OP.GG 接口响应无效', 'UPSTREAM_BAD_RESPONSE', { statusCode: 502 });
      }
      if (resp.ok === false || (Number.isFinite(Number(resp.status)) && Number(resp.status) >= 400)) {
        const status = Number(resp.status) || 502;
        try {
          if (resp.body && typeof resp.body.cancel === 'function') await resp.body.cancel();
        } catch (_) {
          /* ignore */
        }
        if (status === 404) {
          throw makeError('OP.GG 接口未找到对应数据', 'UPSTREAM_NOT_FOUND', { statusCode: 404, upstreamStatus: 404 });
        }
        throw makeError(`OP.GG 接口返回 HTTP ${status}`, 'UPSTREAM_HTTP_ERROR', { statusCode: 502, upstreamStatus: status });
      }
      const text = await resp.text();
      if (typeof text !== 'string' || text.length > MAX_TEXT_BYTES) {
        throw makeError('OP.GG 接口返回数据过大或格式异常', 'UPSTREAM_BAD_RESPONSE', { statusCode: 502 });
      }
      let json;
      try {
        json = JSON.parse(text);
      } catch (_) {
        throw makeError('OP.GG 接口返回的数据无法解析', 'UPSTREAM_BAD_JSON', { statusCode: 502 });
      }
      return json;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw makeError('请求 OP.GG 数据超时', 'UPSTREAM_TIMEOUT', { statusCode: 504 });
      }
      if (err && err.code) throw err;
      throw makeError('读取 OP.GG 接口数据失败', 'UPSTREAM_NETWORK_ERROR', { statusCode: 503 });
    } finally {
      clearTimeout(timer);
    }
  }

  function dedupe(key, fn) {
    if (inflight.has(key)) return inflight.get(key);
    const p = Promise.resolve()
      .then(fn)
      .finally(() => {
        inflight.delete(key);
      });
    inflight.set(key, p);
    return p;
  }

  async function getItems() {
    if (isValidItemsCache(itemsMemory) && isFresh(itemsMemory.fetchedAt, META_TTL_MS)) return itemsMemory.items;
    const cached = readJsonFile(itemsFile);
    if (isValidItemsCache(cached) && isFresh(cached.fetchedAt, META_TTL_MS)) {
      itemsMemory = { fetchedAt: cached.fetchedAt, items: cached.items };
      return cached.items;
    }
    return dedupe('items', async () => {
      const epoch = cacheEpoch;
      try {
        const json = await fetchJson(ITEMS_URL);
        const rawItems = json && Array.isArray(json.data) ? json.data : null;
        if (!rawItems || rawItems.length < MIN_ITEMS_COUNT) {
          throw makeError('OP.GG 装备数据格式异常', 'UPSTREAM_BAD_RESPONSE', { statusCode: 502 });
        }
        const items = rawItems.map(trimItem).filter(Boolean);
        if (items.length < MIN_ITEMS_COUNT) {
          throw makeError('OP.GG 装备数据内容异常', 'UPSTREAM_BAD_RESPONSE', { statusCode: 502 });
        }
        const fetchedAt = now();
        if (epoch === cacheEpoch) {
          itemsMemory = { fetchedAt, items };
          try {
            writeJsonFileAtomic(itemsFile, {
              fetchedAt,
              version: json.meta && typeof json.meta.version === 'string' ? json.meta.version : null,
              items,
            });
          } catch (err) {
            log('warn', `[opgg] 写入装备缓存失败：${err && err.message ? err.message : err}`);
          }
        }
        return items;
      } catch (err) {
        if (isValidItemsCache(cached)) {
          log('warn', `[opgg] 装备元数据更新失败，使用过期缓存：${err && err.code ? err.code : err && err.message}`);
          itemsMemory = { fetchedAt: cached.fetchedAt, items: cached.items };
          return cached.items;
        }
        throw err;
      }
    });
  }

  async function getChampions() {
    if (isValidChampionsCache(championsMemory) && isFresh(championsMemory.fetchedAt, META_TTL_MS)) {
      return championsMemory.champions;
    }
    const cached = readJsonFile(championsFile);
    if (isValidChampionsCache(cached) && isFresh(cached.fetchedAt, META_TTL_MS)) {
      championsMemory = { fetchedAt: cached.fetchedAt, champions: cached.champions };
      return cached.champions;
    }
    return dedupe('champions', async () => {
      const epoch = cacheEpoch;
      try {
        const json = await fetchJson(CHAMPIONS_URL);
        const rawChampions = json && Array.isArray(json.data) ? json.data : null;
        if (!rawChampions || rawChampions.length < MIN_CHAMPIONS_COUNT) {
          throw makeError('OP.GG 英雄数据格式异常', 'UPSTREAM_BAD_RESPONSE', { statusCode: 502 });
        }
        const champions = rawChampions.map(trimChampion).filter(Boolean);
        if (champions.length < MIN_CHAMPIONS_COUNT) {
          throw makeError('OP.GG 英雄数据内容异常', 'UPSTREAM_BAD_RESPONSE', { statusCode: 502 });
        }
        const fetchedAt = now();
        if (epoch === cacheEpoch) {
          championsMemory = { fetchedAt, champions };
          try {
            writeJsonFileAtomic(championsFile, {
              fetchedAt,
              version: json.meta && typeof json.meta.version === 'string' ? json.meta.version : null,
              champions,
            });
          } catch (err) {
            log('warn', `[opgg] 写入英雄缓存失败：${err && err.message ? err.message : err}`);
          }
        }
        return champions;
      } catch (err) {
        if (isValidChampionsCache(cached)) {
          log('warn', `[opgg] 英雄元数据更新失败，使用过期缓存：${err && err.code ? err.code : err && err.message}`);
          championsMemory = { fetchedAt: cached.fetchedAt, champions: cached.champions };
          return cached.champions;
        }
        throw err;
      }
    });
  }

  /**
   * 获取某英雄大乱斗装备统计。
   * @returns {Promise<{ data: object, fetchedAt: number, version: string|null, stale: boolean }>}
   */
  async function getChampionAram(championId) {
    const id = Number(championId);
    if (!Number.isInteger(id) || id <= 0) {
      throw makeError('无效的英雄 id', 'INVALID_CHAMPION_ID', { statusCode: 400 });
    }
    const mem = aramMemory.get(id);
    if (isValidAramCache(mem) && isFresh(mem.fetchedAt, ARAM_TTL_MS)) {
      return { data: mem.data, fetchedAt: mem.fetchedAt, version: mem.version || null, stale: false };
    }
    const file = path.join(aramDir, `${id}.json`);
    const cached = readJsonFile(file);
    if (isValidAramCache(cached) && isFresh(cached.fetchedAt, ARAM_TTL_MS)) {
      const entry = { fetchedAt: cached.fetchedAt, data: cached.data, version: cached.version || null };
      aramMemory.set(id, entry);
      return { data: entry.data, fetchedAt: entry.fetchedAt, version: entry.version, stale: false };
    }
    return dedupe(`aram:${id}`, async () => {
      const epoch = cacheEpoch;
      try {
        const json = await fetchJson(ARAM_URL(id));
        const data = json && json.data && typeof json.data === 'object' ? json.data : null;
        if (!data || !Array.isArray(data.single_items)) {
          throw makeError('该英雄暂无可用的大乱斗装备数据', 'UPSTREAM_NO_DATA', { statusCode: 404 });
        }
        const fetchedAt = now();
        const version = json.meta && typeof json.meta.version === 'string' ? json.meta.version : null;
        const entry = { fetchedAt, data, version };
        if (epoch === cacheEpoch) {
          aramMemory.set(id, entry);
          try {
            writeJsonFileAtomic(file, { fetchedAt, version, data });
          } catch (err) {
            log('warn', `[opgg] 写入英雄大乱斗缓存失败：${err && err.message ? err.message : err}`);
          }
        }
        return { data, fetchedAt, version, stale: false };
      } catch (err) {
        if (isValidAramCache(cached)) {
          log('warn', `[opgg] 英雄 ${id} 大乱斗数据更新失败，使用过期缓存：${err && err.code ? err.code : err && err.message}`);
          const entry = { fetchedAt: cached.fetchedAt, data: cached.data, version: cached.version || null };
          aramMemory.set(id, entry);
          return { data: entry.data, fetchedAt: entry.fetchedAt, version: entry.version, stale: true };
        }
        throw err;
      }
    });
  }

  function clearMemoryCache() {
    cacheEpoch += 1;
    itemsMemory = null;
    championsMemory = null;
    aramMemory.clear();
  }

  return {
    getItems,
    getChampions,
    getChampionAram,
    clearMemoryCache,
    cachePaths: { metaDir, aramDir, itemsFile, championsFile },
  };
}

module.exports = {
  UA,
  OPGG_ORIGIN,
  OPGG_REFERER,
  BASE_URL,
  ITEMS_URL,
  CHAMPIONS_URL,
  ARAM_URL,
  META_TTL_MS,
  ARAM_TTL_MS,
  DEFAULT_TIMEOUT_MS,
  ALLOWED_IMAGE_HOSTS,
  MIN_ITEMS_COUNT,
  MIN_CHAMPIONS_COUNT,
  makeError,
  isAllowedImageUrl,
  trimItem,
  trimChampion,
  isValidItemsCache,
  isValidChampionsCache,
  isValidAramCache,
  createOpggClient,
};
