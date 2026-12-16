// context.mjs — get_context：把检索结果打包成给上层模型看的「记忆上下文」（零依赖，只读）
//
// 设计要点：
//   · 不做硬过滤：检索只给分数（score / idf_coverage），判断权交给上层模型；
//   · 预算按保守估算：中文 字数 × 1.0 + 非中文 字符数 / 4，再 × 1.1（估算，不是精确 token 数）；
//   · 按 score 降序装箱，装不下就停，剩下的数量进 omitted.count；
//   · 正文原样返回，绝不摘要 / 改写 / 截断；
//   · state 里没有依据的字段一律 null，不填 0 / false / 猜的值；
//   · 分数低不是错误，但要让上层知道：warnings 会给出 no_match / low_confidence /
//     weak_coverage / topic_miss / topic_absent / budget_too_small / unconsolidated，可能同时出现多个。
//   · 主题词 = 查询分词后去掉虚字、停用词（整词匹配）与 CJK 单字，剩下的二元组与英文词。
//   · topic_miss：主题词里 df>0 的那几个（按 IDF 取前 K）如果一个都没被 top1 命中，
//     或者一个都不剩，说明「分数看着不低，其实不贴题」。只警告，不过滤、不降分。
//   · topic_absent：所有主题词的 df 都是 0（或压根没有主题词），库里根本没有这个话题；
//     比 topic_miss 更强。此时 top1 不设分数门槛、不丢弃，照常返回。
//
// 口径（重要）：topic_absent 的判定是「库里有没有任何主题词出现过」（df>0 即算出现过），
// 不判断「是不是同一个话题」。因此只在书名/引用里出现过一次的词会阻止该告警，
// 这是有意为之：宁可少报，不可错报。

import { buildIndex, search, idfOf } from './retrieve.mjs';
import { tokenize } from './tokenize.mjs';
import { STOPCHAR_SET, STOPWORD_SET } from './stopchars.mjs';
import { loadAll } from './parse.mjs';
import { needsConsolidation } from './lifecycle.mjs';

export const SCHEMA_VERSION = 'memory-context/1.0';
export const DEFAULT_BUDGET = 3000;
/** top1 score 低于这个值 → low_confidence（分数是 BM25 加权和，量级随库变化，只是提醒） */
export const LOW_SCORE = 8;
/** top1 idfCoverage 低于这个值 → weak_coverage */
export const WEAK_COVERAGE = 0.25;
/** topic_miss 只看查询里 IDF 最高的这几个词 */
export const TOPIC_TERMS_K = 3;
/** context_summary 里标题截断长度 */
export const SUMMARY_TITLE_CHARS = 20;

const CJK_CHAR_RE = /[\u4e00-\u9fa5]/g;
const CJK_BIGRAM_RE = /^[\u4e00-\u9fa5]{2}$/;
const SINGLE_CJK_RE = /^[\u4e00-\u9fa5]$/;
const SEARCH_TOP_K = 1000;

/**
 * 保守 token 估算：中文 字数 × 1.0 + 非中文 字符数 / 4，结果 × 1.1，向上取整。
 * 这是估算值，用来卡预算，不追求与真实 tokenizer 一致。
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (s === '') return 0;
  const cjk = (s.match(CJK_CHAR_RE) ?? []).length;
  const other = s.length - cjk;
  return Math.ceil((cjk * 1.0 + other / 4) * 1.1);
}

/** 空串 / 纯空白 → null */
function nz(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** 数字字段：有值且能解析才算数，其余 null（不填 0） */
function numOrNull(v) {
  const s = nz(v);
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 浮点收尾，避免 0.5398000000001 这种尾巴 */
function r4(x) {
  return Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : 0;
}

/**
 * 这个词是不是虚字词：单字在虚字表里，或 CJK 二元组任一字在虚字表里。
 * 另外整词命中停用词表（什么 / 程度 / 情况 …）也算虚字词（整词相等，不做子串匹配）。
 * ASCII 词（如 xyz）不属于二元组，只查停用词表。
 * @param {string} term
 * @returns {boolean}
 */
function isStopTerm(term) {
  if (STOPWORD_SET.has(term)) return true;
  if (term.length === 1) return STOPCHAR_SET.has(term);
  if (CJK_BIGRAM_RE.test(term)) return STOPCHAR_SET.has(term[0]) || STOPCHAR_SET.has(term[1]);
  return false;
}

/**
 * 能不能当主题词：CJK 单字不参与主题判定，虚字 / 停用词也排除。
 * @param {string} term
 * @returns {boolean}
 */
function isTopicTerm(term) {
  if (SINGLE_CJK_RE.test(term)) return false;
  return !isStopTerm(term);
}

/**
 * 查询里所有候选主题词（不看 df，保留首次出现顺序）。
 * @param {string} query
 * @returns {string[]}
 */
export function topicCandidatesOf(query) {
  const out = [];
  const seen = new Set();
  for (const t of tokenize(typeof query === 'string' ? query : String(query ?? ''))) {
    if (seen.has(t.term)) continue;
    seen.add(t.term);
    if (isTopicTerm(t.term)) out.push(t.term);
  }
  return out;
}

/**
 * 库里是否完全没有这个话题：候选主题词为空，或每个候选的 df 都是 0。
 * 这种情况不是「排得不准」，是「没有答案」→ topic_absent。
 * @param {object} index buildIndex 的返回值
 * @param {string} query
 * @returns {boolean}
 */
export function topicAbsentOf(index, query) {
  const cands = topicCandidatesOf(query);
  if (cands.length === 0) return true;
  return cands.every((term) => (index?.df?.get(term) ?? 0) === 0);
}

/**
 * 查询里「主题词」：先去掉 CJK 单字、虚字与停用词，再剔除 df=0（库里根本没有这个词），
 * 剩下的按 IDF 从高到低取前 K 个。
 * 这些词最稀有，最能代表这条查询到底在问什么；top1 一个都没命中就不贴题。
 * @param {object} index buildIndex 的返回值
 * @param {string} query
 * @returns {string[]} 0～K 个词，按 IDF 降序
 */
export function topicTermsOf(index, query) {
  const scored = [];
  for (const term of topicCandidatesOf(query)) {
    // df=0 的词表达「库里不存在」，不是主题，先排除
    if ((index?.df?.get(term) ?? 0) <= 0) continue;
    scored.push({ term, idf: idfOf(index, term) });
  }
  scored.sort((a, b) => (b.idf - a.idf) || a.term.localeCompare(b.term));
  return scored.slice(0, TOPIC_TERMS_K).map((x) => x.term);
}

/** 这条记忆命中了哪几个主题词（按它自己的五个字段切词判断） */
function topicHitsOf(entry, topicTerms) {
  if (topicTerms.length === 0) return [];
  const docTerms = new Set();
  for (const text of [entry?.title, entry?.why, entry?.body, entry?.type, entry?.source]) {
    if (!text) continue;
    for (const t of tokenize(text)) docTerms.add(t.term);
  }
  return topicTerms.filter((term) => docTerms.has(term));
}

/** 一条记忆在预算里的估算开销：按要吐出去的文字算 */
function tokensOfMemory(m) {
  return estimateTokens(
    [m.id, m.title, m.body, m.type, m.source, m.why_remember]
      .filter((v) => typeof v === 'string')
      .join('\n'),
  );
}

/** 一批记忆讲什么：top3 的 type + 标题前 20 字，不调模型 */
function buildSummary(memories) {
  if (memories.length === 0) return '没有匹配的记忆';
  const parts = memories.slice(0, 3).map((m) => {
    const t = m.title ?? m.id ?? '';
    return `${m.type ?? '未分类'}·${t.slice(0, SUMMARY_TITLE_CHARS)}`;
  });
  return `这批记忆主要涉及 ${parts.join('；')}`;
}

/** 检索结果 + 条目 → 对外 schema 里的 memory 对象 */
function toMemory(r, entry, oneLine = null, topicTerms = []) {
  const extras = entry?.extras ?? {};
  // 头部只有 `# id` 的条目，title 会等于 id；这时用 index.md 的一句话顶替
  const rawTitle = nz(entry?.title);
  // 检索结果里的 title 已在建索引时按 字段 → index.md 一句话 → 正文前 40 字 回退过
  const title = nz(r.title) ?? (rawTitle !== null && rawTitle !== r.id ? rawTitle : (oneLine ?? rawTitle));
  return {
    id: r.id,
    title,
    body: entry?.body ?? null,
    type: entry?.type ?? null,
    source: entry?.source ?? null,
    why_remember: entry?.why ?? null,
    retrieval: {
      score: r4(r.score),
      idf_coverage: r4(r.idfCoverage),
      matched_terms: Array.isArray(r.matchedTerms) ? [...r.matchedTerms] : [],
      // 命中的主题词（查询里 IDF 最高的几个词）；top1 这个数组为空 → topic_miss
      topic_terms_hit: topicHitsOf(entry, topicTerms),
      matched_by: ['keyword'],
    },
    state: {
      // 库里只有 状态 / 重要度 两个字段；置信度与最后确认时间没有任何依据 → null
      status: nz(extras['状态']),
      confidence: null,
      importance: numOrNull(extras['重要度']),
      last_confirmed_at: null,
      // 时间衰减（只用于排序，本条仍然在结果里）：0~1，禁止类恒为 1
      freshness: Number.isFinite(r.freshness) ? r.freshness : null,
      age_days: Number.isFinite(r.age_days) ? r.age_days : null,
      // 'date' 来自条目的 `日期：` 字段，'mtime' 是日期算不出来时退回的文件修改时间
      freshness_source: nz(r.freshness_source),
    },
  };
}

/** 预算装不下时的骨架：只给标题与为什么记，正文为 null（不截断、不编造） */
function toStub(m) {
  return { ...m, body: null };
}

/** scope 过滤：匹配 type / id / 相对路径，任一命中即保留 */
function matchesScope(entry, id, scope) {
  if (scope === undefined || scope === null || String(scope).trim() === '') return true;
  const s = String(scope).trim();
  if (entry?.type === s) return true;
  if (String(id).startsWith(s)) return true;
  const rel = entry?.relPath;
  if (typeof rel === 'string' && rel.replace(/\\/g, '/').startsWith(s.replace(/\\/g, '/'))) return true;
  return false;
}

/**
 * 取记忆上下文。
 * @param {{rootDir?:string, task:string, budget?:number, scope?:string, minScore?:number|null, topK?:number, now?:number|Date}} o
 *   now 只影响时间衰减与「今天是否已提炼」的判定，测试可注入；生产不传。
 *   topK（可选）：检索候选上限，默认 SEARCH_TOP_K（1000）。只截候选，不再二次排序；
 *   预算仍是最终决定吐几条的闸门，所以 topK 大了也不会超预算。
 *   注：title 取条目的 标题 字段；库里多数条目的头部只是 `# id`（title 等于 id），
 *   这时回退到 index.md 那一句话，否则 context_summary 和标题列全是编号，没法看。
 *   正文永远取条目文件原文，不因这个回退而变。
 * @returns {{schema_version:string, request:object, context_summary:string, memories:object[], warnings:string[], omitted:{count:number, reason:string|null}}}
 */
export function getContext({ rootDir, task, budget = DEFAULT_BUDGET, scope, minScore = null, topK = null, now, filter = null } = {}) {
  const root = rootDir;
  const nowMs = now instanceof Date ? now.getTime() : (Number.isFinite(now) ? Number(now) : Date.now());
  // filter(entry) 是服务端访问策略；在建索引与取正文前都生效，避免越权条目影响分数或泄露内容。
  const index = buildIndex({ rootDir: root, now: nowMs, filter });
  const lib = loadAll(root);

  // id → 条目（同 id 多条时取第一条，与 verify 的重复 ID 报告互为参照）
  const byId = new Map();
  for (const e of lib.entries) {
    if (e.id && !byId.has(e.id)) byId.set(e.id, e);
  }
  // id → index.md 的一句话（只在 title 退化成本身 id 时当作标题用）
  const oneLineById = new Map();
  for (const it of lib.index.items ?? []) {
    if (it.id && it.oneLine && !oneLineById.has(it.id)) oneLineById.set(it.id, it.oneLine);
  }

  const rawTask = typeof task === 'string' ? task : String(task ?? '');
  // 主题词只跟查询有关，先算一次；df=0 的词已在 topicTermsOf 里排除
  const topicTerms = topicTermsOf(index, rawTask);
  // 所有主题词 df=0（或没有主题词）→ 库里根本没这个话题
  const topicAbsent = topicAbsentOf(index, rawTask);
  const k = Number.isFinite(topK) && topK > 0 ? Math.floor(topK) : SEARCH_TOP_K;
  let hits = search({ index, query: rawTask, topK: k });
  if (Number.isFinite(minScore)) hits = hits.filter((r) => r.score >= minScore);

  const candidates = [];
  for (const r of hits) {
    const entry = byId.get(r.id) ?? null;
    if (!entry) continue;
    if (typeof filter === 'function' && !filter(entry)) continue;
    if (!matchesScope(entry, r.id, scope)) continue;
    candidates.push(toMemory(r, entry, oneLineById.get(r.id) ?? null, topicTerms));
  }

  const warnings = [];
  if (candidates.length === 0) warnings.push('no_match');
  // topic_absent 与 top1 无关：库里没这个话题就是没有，top1 照常给（不设门槛、不丢弃）
  if (topicAbsent) warnings.push('topic_absent');

  const top1 = candidates[0] ?? null;
  if (top1) {
    if (top1.retrieval.score < LOW_SCORE) warnings.push('low_confidence');
    if (top1.retrieval.idf_coverage < WEAK_COVERAGE) warnings.push('weak_coverage');
    // 主题词算不出任何一个 → 查询里没有可用的主题词，直接判 topic_miss；
    // 有主题词但 top1 一个都没命中 → 分数不算低但也不贴题。只提示，不过滤
    // （topic_absent 时这里通常也会命中，两条告警可以同时出现）
    if (topicTerms.length === 0) {
      warnings.push('topic_miss');
    } else if (top1.retrieval.topic_terms_hit.length === 0) {
      warnings.push('topic_miss');
    }
  }

  // 库里最新条目的日期早于今天 → 今天的对话还没提炼。
  // 只看 index.md 的解析结果（已在内存里），不扫目录、不 stat 文件。
  if (needsConsolidation({ index: lib.index, now: nowMs })) warnings.push('unconsolidated');

  // 摘要先算（它本身也占预算）；预算连摘要都装不下时摘要留空，保证 used_tokens ≤ budget
  let summary = buildSummary(candidates);
  let used = estimateTokens(summary);
  if (used > budget) { summary = ''; used = 0; }

  const memories = [];
  let stoppedByBudget = false;
  for (const m of candidates) {
    const t = tokensOfMemory(m);
    if (used + t > budget) { stoppedByBudget = true; break; }
    used += t;
    memories.push(m);
  }

  // 一条都装不下但确实有命中：仍然把 top1 的标题与 why 交出去（正文 null，不截断）
  if (stoppedByBudget && memories.length === 0 && top1) {
    memories.push(toStub(top1));
    warnings.push('budget_too_small');
  }

  const omittedCount = Math.max(0, candidates.length - memories.length);

  return {
    schema_version: SCHEMA_VERSION,
    request: {
      task: rawTask,
      budget,
      used_tokens: used,
      generated_at: new Date().toISOString(),
    },
    context_summary: summary,
    memories,
    warnings,
    omitted: {
      count: omittedCount,
      reason: omittedCount > 0 ? (stoppedByBudget ? 'budget' : null) : null,
    },
  };
}
