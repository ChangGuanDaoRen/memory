// retrieve.mjs — 倒排 + 字段加权 BM25 检索（零依赖，只读）
//
// 设计要点：
//   · 五个字段各自独立算 BM25（k1=1.5, b=0.75），再按字段权重加权求和；
//   · 文档侧 tf 与长度都用分词器的权重（单字 0.5、二元组/英文 1.0），
//     这样单字命中天然比二元组命中弱；
//   · 查询走同一个分词器，同一个词在查询里重复出现只算一次（去重）；
//   · 没有任何命中就返回 []，绝不编造结果。
//   · 每条结果额外带两个覆盖率（都只是测量值，不参与过滤）：
//       coverage    = 命中的查询词（分词器权重）和 / 查询词权重总和（旧口径，保留对照）；
//       idfCoverage = 命中的查询词 IDF 和 / 查询词 IDF 总和（新口径）；
//   · minCoverage 默认 0 = 不过滤（只给分数，判断权交给上层）。
//     想显式过滤时传 minCoverage: 0.4 之类；宁可打分低也不要误杀真实查询。
//   · IDF 用标准 BM25 形式，df 为「含该词的文档数」（跨字段去重），N 为文档总数。
//     df=0 的词（库里根本没有）不计入 idfCoverage 的分母：
//     它表达的是「库里不存在」，不是「命中得不够」，算进分母只会把真查询的分数压低。
//   · 时间衰减只进排序分：rankScore = bm25Score × (0.7 + 0.3 × freshness)。
//     新鲜度最低只能把分数压到 70%，旧但极相关的记忆不会被彻底压死；
//     衰减永远不过滤、不删除（见 lifecycle.mjs）。

import { loadAll } from './parse.mjs';
import { tokenize } from './tokenize.mjs';
import { freshnessOf } from './lifecycle.mjs';

export const FIELD_WEIGHTS = {
  标题: 3.0,
  为什么记: 1.5,
  正文: 1.0,
  类型: 0.5,
  来源: 0.5,
};

export const K1 = 1.5;
export const B = 0.75;
export const DEFAULT_MIN_COVERAGE = 0;
/** 排序分里 freshness 能占的最大比重（0.3）：新鲜度最多把分数压到 70% */
export const FRESHNESS_WEIGHT = 0.3;
/** 排序分的保底系数（0.7）：旧但极相关的记忆仍保留七成分数 */
export const FRESHNESS_FLOOR = 1 - FRESHNESS_WEIGHT;

/**
 * 排序分 = bm25 × (0.7 + 0.3 × freshness)。只影响排序，不影响是否返回。
 * @param {number} bm25Score
 * @param {number} freshness 0~1
 * @returns {number}
 */
export function rankScoreOf(bm25Score, freshness) {
  const b = Number.isFinite(bm25Score) ? bm25Score : 0;
  const f = Number.isFinite(freshness) ? Math.min(1, Math.max(0, freshness)) : 1;
  return b * (FRESHNESS_FLOOR + FRESHNESS_WEIGHT * f);
}

const FIELD_NAMES = Object.keys(FIELD_WEIGHTS);
const SNIPPET_RADIUS = 40;
const SNIPPET_MAX_SEGS = 2;
const MATCHED_TERMS_MAX = 10;
/** 标题退化为正文前缀时取多少字 */
const BODY_TITLE_CHARS = 40;
/** 纯编号 / 纯数字串：只有数字与分隔符（20261130-012、12345、2026.11.30） */
const NUMERIC_TITLE_RE = /^[\d\s._\-/]+$/;

/**
 * 标题是否退化：空 / 等于 id / 纯编号或纯数字串。
 * 只有退化的标题才需要在建索引时回退，原字段一律不动。
 * @param {string|null|undefined} title
 * @param {string|null|undefined} id
 * @returns {boolean}
 */
export function isDegradedTitle(title, id) {
  const t = typeof title === 'string' ? title.trim() : '';
  if (t === '') return true;
  if (id && t === id) return true;
  if (NUMERIC_TITLE_RE.test(t)) return true;
  return false;
}

/** 取前 n 个字符（按码点，压掉换行与多余空白） */
function firstChars(text, n) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  const flat = s.replace(/\s+/g, ' ').trim();
  return [...flat].slice(0, n).join('');
}

/**
 * 建索引时挑一个参与打分的标题（不动 entry 原字段）：
 *   field → 标题字段本身可用；
 *   index → 退化了，用 index.md 里该 id 那句话；
 *   body  → index 里也没有，退回正文前 40 字。
 * @returns {{title:string, source:'field'|'index'|'body'}}
 */
function pickTitle(rawTitle, id, oneLine, body) {
  const t = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (!isDegradedTitle(t, id)) return { title: t, source: 'field' };
  const line = typeof oneLine === 'string' ? oneLine.trim() : '';
  if (line) return { title: line, source: 'index' };
  return { title: firstChars(body, BODY_TITLE_CHARS), source: 'body' };
}

/** 一条记录里取五个字段的文本（缺字段按空串处理） */
function fieldsOf(entry) {
  return {
    标题: entry?.title ?? '',
    为什么记: entry?.why ?? '',
    正文: entry?.body ?? '',
    类型: entry?.type ?? '',
    来源: entry?.source ?? '',
  };
}

/** 字段文本 → { postings:Map<term,Map<docIdx,tf>>, lens:number[], avgdl, n } */
function emptyFieldIndex() {
  return { postings: new Map(), lens: [], avgdl: 1, n: 0 };
}

function addDocTerm(fieldIdx, docIdx, term, tf) {
  let m = fieldIdx.postings.get(term);
  if (!m) { m = new Map(); fieldIdx.postings.set(term, m); }
  m.set(docIdx, (m.get(docIdx) ?? 0) + tf);
}

/**
 * 建索引。
 * @param {{rootDir?:string, now?:number|Date}} o now 只影响新鲜度计算（测试可注入）
 * @returns {{root:string, docs:{id:string, title:string, title_source:string, fields:object, freshness:number, age_days:number|null, freshness_source:string, half_life_days:number}[], fields:object, df:Map<string,number>, docCount:number}}
 */
export function buildIndex({ rootDir, now, filter = null } = {}) {
  const lib = rootDir === undefined ? loadAll() : loadAll(rootDir);
  const nowMs = now instanceof Date ? now.getTime() : (Number.isFinite(now) ? Number(now) : Date.now());
  // id → index.md 的一句话，标题退化时拿它顶上（同一 id 只取第一行）
  const oneLineById = new Map();
  for (const it of lib.index?.items ?? []) {
    if (it.id && it.oneLine && !oneLineById.has(it.id)) oneLineById.set(it.id, it.oneLine);
  }
  const docs = [];
  const fields = Object.create(null);
  for (const name of FIELD_NAMES) fields[name] = emptyFieldIndex();
  // 文档频率：df[term] = 含该词的文档数（同一文档跨字段只算一次）
  const df = new Map();

  for (const e of lib.entries) {
    // 访问控制过滤必须在建索引前执行：无权读取的条目不能参与打分/命中/主题词统计。
    if (typeof filter === 'function' && !filter(e)) continue;
    const docIdx = docs.length;
    const id = e.id ?? e.relPath ?? `doc${docIdx}`;
    const f = fieldsOf(e);
    // 标题字段退化时只在索引里替换，e.title / e.raw 保持原样
    const picked = pickTitle(f.标题, e.id ?? id, oneLineById.get(e.id ?? id), e.body);
    f.标题 = picked.title;
    // 新鲜度在建模时算一次（只读日期字段 / mtime），检索时直接用
    const fresh = freshnessOf({ entry: e, now: nowMs });
    docs.push({
      id,
      fields: f,
      title: picked.title,
      title_source: picked.source,
      freshness: fresh.freshness,
      age_days: fresh.age_days,
      freshness_source: fresh.freshness_source,
      half_life_days: fresh.half_life_days,
    });
    const docTerms = new Set();

    for (const name of FIELD_NAMES) {
      const text = f[name];
      const fi = fields[name];
      let len = 0;
      if (text) {
        for (const t of tokenize(text)) {
          len += t.weight;
          addDocTerm(fi, docIdx, t.term, t.weight);
          docTerms.add(t.term);
        }
      }
      fi.lens[docIdx] = len;
      if (len > 0) fi.n += 1;
    }

    for (const term of docTerms) df.set(term, (df.get(term) ?? 0) + 1);
  }

  for (const name of FIELD_NAMES) {
    const fi = fields[name];
    let total = 0;
    for (const len of fi.lens) total += len ?? 0;
    fi.avgdl = fi.n > 0 ? total / fi.n : 1;
    if (!(fi.avgdl > 0)) fi.avgdl = 1;
  }

  return { root: lib.root, docs, fields, df, docCount: docs.length };
}

/**
 * 单词的 BM25 形式 IDF。
 *   idf(t) = log(1 + (N - df + 0.5) / (df + 0.5))
 * df = 0（库里没有这个词）返回最大 IDF。注意：这些词只用于打分诊断，
 * 不计入 idfCoverage 的分母（见 search）。
 * @param {{df?:Map<string,number>, docCount:number}} index
 * @param {string} term
 * @returns {number} > 0
 */
export function idfOf(index, term) {
  const N = index?.docCount ?? 0;
  const df = index?.df?.get(term) ?? 0;
  if (df <= 0) return Math.log(1 + (N + 0.5) / 0.5);
  return Math.log(1 + (N - df + 0.5) / (df + 0.5));
}

/** 单字段、单词的 BM25 贡献 */
function bm25(idfBase, fi, docIdx, term) {
  const m = fi.postings.get(term);
  if (!m) return 0;
  const tf = m.get(docIdx);
  if (!tf) return 0;
  const df = m.size;
  const N = Math.max(idfBase, df);
  const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
  const len = fi.lens[docIdx] ?? 0;
  const denom = tf + K1 * (1 - B + B * (len / fi.avgdl));
  return idf * ((tf * (K1 + 1)) / (denom || 1));
}

/** 命中词在字段里的位置区间 → snippet 片段 */
function collectSegments(text, positions) {
  const segs = [];
  const sorted = [...positions].sort((a, b) => a.start - b.start);
  for (const { start, end } of sorted) {
    const s = Math.max(0, start - SNIPPET_RADIUS);
    const e = Math.min(text.length, end + SNIPPET_RADIUS);
    const last = segs[segs.length - 1];
    if (last && s <= last.end) last.end = Math.max(last.end, e);
    else segs.push({ start: s, end: e });
  }
  return segs;
}

function makeSnippet(fields, querySet) {
  // 优先正文，其次标题，再次其余字段；取第一个有命中的字段
  const order = ['正文', '标题', '为什么记', '来源', '类型'];
  for (const name of order) {
    const text = fields[name];
    if (!text) continue;
    const positions = [];
    for (const t of tokenize(text)) {
      if (querySet.has(t.term)) positions.push({ start: t.pos, end: t.pos + t.term.length });
    }
    if (positions.length === 0) continue;
    const segs = collectSegments(text, positions).slice(0, SNIPPET_MAX_SEGS);
    return segs
      .map((s) => (text.slice(s.start, s.end) || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('…');
  }
  return '';
}

/**
 * 检索。
 * @param {{index:object, query:string, topK?:number, minCoverage?:number}} o
 *   minCoverage 默认 0（不过滤）；idfCoverage 始终返回，供上层自行判断。
 * @returns {{id:string, title:string, title_source:'field'|'index'|'body', score:number, bm25_score:number, freshness:number, age_days:number|null, freshness_source:string, coverage:number, idfCoverage:number, matchedFields:string[], matchedTerms:string[], snippet:string}[]}
 *   score 是排序分（含衰减），bm25_score 是原始 BM25，两者都只是测量值。
 */
export function search({ index, query, topK = 20, minCoverage = DEFAULT_MIN_COVERAGE } = {}) {
  if (!index || !Array.isArray(index.docs)) throw new Error('search 需要 buildIndex 的返回值');
  const q = typeof query === 'string' ? query : String(query ?? '');

  // 查询词去重（同一个词重复出现只算一次），保留首次出现顺序；
  // 同一个词理论上只会有一种权重，取最大以防分词器将来引入别的情形。
  const qWeights = new Map();
  for (const t of tokenize(q)) {
    const prev = qWeights.get(t.term);
    if (prev === undefined || t.weight > prev) qWeights.set(t.term, t.weight);
  }
  const qTerms = [...qWeights.keys()];
  if (qTerms.length === 0) return [];

  let queryWeightTotal = 0;
  for (const w of qWeights.values()) queryWeightTotal += w;

  const qIdf = new Map();
  let queryIdfTotal = 0;
  for (const term of qTerms) {
    const v = idfOf(index, term);
    qIdf.set(term, v);
    // 分母只算库里存在的词（df > 0）。df = 0 说明库里根本没有这个词，
    // 不该算进「你能覆盖多少查询词」的分母。
    if ((index.df?.get(term) ?? 0) > 0) queryIdfTotal += v;
  }

  const querySet = new Set(qTerms);
  const limit = Number.isFinite(topK) && topK > 0 ? Math.floor(topK) : 0;
  if (limit === 0) return [];

  const scores = new Array(index.docs.length).fill(0);
  const hits = new Array(index.docs.length); // docIdx -> Set(fieldName)
  const hitTermSets = new Array(index.docs.length); // docIdx -> Set(term)，用于 coverage 去重
  const hitWeights = new Array(index.docs.length).fill(0);
  const hitIdfWeights = new Array(index.docs.length).fill(0);

  for (const name of FIELD_NAMES) {
    const fi = index.fields[name];
    const w = FIELD_WEIGHTS[name];
    for (const term of qTerms) {
      const m = fi.postings.get(term);
      if (!m) continue;
      for (const [docIdx, tf] of m) {
        if (!tf) continue;
        const s = bm25(index.docCount, fi, docIdx, term) * w;
        if (s <= 0) continue;
        scores[docIdx] += s;
        if (!hits[docIdx]) hits[docIdx] = new Set();
        hits[docIdx].add(name);
        // 一个词只要在任一字段命中，就只贡献一次权重
        let seen = hitTermSets[docIdx];
        if (!seen) { seen = new Set(); hitTermSets[docIdx] = seen; }
        if (!seen.has(term)) {
          seen.add(term);
          hitWeights[docIdx] += qWeights.get(term) ?? 0;
          hitIdfWeights[docIdx] += qIdf.get(term) ?? 0;
        }
      }
    }
  }

  const out = [];
  for (let i = 0; i < scores.length; i++) {
    if (scores[i] <= 0) continue;
    const doc = index.docs[i];
    const matchedTerms = [...(hitTermSets[i] ?? [])]
      .sort((a, b) => (qWeights.get(b) - qWeights.get(a)) || qTerms.indexOf(a) - qTerms.indexOf(b))
      .slice(0, MATCHED_TERMS_MAX);
    const freshness = Number.isFinite(doc.freshness) ? doc.freshness : 1;
    out.push({
      id: doc.id,
      title: doc.title ?? '',
      title_source: doc.title_source ?? 'field',
      score: rankScoreOf(scores[i], freshness),
      bm25_score: scores[i],
      freshness,
      age_days: doc.age_days ?? null,
      freshness_source: doc.freshness_source ?? 'none',
      coverage: queryWeightTotal > 0 ? hitWeights[i] / queryWeightTotal : 0,
      // clamp 到 [0,1]：全命中时浮点累加会给出 1+ε（实测 1.0000000000000004）
      idfCoverage: queryIdfTotal > 0
        ? Math.min(1, Math.max(0, hitIdfWeights[i] / queryIdfTotal))
        : 0,
      matchedFields: FIELD_NAMES.filter((n) => hits[i]?.has(n)),
      matchedTerms,
      snippet: makeSnippet(doc.fields, querySet),
    });
  }

  // 衰减已经乘进 score，这里只按排序分降序；同分按 id 稳定排序
  out.sort((a, b) => (b.score - a.score) || String(a.id).localeCompare(String(b.id)));
  const threshold = Number.isFinite(minCoverage) ? minCoverage : 0;
  const kept = threshold > 0 ? out.filter((r) => r.idfCoverage >= threshold) : out;
  return kept.slice(0, limit);
}

/** 查询词的权重总和（含去重），诊断脚本用 */
export function queryWeightTotalOf(query) {
  const qWeights = new Map();
  for (const t of tokenize(typeof query === 'string' ? query : String(query ?? ''))) {
    const prev = qWeights.get(t.term);
    if (prev === undefined || t.weight > prev) qWeights.set(t.term, t.weight);
  }
  let total = 0;
  for (const w of qWeights.values()) total += w;
  return total;
}
