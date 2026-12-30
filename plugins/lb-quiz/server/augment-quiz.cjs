'use strict';

/**
 * 海斗知识问答 · 出题与统计纯逻辑（可单测，不发起网络请求、不写文件）
 *
 * 出题规则：
 *   1. 英雄池随机选英雄（避开最近出过的英雄，尽量从海克斯大乱斗热门榜单取）。
 *   2. 取该英雄的 OP.GG 强化数据，与强化元数据合并，过滤：
 *      - 元数据缺失 / 名称异常（如「？？？」）/ 无有效 performance 的记录；
 *      - OP.GG tier=5（无评级 / 样本不足）的记录（其 performance 波动极大，会污染题目）。
 *   3. 按稀有度 rarity（1=白银、4=黄金、8=棱彩）分组，同组内选 performance 最高且唯一最高的强化作为正确答案。
 *   4. 干扰项从同稀有度、performance 比正确答案低至少 MIN_GAP 分的强化中随机选 3 个。
 *   5. 任一稀有度不满足（不足 4 个 / 最高分并列 / 低于阈值的候选不足 3 个）则换稀有度，再不行换英雄（有尝试上限）。
 *   6. 选项顺序随机打乱；正确答案 id 只保存在后端内存，判分由后端完成。
 */

const { shuffle, cleanHtml, cleanName, isAllowedIconUrl, errorWithCode } = require('./util.cjs');

const RARITIES = {
  1: { id: 1, name: '白银', label: '白银强化', key: 'silver' },
  4: { id: 4, name: '黄金', label: '黄金强化', key: 'gold' },
  8: { id: 8, name: '棱彩', label: '棱彩强化', key: 'prismatic' },
};
const RARITY_ORDER = [1, 4, 8];
const OPTION_COUNT = 4;
// 正确答案与所有干扰项的最小强度分差（OP.GG performance）
const MIN_GAP = 8;
// 4 个选项都必须来自该英雄同稀有度里登场率靠前的常用强化，避免冷门选项凑数
const MIN_POPULAR = 1.0;
const POPULAR_POOL_SIZE = 12;
const MAX_CHAMPION_ATTEMPTS = 8;
const RECENT_CHAMPION_LIMIT = 10;
// 候选英雄数据并发拉取上限（按候选顺序取第一个可行英雄，结果与串行一致）
const CANDIDATE_CONCURRENCY = 4;
const TIER_LABELS = ['S', 'A', 'B', 'C', 'D'];
const CHAMPION_IMAGE_BASE = 'https://opgg-static.akamaized.net/meta/images/lol/latest/champion/';

function tierLabel(tier) {
  return Number.isInteger(tier) && tier >= 0 && tier < TIER_LABELS.length ? TIER_LABELS[tier] : '';
}

function championImageUrl(alias) {
  const a = String(alias || '').trim();
  if (!/^[A-Za-z0-9]+$/.test(a)) return '';
  const url = `${CHAMPION_IMAGE_BASE}${a}.png`;
  return isAllowedIconUrl(url) ? url : '';
}

function formatScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  return String(Math.round(n * 100) / 100);
}

/** 把英雄强化原始数据与元数据合并为可出题的有效强化池。 */
function buildAugmentPool(rows, metaById) {
  const out = [];
  const seenIds = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = Number(row && row.id);
    if (!Number.isInteger(id) || id <= 0 || seenIds.has(id)) continue;
    const meta = metaById && typeof metaById.get === 'function' ? metaById.get(id) : null;
    if (!meta || !RARITIES[meta.rarity]) continue;
    const name = cleanName(meta.name, 40);
    if (!name || /^[?？]+$/.test(name)) continue;
    const performance = Number(row.performance);
    if (!Number.isFinite(performance) || performance <= 0) continue;
    const tier = Number(row.tier);
    if (!Number.isInteger(tier) || tier < 0 || tier > 4) continue;
    const popularRaw = Number(row.popular);
    const descSource = meta.desc || meta.tooltip || '';
    const desc = cleanHtml(descSource, 240);
    const tooltip =
      meta.tooltip && meta.tooltip !== meta.desc ? cleanHtml(meta.tooltip, 420) : '';
    const icon = isAllowedIconUrl(meta.largeIcon)
      ? meta.largeIcon
      : isAllowedIconUrl(meta.smallIcon)
        ? meta.smallIcon
        : '';
    seenIds.add(id);
    out.push({
      id,
      name,
      desc,
      tooltip,
      icon,
      rarity: meta.rarity,
      performance,
      popular: Number.isFinite(popularRaw) && popularRaw > 0 ? Math.round(popularRaw * 100) / 100 : 0,
      tier,
      tierLabel: tierLabel(tier),
    });
  }
  return out;
}

/** 为指定稀有度构建一道题；不满足条件返回 null。 */
function buildRarityQuestion({
  champion,
  pool,
  rarity,
  rng = Math.random,
  minGap = MIN_GAP,
  optionCount = OPTION_COUNT,
}) {
  if (!RARITIES[rarity] || !Array.isArray(pool)) return null;
  // 先按登场率取该英雄该稀有度最常用的前 N 个强化，再从中出题；所有选项都必须是常用项
  const popularPool = pool
    .filter((a) => a.rarity === rarity && a.popular >= MIN_POPULAR)
    .sort((a, b) => b.popular - a.popular || a.id - b.id)
    .slice(0, POPULAR_POOL_SIZE);
  if (popularPool.length < optionCount) return null;
  const sorted = popularPool
    .slice()
    .sort((a, b) => b.performance - a.performance || a.id - b.id);
  const correct = sorted[0];
  const second = sorted[1];
  if (!correct || !second) return null;
  // 最高分必须唯一（并列最高时题意不唯一，换稀有度或英雄）
  if (second.performance >= correct.performance) return null;

  // 干扰项必须与正确答案有明显差距（performance 低至少 minGap 分）
  const eligible = sorted
    .slice(1)
    .filter((a) => correct.performance - a.performance >= minGap && a.name !== correct.name);
  if (eligible.length < optionCount - 1) return null;

  const picked = [];
  const seenNames = new Set([correct.name]);
  const shuffled = shuffle(eligible, rng);
  for (const item of shuffled) {
    if (picked.length >= optionCount - 1) break;
    if (seenNames.has(item.name)) continue;
    seenNames.add(item.name);
    picked.push(item);
  }
  if (picked.length < optionCount - 1) return null;

  const options = shuffle([correct, ...picked], rng);
  const maxDistractor = Math.max(...picked.map((a) => a.performance));
  return {
    champion,
    rarity,
    correct,
    distractors: picked,
    options,
    correctId: correct.id,
    gap: Math.round((correct.performance - maxDistractor) * 100) / 100,
  };
}

/** 为单个英雄构建题目：在三个稀有度里随机选一个可行的。 */
function buildChampionQuestion({
  champion,
  rows,
  metaById,
  rng = Math.random,
  minGap = MIN_GAP,
  optionCount = OPTION_COUNT,
}) {
  const pool = buildAugmentPool(rows, metaById);
  const valid = [];
  for (const rarity of RARITY_ORDER) {
    const q = buildRarityQuestion({ champion, pool, rarity, rng, minGap, optionCount });
    if (q) valid.push(q);
  }
  if (!valid.length) return null;
  const idx = Math.min(valid.length - 1, Math.floor(rng() * valid.length));
  return valid[idx];
}

/**
 * 随机选英雄并生成题目；失败时按顺序重试其他英雄，最多尝试 maxChampionAttempts 位。
 * @returns 题目草稿 { champion, rarity, correct, distractors, options, correctId, gap, stale, attempts, failures }
 */
async function generateQuestion({
  champions,
  opgg,
  rng = Math.random,
  recentChampionIds = [],
  excludeChampionIds = [],
  minGap = MIN_GAP,
  optionCount = OPTION_COUNT,
  maxChampionAttempts = MAX_CHAMPION_ATTEMPTS,
  log,
}) {
  const logger = typeof log === 'function' ? log : () => {};
  const validChampions = (Array.isArray(champions) ? champions : []).filter(
    (c) => c && Number.isInteger(Number(c.id)) && Number(c.id) > 0 && typeof c.name === 'string' && c.name
  );
  if (!validChampions.length) {
    throw errorWithCode('英雄池为空，无法出题', 'NO_CHAMPIONS', 500);
  }
  // 每套题内不重复同一英雄：优先从排除列表之外的英雄中出题；全部被排除时回退，避免整套无法继续
  const excludeSet = new Set(
    (Array.isArray(excludeChampionIds) ? excludeChampionIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isInteger(id) && id > 0)
  );
  const eligibleChampions = excludeSet.size
    ? validChampions.filter((c) => !excludeSet.has(Number(c.id)))
    : validChampions;
  const poolChampions = eligibleChampions.length ? eligibleChampions : validChampions;
  const recentSet = new Set(
    (Array.isArray(recentChampionIds) ? recentChampionIds : []).map((id) => Number(id))
  );
  // 优先避开最近出过的英雄；英雄池不足时再回退到最近出过的英雄
  const fresh = shuffle(
    poolChampions.filter((c) => !recentSet.has(Number(c.id))),
    rng
  );
  const stale = shuffle(
    poolChampions.filter((c) => recentSet.has(Number(c.id))),
    rng
  );
  const limit = Math.max(1, Math.trunc(Number(maxChampionAttempts) || MAX_CHAMPION_ATTEMPTS));
  const candidates = fresh.concat(stale).slice(0, limit);

  const metaRes = await opgg.getMeta();
  const metaById = new Map(metaRes.data.map((m) => [m.id, m]));
  const failures = [];

  // 候选英雄分批并发拉取（每批最多 CANDIDATE_CONCURRENCY 位），仍按候选顺序取第一个可行英雄，
  // 出题规则与串行完全一致，只是把多次串行网络等待压缩成并发，减少换英雄时的等待时间。
  const batchSize = Math.max(1, Math.min(CANDIDATE_CONCURRENCY, candidates.length));
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    const results = await Promise.all(
      batch.map(async (champion) => {
        try {
          const augRes = await opgg.getChampionAugments(Number(champion.id));
          return { ok: true, augRes };
        } catch (err) {
          return { ok: false, err };
        }
      })
    );
    for (let i = 0; i < batch.length; i += 1) {
      const champion = batch[i];
      const result = results[i];
      if (!result.ok) {
        failures.push({
          championId: Number(champion.id),
          reason: (result.err && result.err.message) || 'fetch-failed',
        });
        continue;
      }
      const augRes = result.augRes;
      const normalizedChampion = {
        id: Number(champion.id),
        name: champion.name,
        title:
          typeof champion.title === 'string' && champion.title.trim()
            ? champion.title.trim()
            : champion.name,
        alias: typeof champion.alias === 'string' ? champion.alias : '',
        image: championImageUrl(champion.alias),
      };
      const q = buildChampionQuestion({
        champion: normalizedChampion,
        rows: augRes.data,
        metaById,
        rng,
        minGap,
        optionCount,
      });
      if (q) {
        return {
          ...q,
          stale: Boolean(metaRes.stale || augRes.stale),
          attempts: failures.length + 1,
          failures,
        };
      }
      failures.push({ championId: Number(champion.id), reason: 'no-valid-rarity' });
    }
  }

  logger('warn', `出题失败：已尝试 ${candidates.length} 位英雄均不满足出题条件`);
  throw errorWithCode(
    `暂时没有找到满足条件的题目（已尝试 ${candidates.length} 位英雄），请稍后重试`,
    'QUIZ_GENERATION_FAILED',
    503
  );
}

function buildExplanation({ championName, rarityName, correct, distractors, gap }) {
  const maxDistractor = Math.max(
    0,
    ...(Array.isArray(distractors) ? distractors : []).map((d) => Number(d && d.performance) || 0)
  );
  const parts = [];
  parts.push(
    `OP.GG 海克斯大乱斗数据中，${championName} 选择「${correct.name}」的强度分为 ${formatScore(correct.performance)}${correct.tierLabel ? `（${correct.tierLabel} 级）` : ''}，是这 4 个${rarityName}强化里最高的。`
  );
  parts.push(
    `其余选项的最高强度分为 ${formatScore(maxDistractor)}，至少低了 ${formatScore(gap)} 分，因此「${correct.name}」是当前英雄最适合的强化。`
  );
  parts.push('这 4 个选项都是该英雄同稀有度里登场率靠前的常用强化。');
  if (Number(correct.popular) > 0) {
    parts.push(`该强化在 ${championName} 身上的登场率约 ${formatScore(correct.popular)}%。`);
  }
  return parts.join('');
}

// ---------------------------------------------------------------------------
// 答题统计（总题数 / 答对数 / 当前连对 / 最佳连对）
// ---------------------------------------------------------------------------

function defaultStats() {
  return { version: 1, total: 0, correct: 0, streak: 0, bestStreak: 0 };
}

function normalizeStats(raw) {
  const base = defaultStats();
  if (!raw || typeof raw !== 'object') return base;
  const total = Math.max(0, Math.trunc(Number(raw.total) || 0));
  const correct = Math.min(total, Math.max(0, Math.trunc(Number(raw.correct) || 0)));
  const streak = Math.max(0, Math.trunc(Number(raw.streak) || 0));
  const bestStreak = Math.max(streak, Math.max(0, Math.trunc(Number(raw.bestStreak) || 0)));
  return { version: 1, total, correct, streak, bestStreak };
}

function recordAnswer(stats, isCorrect) {
  const base = normalizeStats(stats);
  const next = {
    ...base,
    total: base.total + 1,
    correct: base.correct + (isCorrect ? 1 : 0),
    streak: isCorrect ? base.streak + 1 : 0,
  };
  next.bestStreak = Math.max(base.bestStreak, next.streak);
  return next;
}

function statsView(stats) {
  const s = normalizeStats(stats);
  return {
    ...s,
    accuracy: s.total > 0 ? Math.round((s.correct / s.total) * 100) : 0,
  };
}

module.exports = {
  RARITIES,
  RARITY_ORDER,
  OPTION_COUNT,
  MIN_GAP,
  MIN_POPULAR,
  POPULAR_POOL_SIZE,
  MAX_CHAMPION_ATTEMPTS,
  RECENT_CHAMPION_LIMIT,
  CANDIDATE_CONCURRENCY,
  TIER_LABELS,
  CHAMPION_IMAGE_BASE,
  tierLabel,
  championImageUrl,
  formatScore,
  buildAugmentPool,
  buildRarityQuestion,
  buildChampionQuestion,
  generateQuestion,
  buildExplanation,
  defaultStats,
  normalizeStats,
  recordAnswer,
  statsView,
};
