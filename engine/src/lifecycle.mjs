// lifecycle.mjs — 时间衰减 / 寿命管理（零依赖，只读）
//
// 口径（2026-11-30 与 GPT 讨论定）：
//   · 按记忆类型给不同半衰期，freshness = 2^(-ageDays / halfLife)，落在 (0, 1]；
//   · 禁止类是硬约束，不随时间变淡 → freshness 恒为 1（半衰期 ∞）；
//   · 类型不认识 / 缺失 → 60 天（保守的中间值，不猜它更重要也不猜它更不值钱）；
//   · 年龄从条目的 `日期：` 字段算；算不出来才退回文件 mtime，并在返回里标明
//     用的是哪一个（source: 'date' | 'mtime' | 'none'）；
//   · 衰减只影响排序权重，永远不过滤、不删除条目。
//
// 为什么不一刀切同一个半衰期：事实会被后续实验推翻、决策会被新决定替代，这两类
// 过期最快；偏好是人的稳定特征，慢得多；禁令不看时间。
//
// 负年龄（条目日期在未来）按 0 处理：不因为写错日期就把它顶到最前面。

import fs from 'node:fs';

/** 类型 → 半衰期（天）；Infinity 表示不衰减 */
export const HALF_LIFE_BY_TYPE = Object.freeze({
  事实: 24,
  决策: 45,
  偏好: 120,
  禁止: Infinity,
});

/** 类型缺失 / 不认识时的半衰期（天） */
export const DEFAULT_HALF_LIFE_DAYS = 60;

/** 一天的毫秒数 */
export const MS_PER_DAY = 86400000;

/** 日期串：2026-11-30 / 2026/11/30 / 2026.11.30 / 2026年11月30日 */
const DATE_RE = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/;

/** 保留 3 位小数（freshness 专用） */
function r3(x) {
  return Number.isFinite(x) ? Math.round(x * 1e3) / 1e3 : 0;
}

/** 保留 2 位小数（age_days 用，避免 12.000000001 这种尾巴） */
function r2(x) {
  return Number.isFinite(x) ? Math.round(x * 1e2) / 1e2 : 0;
}

/**
 * 类型 → 半衰期（天）。禁止类返回 Infinity。
 * 只认整词；不认得的类型一律 60 天，不做「含事实所以算事实」这种模糊匹配。
 * @param {string|null|undefined} type
 * @returns {number} 天，可能是 Infinity
 */
export function halfLifeOf(type) {
  const t = typeof type === 'string' ? type.trim() : '';
  if (t !== '' && Object.hasOwn(HALF_LIFE_BY_TYPE, t)) return HALF_LIFE_BY_TYPE[t];
  return DEFAULT_HALF_LIFE_DAYS;
}

/**
 * 从任意文本里取第一个日期，返回 UTC 零点毫秒（按天对齐，避免时区把 1 天算成 0.9 天）。
 * 支持 2026-11-30 / 2026/11/30 / 2026.11.30 / 2026年11月30日，
 * 以及带后缀的写法（`2026-11-14（邀请提出）／2026-11-15`）——只取第一个。
 * @param {string|null|undefined} text
 * @returns {number|null}
 */
export function parseDateMs(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  const m = DATE_RE.exec(s);
  if (!m) return null;
  const [, y, mo, d] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  // 2 月 31 日这类不存在的日期：Date.UTC 会进位，回读月份对不上就判无效
  if (new Date(ms).getUTCMonth() !== month - 1) return null;
  return ms;
}

/**
 * 条目「什么时候的事」：先 `日期：` 字段，再文件 mtime。
 * @param {{date?:string|null, file?:string|null, mtimeMs?:number|null}} entry
 * @returns {{ms:number|null, source:'date'|'mtime'|'none'}}
 */
export function entryDateOf(entry) {
  const fromField = parseDateMs(entry?.date);
  if (fromField !== null) return { ms: fromField, source: 'date' };
  if (Number.isFinite(entry?.mtimeMs)) return { ms: entry.mtimeMs, source: 'mtime' };
  const file = entry?.file;
  if (typeof file === 'string' && file !== '') {
    try {
      return { ms: fs.statSync(file).mtimeMs, source: 'mtime' };
    } catch {
      /* 文件没了就当算不出来 */
    }
  }
  return { ms: null, source: 'none' };
}

/**
 * 条目的新鲜度。
 * @param {{entry:object, now?:number|Date}} o
 * @returns {{freshness:number, age_days:number, freshness_source:'date'|'mtime'|'none',
 *            half_life_days:number, type:string|null}}
 *   freshness 落在 [0, 1]，保留 3 位小数；禁止类恒为 1；
 *   age_days 保留 2 位小数，未来日期按 0；
 *   两份依据都没有（无日期字段、无文件、stat 失败）时 freshness = 1、age_days = null，
 *   freshness_source = 'none'——宁可当新鲜的，也不因为读不到而把条目踩下去。
 */
export function freshnessOf({ entry, now } = {}) {
  const nowMs = now instanceof Date
    ? now.getTime()
    : (Number.isFinite(now) ? Number(now) : Date.now());
  const type = typeof entry?.type === 'string' && entry.type.trim() !== '' ? entry.type.trim() : null;
  const halfLifeDays = halfLifeOf(type);
  const { ms, source } = entryDateOf(entry);

  if (ms === null) {
    return { freshness: 1, age_days: null, freshness_source: 'none', half_life_days: halfLifeDays, type };
  }

  const rawAge = (nowMs - ms) / MS_PER_DAY;
  const ageDays = rawAge > 0 ? rawAge : 0;
  const freshness = halfLifeDays === Infinity ? 1 : r3(Math.min(1, Math.pow(2, -ageDays / halfLifeDays)));

  return {
    freshness,
    age_days: r2(ageDays),
    freshness_source: source,
    half_life_days: halfLifeDays,
    type,
  };
}

/**
 * 本地时区的「今天」按 YYYY-MM-DD 输出。
 * 用本地日期而不是 UTC：用户说的「今天」是自己日历上的今天。
 * @param {number|Date} [now]
 * @returns {string}
 */
export function localDateKey(now = Date.now()) {
  const d = now instanceof Date ? now : new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 记忆库里最新一条条目的日期键（YYYY-MM-DD）。
 * 只读 index.md 的解析结果，不扫 entries/ 目录，不 stat 任何文件。
 * @param {{items?:{date?:string|null}[]}|null} index parseIndex / loadAll 的 index
 * @returns {string|null} 一条都解析不出来时 null
 */
export function latestIndexDateKey(index) {
  let max = null;
  for (const it of index?.items ?? []) {
    const date = typeof it?.date === 'string' ? it.date.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    if (max === null || date > max) max = date;
  }
  return max;
}

/**
 * 记忆库是否还没提炼今天的对话：index.md 最新条目日期早于今天。
 * 今天已经写过条目 → false；index 一条都没有 → false（空库不该报「没提炼」）。
 * @param {{index?:object, now?:number|Date}} o
 * @returns {boolean}
 */
export function needsConsolidation({ index, now } = {}) {
  const latest = latestIndexDateKey(index);
  if (latest === null) return false;
  return latest < localDateKey(now ?? Date.now());
}
