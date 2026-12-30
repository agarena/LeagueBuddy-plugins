'use strict';

/**
 * 海斗装备问答 · 纯逻辑模块（不依赖网络 / 文件系统，可直接单测）。
 *
 * 题目生成规则：
 *   - 只使用 OP.GG 大乱斗（ARAM）装备统计 single_items。
 *   - 优先使用同一 depth（默认 depth=1）的成装作为候选；优先 depth=1，其次 2、3、...
 *   - 排除鞋子（名称含 靴/鞋/胫甲 或已知鞋子 id）、药水/饰品/合剂、非大乱斗地图装备、
 *     金币低于 MIN_ITEM_GOLD 的散件，以及 ids 不是单件的异常项。
 *   - 4 个选项都必须有足够样本量：优先 play >= 100，不足时回退到 play >= 50。
 *   - 正确答案 = 4 个选项中胜率（win / play）最高者，且必须领先第二名至少 2.5 个百分点。
 *   - 选项随机打乱；同一种子 + 同一份数据可复现。
 */

const OPTION_COUNT = 4;
const DEFAULT_MIN_PLAYS = 100;
const FALLBACK_MIN_PLAYS = 50;
const MIN_WIN_RATE_GAP = 0.025; // 2.5 个百分点
// 4 个选项都必须来自该英雄该出装阶段出场率靠前的常用装备，避免冷门装备凑数
const MIN_PICK_RATE = 0.03; // 3%
const POPULAR_ITEM_POOL_SIZE = 12;
const MIN_ITEM_GOLD = 1500;
const ARAM_MAP_ID = 12;
const DEPTH_PREFERENCE = [1, 2, 3, 4, 5, 6, 0];
const EPS = 1e-9;

// 鞋子（含升级版/特殊模式版）与药水/饰品/合剂等，绝不作为选项
const EXCLUDED_ITEM_IDS = new Set([
  // 鞋子
  1001, 1111, 2422, 3006, 3008, 3009, 3010, 3020, 3047, 3111, 3117, 3158,
  3170, 3171, 3172, 3173, 3174, 3175, 3176, 223006, 223008, 223009, 223020,
  223047, 223111, 223158, 771001, 773006, 773009, 773020, 773111, 773117, 773158,
  // 药水 / 合剂 / 饮品 / 饰品 / 守护者起始装
  2003, 2031, 2033, 2049, 2050, 2051, 2055, 2138, 2139, 2140, 2142, 2143, 2144,
  2161, 2162, 2163, 3340, 3363, 3364,
]);
const BOOT_NAME_RE = /靴|鞋|胫甲/;

function makeError(message, code, extra) {
  const err = new Error(message);
  err.code = code || 'QUIZ_ERROR';
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

// ---------------------------------------------------------------------------
// 随机数（可复现）
// ---------------------------------------------------------------------------

/** mulberry32：给定 32 位整数种子，返回 [0, 1) 伪随机函数。 */
function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return function rng() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, rng) {
  const fn = typeof rng === 'function' ? rng : Math.random;
  const arr = Array.isArray(list) ? list.slice() : [];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(fn() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

// ---------------------------------------------------------------------------
// 元数据规范化
// ---------------------------------------------------------------------------

function normalizeItemMeta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const goldRaw = typeof raw.gold === 'number' ? raw.gold : raw.gold && typeof raw.gold === 'object' ? raw.gold.total : NaN;
  const gold = Number(goldRaw);
  let mapIds = null;
  if (Array.isArray(raw.mapIds)) {
    mapIds = raw.mapIds.map(Number).filter((n) => Number.isInteger(n));
  } else if (raw.availability && Array.isArray(raw.availability.map_ids)) {
    mapIds = raw.availability.map_ids.map(Number).filter((n) => Number.isInteger(n));
  }
  const imageUrl =
    typeof raw.imageUrl === 'string'
      ? raw.imageUrl
      : typeof raw.image_url === 'string'
        ? raw.image_url
        : '';
  const plaintext = typeof raw.plaintext === 'string' ? raw.plaintext.replace(/<[^>]*>/g, '').trim() : '';
  const depthNum = Number(raw.depth);
  return {
    id,
    name,
    imageUrl,
    gold: Number.isFinite(gold) ? gold : 0,
    mapIds,
    plaintext,
    depth: Number.isFinite(depthNum) ? depthNum : null,
  };
}

/** 将 OP.GG 装备数组（原始或裁剪后的缓存格式）转成 Map<id, item>。 */
function buildItemMap(rawItems) {
  const map = new Map();
  const list = Array.isArray(rawItems)
    ? rawItems
    : rawItems && typeof rawItems === 'object'
      ? Object.values(rawItems)
      : [];
  for (const raw of list) {
    const item = normalizeItemMeta(raw);
    if (item && !map.has(item.id)) map.set(item.id, item);
  }
  return map;
}

function normalizeChampion(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = Number(raw.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!name && !title) return null;
  const imageUrl =
    typeof raw.imageUrl === 'string'
      ? raw.imageUrl
      : typeof raw.image_url === 'string'
        ? raw.image_url
        : '';
  return {
    id,
    key: typeof raw.key === 'string' ? raw.key : '',
    name,
    title,
    imageUrl,
  };
}

/** 规范化英雄列表（去重、过滤无效项）。 */
function normalizeChampions(rawChampions) {
  const list = Array.isArray(rawChampions)
    ? rawChampions
    : rawChampions && typeof rawChampions === 'object'
      ? Object.values(rawChampions)
      : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const champ = normalizeChampion(raw);
    if (!champ || seen.has(champ.id)) continue;
    seen.add(champ.id);
    out.push(champ);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 装备过滤与候选构建
// ---------------------------------------------------------------------------

function isEligibleItem(item) {
  if (!item || !Number.isInteger(item.id)) return false;
  if (EXCLUDED_ITEM_IDS.has(item.id)) return false;
  if (!item.name || BOOT_NAME_RE.test(item.name)) return false;
  if (!(Number(item.gold) >= MIN_ITEM_GOLD)) return false;
  // map_ids 缺失（部分新装备元数据未带 availability）视为可用；带了就必须包含大乱斗地图 12
  if (Array.isArray(item.mapIds) && !item.mapIds.includes(ARAM_MAP_ID)) return false;
  return true;
}

function normalizeAramEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (!Array.isArray(entry.ids) || entry.ids.length !== 1) return null;
  const itemId = Number(entry.ids[0]);
  if (!Number.isInteger(itemId) || itemId <= 0) return null;
  const play = Number(entry.play);
  const win = Number(entry.win);
  if (!Number.isFinite(play) || !Number.isFinite(win)) return null;
  if (play <= 0 || win < 0 || win > play) return null;
  const pickRateRaw = Number(entry.pick_rate);
  return {
    itemId,
    play,
    win,
    winRate: win / play,
    pickRate: Number.isFinite(pickRateRaw) ? pickRateRaw : null,
  };
}

function getSingleItemGroups(aramData) {
  const rawGroups = aramData && Array.isArray(aramData.single_items) ? aramData.single_items : [];
  const byDepth = new Map();
  for (const group of rawGroups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.items)) continue;
    const depth = Number(group.depth);
    if (!Number.isFinite(depth)) continue;
    if (!byDepth.has(depth)) byDepth.set(depth, []);
    for (const entry of group.items) byDepth.get(depth).push(entry);
  }
  const known = [];
  for (const depth of DEPTH_PREFERENCE) {
    if (byDepth.has(depth)) {
      known.push({ depth, items: byDepth.get(depth) });
      byDepth.delete(depth);
    }
  }
  const rest = Array.from(byDepth.keys()).sort((a, b) => a - b);
  for (const depth of rest) known.push({ depth, items: byDepth.get(depth) });
  return known;
}

/** 从一个 depth 分组的原始条目里筛选合格候选，按胜率降序（同胜率按样本量降序、id 升序）。 */
function buildCandidates(group, itemMap, minPlays) {
  if (!group || !Array.isArray(group.items) || !(itemMap instanceof Map)) return [];
  const threshold = Number.isFinite(Number(minPlays)) ? Number(minPlays) : DEFAULT_MIN_PLAYS;
  // 同一 itemId 在组内若重复出现，保留样本量最大的那条（同样本量保留胜率更高者）
  const bestByItem = new Map();
  for (const raw of group.items) {
    const norm = normalizeAramEntry(raw);
    if (!norm || norm.play < threshold) continue;
    const prev = bestByItem.get(norm.itemId);
    if (!prev || norm.play > prev.play || (norm.play === prev.play && norm.winRate > prev.winRate)) {
      bestByItem.set(norm.itemId, norm);
    }
  }
  const out = [];
  for (const norm of bestByItem.values()) {
    const item = itemMap.get(norm.itemId);
    if (!isEligibleItem(item)) continue;
    out.push({
      itemId: norm.itemId,
      name: item.name,
      imageUrl: item.imageUrl,
      plaintext: item.plaintext,
      gold: item.gold,
      play: norm.play,
      win: norm.win,
      winRate: norm.winRate,
      pickRate: norm.pickRate,
      depth: group.depth,
    });
  }
  // 先按出场率取该英雄该阶段最常用的前 N 件装备，再从中按胜率排序组题
  const popular = out
    .filter((c) => Number.isFinite(c.pickRate) && c.pickRate >= MIN_PICK_RATE)
    .sort((a, b) => b.pickRate - a.pickRate || b.play - a.play || a.itemId - b.itemId)
    .slice(0, POPULAR_ITEM_POOL_SIZE);
  popular.sort((a, b) => b.winRate - a.winRate || b.play - a.play || a.itemId - b.itemId);
  return popular;
}

/**
 * 英雄数据面板用：按与出题相同的过滤/常用池规则，给出某英雄某一出装阶段的装备胜率排行。
 * 优先 depth 偏好顺序中候选数 >= optionCount 的第一个分组，否则退而取第一个有候选的分组。
 * @returns {{ depth: number|null, minPlays: number|null, items: Array }}
 */
function buildItemRanking(aramData, itemMap, opts) {
  const options = opts || {};
  const optionCount =
    Number.isInteger(options.optionCount) && options.optionCount >= 2 ? options.optionCount : OPTION_COUNT;
  let minPlaysList =
    Array.isArray(options.minPlaysList) && options.minPlaysList.length
      ? options.minPlaysList.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [DEFAULT_MIN_PLAYS, FALLBACK_MIN_PLAYS];
  if (!minPlaysList.length) minPlaysList = [DEFAULT_MIN_PLAYS, FALLBACK_MIN_PLAYS];
  const groups = getSingleItemGroups(aramData);
  let fallback = null;
  for (const minPlays of minPlaysList) {
    for (const group of groups) {
      const candidates = buildCandidates(group, itemMap, minPlays);
      if (!candidates.length) continue;
      if (!fallback) fallback = { depth: group.depth, minPlays, items: candidates };
      if (candidates.length >= optionCount) {
        return { depth: group.depth, minPlays, items: candidates };
      }
    }
  }
  return fallback || { depth: null, minPlays: null, items: [] };
}

// ---------------------------------------------------------------------------
// 组题
// ---------------------------------------------------------------------------

/**
 * 从已排序候选中选出 4 件：随机选一个“答案锚点”（存在至少 3 件胜率比它低 minGap 的候选），
 * 再从其低胜率候选池随机取 3 件干扰项，最后打乱选项顺序。
 */
function pickQuestionFromCandidates(candidates, opts) {
  const options = opts || {};
  const rng = typeof options.rng === 'function' ? options.rng : Math.random;
  const minGap = Number.isFinite(Number(options.minGap)) ? Number(options.minGap) : MIN_WIN_RATE_GAP;
  const optionCount = Number.isInteger(options.optionCount) && options.optionCount >= 2 ? options.optionCount : OPTION_COUNT;
  if (!Array.isArray(candidates) || candidates.length < optionCount) return null;

  const sorted = candidates
    .slice()
    .sort((a, b) => b.winRate - a.winRate || b.play - a.play || a.itemId - b.itemId);

  const feasibleAnchors = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const anchor = sorted[i];
    let lowerCount = 0;
    for (let j = 0; j < sorted.length; j += 1) {
      if (j === i) continue;
      if (anchor.winRate - sorted[j].winRate >= minGap - EPS) lowerCount += 1;
    }
    if (lowerCount >= optionCount - 1) feasibleAnchors.push(i);
  }
  if (!feasibleAnchors.length) return null;

  const anchorIndex = feasibleAnchors[Math.floor(rng() * feasibleAnchors.length) % feasibleAnchors.length];
  const anchor = sorted[anchorIndex];
  const pool = [];
  for (let i = 0; i < sorted.length; i += 1) {
    if (i === anchorIndex) continue;
    if (anchor.winRate - sorted[i].winRate >= minGap - EPS) pool.push(sorted[i]);
  }
  if (pool.length < optionCount - 1) return null;
  const distractors = shuffle(pool, rng).slice(0, optionCount - 1);
  const shuffled = shuffle([anchor].concat(distractors), rng);
  const answerIndex = shuffled.findIndex((o) => o.itemId === anchor.itemId);
  if (answerIndex < 0) return null;
  let secondWinRate = -Infinity;
  for (let i = 0; i < shuffled.length; i += 1) {
    if (i === answerIndex) continue;
    if (shuffled[i].winRate > secondWinRate) secondWinRate = shuffled[i].winRate;
  }
  const gap = anchor.winRate - secondWinRate;
  if (!(gap >= minGap - EPS)) return null;

  return {
    options: shuffled,
    answerItemId: anchor.itemId,
    answerIndex,
    gap,
    answerWinRate: anchor.winRate,
    secondWinRate,
    depth: options.depth != null ? options.depth : anchor.depth,
    optionCount,
  };
}

function buildQuestionId(championId, nowMs, rng) {
  const rand = Math.floor(rng() * 0xffffffff).toString(36);
  return `q-${championId}-${Number(nowMs).toString(36)}-${rand}`;
}

/**
 * 为一个英雄生成题目；无法满足规则时返回 null（调用方换英雄重试）。
 *
 * @param {object} input
 * @param {object} input.champion 规范化英雄 { id, name, title, imageUrl }
 * @param {object} input.aramData OP.GG aram 接口返回的 data 对象（含 single_items）
 * @param {Map} input.itemMap buildItemMap 的结果
 * @param {function} [input.rng]
 * @param {number} [input.now]
 * @param {object} [input.options] { minGap, minPlaysList, optionCount }
 */
function buildQuestionForChampion(input) {
  const champion = normalizeChampion(input && input.champion);
  const aramData = input && input.aramData;
  const itemMap = input && input.itemMap;
  if (!champion || !aramData || !(itemMap instanceof Map)) return null;

  const opts = (input && input.options) || {};
  const rng = typeof input.rng === 'function' ? input.rng : Math.random;
  const nowMs = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  const minGap = Number.isFinite(Number(opts.minGap)) ? Number(opts.minGap) : MIN_WIN_RATE_GAP;
  const optionCount = Number.isInteger(opts.optionCount) && opts.optionCount >= 2 ? opts.optionCount : OPTION_COUNT;
  let minPlaysList = Array.isArray(opts.minPlaysList) && opts.minPlaysList.length
    ? opts.minPlaysList.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : [DEFAULT_MIN_PLAYS, FALLBACK_MIN_PLAYS];
  if (!minPlaysList.length) minPlaysList = [DEFAULT_MIN_PLAYS, FALLBACK_MIN_PLAYS];

  const groups = getSingleItemGroups(aramData);
  for (const minPlays of minPlaysList) {
    for (const group of groups) {
      const candidates = buildCandidates(group, itemMap, minPlays);
      if (candidates.length < optionCount) continue;
      const picked = pickQuestionFromCandidates(candidates, {
        rng,
        minGap,
        optionCount,
        depth: group.depth,
      });
      if (!picked) continue;
      const question = {
        id: buildQuestionId(champion.id, nowMs, rng),
        mode: 'aram',
        region: 'kr',
        champion: {
          id: champion.id,
          key: champion.key,
          name: champion.name,
          title: champion.title,
          imageUrl: champion.imageUrl,
        },
        options: picked.options.map((o) => ({
          itemId: o.itemId,
          name: o.name,
          imageUrl: o.imageUrl,
          plaintext: o.plaintext || '',
          gold: o.gold,
          winRate: o.winRate,
          win: o.win,
          play: o.play,
          pickRate: o.pickRate,
          depth: picked.depth,
        })),
        answerItemId: picked.answerItemId,
        answerIndex: picked.answerIndex,
        explanation: {
          gap: picked.gap,
          minGap,
          minPlays,
          depth: picked.depth,
          answerWinRate: picked.answerWinRate,
          secondWinRate: picked.secondWinRate,
          minPickRate: MIN_PICK_RATE,
        },
        meta: {
          source: 'OP.GG',
          region: 'kr',
          mode: 'aram',
          minPlays,
          minGap,
          minPickRate: MIN_PICK_RATE,
          depth: picked.depth,
          generatedAt: nowMs,
        },
      };
      return question;
    }
  }
  return null;
}

/**
 * 校验题目是否满足全部硬性规则；返回 { ok, errors }。
 * itemMap 可选（提供时额外校验选项装备是否合格）。
 */
function validateQuestion(question, opts) {
  const options = opts || {};
  const errors = [];
  if (!question || typeof question !== 'object') return { ok: false, errors: ['题目不是对象'] };
  const expectedCount = Number.isInteger(options.optionCount) && options.optionCount >= 2 ? options.optionCount : OPTION_COUNT;
  const minGap = Number.isFinite(Number(options.minGap)) ? Number(options.minGap) : MIN_WIN_RATE_GAP;
  const minPlays = Number.isFinite(Number(options.minPlays))
    ? Number(options.minPlays)
    : question.meta && Number.isFinite(Number(question.meta.minPlays))
      ? Number(question.meta.minPlays)
      : FALLBACK_MIN_PLAYS;
  const minPickRate = Number.isFinite(Number(options.minPickRate))
    ? Number(options.minPickRate)
    : question.meta && Number.isFinite(Number(question.meta.minPickRate))
      ? Number(question.meta.minPickRate)
      : MIN_PICK_RATE;
  const itemMap = options.itemMap instanceof Map ? options.itemMap : null;

  if (!question.champion || !Number.isInteger(Number(question.champion.id))) errors.push('缺少英雄信息');
  if (!Array.isArray(question.options)) {
    errors.push('缺少选项列表');
    return { ok: false, errors };
  }
  if (question.options.length !== expectedCount) errors.push(`选项数量必须为 ${expectedCount}`);
  if (!Number.isInteger(question.answerIndex) || question.answerIndex < 0 || question.answerIndex >= question.options.length) {
    errors.push('answerIndex 无效');
  }

  const seen = new Set();
  let answerOption = null;
  for (let i = 0; i < question.options.length; i += 1) {
    const opt = question.options[i];
    if (!opt || typeof opt !== 'object') {
      errors.push(`选项 ${i} 无效`);
      continue;
    }
    const itemId = Number(opt.itemId);
    if (!Number.isInteger(itemId) || itemId <= 0) errors.push(`选项 ${i} 装备 id 无效`);
    if (seen.has(itemId)) errors.push(`选项装备重复：${itemId}`);
    seen.add(itemId);
    const winRate = Number(opt.winRate);
    const play = Number(opt.play);
    if (!Number.isFinite(winRate) || winRate < 0 || winRate > 1) errors.push(`选项 ${itemId} 胜率无效`);
    if (!Number.isFinite(play) || play < minPlays) errors.push(`选项 ${itemId} 样本量不足（${opt.play} < ${minPlays}）`);
    const pickRate = Number(opt.pickRate);
    if (!Number.isFinite(pickRate) || pickRate < minPickRate - EPS) {
      errors.push(`选项 ${itemId} 出场率过低（${opt.pickRate} < ${minPickRate}）`);
    }
    if (itemMap) {
      const meta = itemMap.get(itemId);
      if (!isEligibleItem(meta)) errors.push(`选项 ${itemId} 不是合格成装`);
    }
    if (i === question.answerIndex) answerOption = opt;
  }
  if (!answerOption) {
    errors.push('找不到正确选项');
  } else {
    if (Number(answerOption.itemId) !== Number(question.answerItemId)) errors.push('answerItemId 与 answerIndex 不一致');
    const answerRate = Number(answerOption.winRate);
    let bestOther = -Infinity;
    for (let i = 0; i < question.options.length; i += 1) {
      if (i === question.answerIndex) continue;
      const r = Number(question.options[i] && question.options[i].winRate);
      if (r > bestOther) bestOther = r;
    }
    if (!(answerRate > bestOther)) errors.push('正确选项不是胜率最高者');
    else if (!(answerRate - bestOther >= minGap - EPS)) {
      errors.push(`正确选项领先不足（${((answerRate - bestOther) * 100).toFixed(2)} < ${(minGap * 100).toFixed(2)} 个百分点）`);
    }
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  OPTION_COUNT,
  DEFAULT_MIN_PLAYS,
  FALLBACK_MIN_PLAYS,
  MIN_WIN_RATE_GAP,
  MIN_PICK_RATE,
  POPULAR_ITEM_POOL_SIZE,
  MIN_ITEM_GOLD,
  ARAM_MAP_ID,
  DEPTH_PREFERENCE,
  EXCLUDED_ITEM_IDS,
  makeError,
  mulberry32,
  shuffle,
  normalizeItemMeta,
  buildItemMap,
  normalizeChampion,
  normalizeChampions,
  isEligibleItem,
  normalizeAramEntry,
  getSingleItemGroups,
  buildCandidates,
  buildItemRanking,
  pickQuestionFromCandidates,
  buildQuestionForChampion,
  validateQuestion,
};
