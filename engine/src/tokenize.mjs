// tokenize.mjs — 中英混合分词器（零依赖，只读）
//
// 规则（固定，不要自己发挥）：
//   中文串（\u4e00-\u9fa5 连续段）：
//     · 单字：各出一个 token，权重 0.5
//     · 二元组（相邻两字）：各出一个 token，权重 1.0（「中文词」→ 中文 / 文词）
//   英文数字串（[A-Za-z0-9_.]+）：整体小写为一个 token，权重 1.0（「3.5%」→ 3.5）
//   其余字符：丢弃
//
// token 形如 { term, weight, pos }，pos 是 term 在原串中的起始下标（供 snippet 取位置）。

const CHUNK_RE = /[\u4e00-\u9fa5]+|[A-Za-z0-9_.]+/g;

export const WEIGHT_CJK_SINGLE = 0.5;
export const WEIGHT_CJK_BIGRAM = 1.0;
export const WEIGHT_ASCII = 1.0;

/**
 * 切词。
 * @param {string} text 任意文本
 * @returns {{term:string, weight:number, pos:number}[]} 按出现顺序
 */
export function tokenize(text) {
  const src = typeof text === 'string' ? text : String(text ?? '');
  const out = [];
  if (src === '') return out;

  CHUNK_RE.lastIndex = 0;
  let m;
  while ((m = CHUNK_RE.exec(src)) !== null) {
    const chunk = m[0];
    const base = m.index;
    const isCjk = /[\u4e00-\u9fa5]/.test(chunk[0]);

    if (!isCjk) {
      out.push({ term: chunk.toLowerCase(), weight: WEIGHT_ASCII, pos: base });
      continue;
    }

    // 单字
    for (let i = 0; i < chunk.length; i++) {
      out.push({ term: chunk[i], weight: WEIGHT_CJK_SINGLE, pos: base + i });
    }
    // 二元组
    for (let i = 0; i + 1 < chunk.length; i++) {
      out.push({ term: chunk.slice(i, i + 2), weight: WEIGHT_CJK_BIGRAM, pos: base + i });
    }
  }
  return out;
}

/**
 * 去重后的词表（保留首次出现顺序）。
 * @param {string} text
 * @returns {string[]}
 */
export function terms(text) {
  const seen = new Set();
  const out = [];
  for (const t of tokenize(text)) {
    if (seen.has(t.term)) continue;
    seen.add(t.term);
    out.push(t.term);
  }
  return out;
}
