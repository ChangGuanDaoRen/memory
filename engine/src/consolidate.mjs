// consolidate.mjs — 每日提炼：组装提示词 + 解析并硬校验模型输出（零依赖，只读）
//
// 这一版只做「生成草稿」：不写库、不碰记忆库的任何字节，也不调模型。
// 分工：
//   buildDailyPrompt({date, events, existingCatalog}) → 给模型看的提示词（模板 prompts/daily_consolidation.md）
//   parseDailyResult(raw, {events, existingCatalog, types, date}) → {ok, data|errors}
//
// 校验口径（宁可整份拒收，也不"尽力而为"地修）：
//   · 只认纯 JSON 或整块 ```json 围栏；围栏外夹带解释文字 → 拒。
//   · action 五值枚举；五字段恰好五个、逐字匹配；类型必须落在库内已有类型集合。
//   · CREATE 的 target_id / expected_hash 必须为 null；UPDATE 必须指向真实存在的 id
//     且 expected_hash 与目录里的 hash 前缀一致（防覆盖别人刚改的条目）。
//   · evidence_event_ids 只认传入的那批事件；CREATE / UPDATE 至少一条。
//   · 正文非空、≤ 2000 字符（按 Unicode 码点数，不是字节）。
//   · 不补字段、不改写、不截断；错误一律结构化返回。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadAll, DEFAULT_ROOT } from './parse.mjs';
import { sha256 } from './writer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const PROMPT_PATH = path.join(HERE, '..', 'prompts', 'daily_consolidation.md');
export const SCHEMA_VERSION = 'daily-memory/1.0';
export const ACTIONS = ['CREATE', 'UPDATE', 'NO_CHANGE', 'ARCHIVE_CANDIDATE', 'NEEDS_REVIEW'];
export const MEMORY_FIELDS = ['标题', '正文', '类型', '来源', '为什么记'];
export const SUMMARY_KEYS = ['personal_changes', 'project_updates', 'important_decisions', 'new_experiences', 'pending_items'];
export const STAT_KEYS = ['created', 'updated', 'no_change', 'archive_candidates', 'needs_review'];
export const BODY_MAX_CHARS = 2000;
export const EVENT_CAP_CHARS = 1200;   // 单条事件进提示词的正文上限
export const ONELINE_MAX_CHARS = 60;
export const HASH_PREFIX_CHARS = 12;
/** 库里一条类型都读不到时的兜底集合（只用于空库 / 新库） */
export const FALLBACK_TYPES = ['事实', '决策', '偏好', '禁止'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_RE = /^[0-9a-f]+$/i;
const MIN_HASH_PREFIX = 12;

// ---------------------------------------------------------------- 小工具

const nz = (v) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
};

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length <= n ? t : `${t.slice(0, n)}…`;
};

const charCount = (s) => Array.from(String(s ?? '')).length;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function dateFromId(id) {
  const s = String(id ?? '');
  return /^\d{8}-\d{3}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : null;
}

/** 保守 token 估算：中文按 1 字 1 token，其余按 4 字符 1 token，再 ×1.1（与 context.mjs 同口径） */
export function estimateTokens(text) {
  const s = typeof text === 'string' ? text : '';
  if (!s) return 0;
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  return Math.ceil(((cjk + (s.length - cjk) / 4)) * 1.1);
}

// ---------------------------------------------------------------- 目录（只读）

/**
 * 读记忆库，生成给模型看的「目录」：id + 日期 + 类型 + 内容 hash 前缀 + 一句话摘要。
 * 只读，不写任何文件。一句话优先取 index.md 那一行；没有就退回正文/标题前 40 字。
 * @param {string} rootDir 记忆库根目录
 * @returns {{root:string, items:object[], byId:Map<string,object>, types:string[], typeCounts:object}}
 */
export function loadCatalog(rootDir = DEFAULT_ROOT) {
  const all = loadAll(rootDir);
  const idx = new Map();
  for (const it of all.index.items) if (!idx.has(it.id)) idx.set(it.id, it);

  const items = [];
  const typeCounts = new Map();
  for (const e of all.entries) {
    const id = nz(e.id);
    if (!id) continue;
    const type = nz(e.type);
    if (type) typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
    const it = idx.get(id);
    const oneLine = nz(it?.oneLine)
      ?? nz(e.title && e.title !== id ? e.title : null)
      ?? clip(nz(e.body) ?? '', 40)
      ?? id;
    items.push({
      id,
      date: nz(e.date) ?? nz(it?.date) ?? dateFromId(id),
      type,
      hash: sha256(e.raw ?? ''),
      oneLine: clip(oneLine, ONELINE_MAX_CHARS),
      file: e.relPath ?? null,
    });
  }
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const types = [...typeCounts.keys()].sort((a, b) => (typeCounts.get(b) - typeCounts.get(a)) || a.localeCompare(b));
  return {
    root: all.root,
    items,
    byId: new Map(items.map((i) => [i.id, i])),
    types: types.length ? types : [...FALLBACK_TYPES],
    typeCounts: Object.fromEntries(typeCounts),
  };
}

/** 把 loadCatalog() 结果或裸数组统一成 {items, types, byId} */
function normalizeCatalog(input) {
  if (!input) return { items: [], types: [], byId: new Map() };
  if (Array.isArray(input)) {
    return { items: input, types: [], byId: new Map(input.map((i) => [i.id, i])) };
  }
  const items = Array.isArray(input.items) ? input.items : [];
  return {
    items,
    types: Array.isArray(input.types) ? input.types : [],
    byId: input.byId instanceof Map ? input.byId : new Map(items.map((i) => [i.id, i])),
  };
}

/** 目录 → 提示词里的行（一行一条，绝不带正文） */
export function renderCatalog(catalog) {
  const c = normalizeCatalog(catalog);
  if (!c.items.length) return '（记忆库为空）';
  return c.items.map((i) => {
    const date = i.date ?? dateFromId(i.id) ?? '?';
    const type = i.type ?? '?';
    const hash = String(i.hash ?? '').slice(0, HASH_PREFIX_CHARS) || '?';
    return `- ${i.id} | ${date} | ${type} | ${hash} | ${i.oneLine ?? ''}`;
  }).join('\n');
}

// ---------------------------------------------------------------- 提示词

function renderTemplate(template, vars) {
  let out = String(template ?? '');
  for (const [k, v] of Object.entries(vars)) {
    out = out.split(`{{${k}}}`).join(String(v ?? ''));
  }
  return out;
}

/** 事件 → 提示词里的行。只保留可核对字段，内容超长截断。 */
export function renderEvents(events, { cap = EVENT_CAP_CHARS } = {}) {
  if (!Array.isArray(events) || events.length === 0) return '（当天没有事件）';
  return events.map((e) => {
    const id = e?.event_id ?? '?';
    const ts = e?.ts ?? '?';
    const kind = [e?.role, e?.kind].filter(Boolean).join('/') || '?';
    const text = clip(String(e?.content ?? '').replace(/\r?\n/g, '\n    '), cap);
    return `- [${id}] ${ts} | ${kind} | ${text}`;
  }).join('\n');
}

/**
 * 组装每日提炼提示词。不读盘、不调模型（模板可显式传入，默认读 prompts/daily_consolidation.md）。
 * @param {object} o
 * @param {string} o.date YYYY-MM-DD
 * @param {object[]} o.events 事件数组（event_id / ts / role / kind / content）
 * @param {object|object[]} [o.existingCatalog] loadCatalog() 结果或目录条目数组
 * @param {string} [o.template] 覆盖模板正文
 * @param {number} [o.eventCap] 单条事件正文上限
 * @returns {{schema_version:string, date:string, prompt:string, meta:object}}
 */
export function buildDailyPrompt({ date, events, existingCatalog = null, template = null, eventCap = EVENT_CAP_CHARS } = {}) {
  if (!DATE_RE.test(String(date ?? ''))) {
    throw new TypeError(`date 必须是 YYYY-MM-DD：${date}`);
  }
  if (!Array.isArray(events)) throw new TypeError('events 必须是数组');
  for (const [i, e] of events.entries()) {
    if (!isPlainObject(e)) throw new TypeError(`events[${i}] 必须是对象`);
    if (!nz(e.event_id)) throw new TypeError(`events[${i}].event_id 不能为空`);
  }

  const tpl = template === null ? fs.readFileSync(PROMPT_PATH, 'utf8') : String(template);
  const catalog = normalizeCatalog(existingCatalog);
  const types = catalog.types.length ? catalog.types : [...FALLBACK_TYPES];

  const prompt = renderTemplate(tpl, {
    DATE: date,
    EVENT_COUNT: events.length,
    EVENTS: renderEvents(events, { cap: eventCap }),
    CATALOG: renderCatalog(catalog),
    TYPES: types.join(' / '),
  });

  return {
    schema_version: SCHEMA_VERSION,
    date,
    prompt,
    meta: {
      date,
      eventCount: events.length,
      eventIds: events.map((e) => e.event_id),
      catalogCount: catalog.items.length,
      types,
      chars: prompt.length,
      approxTokens: estimateTokens(prompt),
    },
  };
}

// ---------------------------------------------------------------- 解析 + 硬校验

/** 去掉整块 markdown 围栏；围栏外还有别的字 → 原样返回（随后 JSON 解析会失败） */
export function stripFences(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.replace(/^\uFEFF/, '').trim();
  const block = /^```[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/
  const m = block.exec(s);
  return m ? m[1].trim() : s;
}

function normalizeAction(a) {
  return typeof a === 'string' ? a.trim() : a;
}

/**
 * 解析并校验模型输出。绝不抛异常，绝不修补。
 * @param {string} raw 模型原始输出
 * @param {object} ctx
 * @param {object[]} ctx.events 当天事件（evidence id 只能引这里面）
 * @param {object|object[]} [ctx.existingCatalog] 现有记忆目录（UPDATE/NO_CHANGE 的 target 只能引这里面）
 * @param {string[]} [ctx.types] 覆盖类型集合（默认取目录里的类型，再退到 FALLBACK_TYPES）
 * @param {string} [ctx.date] 期望日期
 * @returns {{ok:boolean, data:object|null, errors:{code:string,path:string,message:string}[], warnings:object[]}}
 */
export function parseDailyResult(raw, ctx = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, at, message) => errors.push({ code, path: at, message });
  const warn = (code, at, message) => warnings.push({ code, path: at, message });
  const done = () => ({ ok: errors.length === 0, data: errors.length ? null : data, errors, warnings });

  let data = null;
  const text = stripFences(raw);
  if (!text) { err('EMPTY_INPUT', '', '模型输出为空'); return done(); }

  try {
    data = JSON.parse(text);
  } catch (e) {
    err('INVALID_JSON', '', `JSON 解析失败：${e.message}`);
    return done();
  }
  if (!isPlainObject(data)) { err('BAD_ROOT', '', '顶层必须是对象'); data = null; return done(); }

  // ---- 顶层字段
  if (data.schema_version !== SCHEMA_VERSION) {
    err('BAD_SCHEMA_VERSION', 'schema_version', `必须是 ${SCHEMA_VERSION}，实际是 ${JSON.stringify(data.schema_version ?? null)}`);
  }
  const date = nz(data.date);
  if (!date || !DATE_RE.test(date)) err('BAD_DATE', 'date', `必须是 YYYY-MM-DD，实际是 ${JSON.stringify(data.date ?? null)}`);
  if (ctx.date && date && date !== ctx.date) err('DATE_MISMATCH', 'date', `输出日期 ${date} 与请求日期 ${ctx.date} 不一致`);

  if (!Array.isArray(data.actions)) {
    err('BAD_ACTIONS', 'actions', 'actions 必须是数组');
  } else if (data.actions.length === 0) {
    err('EMPTY_ACTIONS', 'actions', 'actions 不能为空；无事可记时输出一条 NO_CHANGE');
  }

  if (!isPlainObject(data.daily_summary)) {
    err('BAD_DAILY_SUMMARY', 'daily_summary', 'daily_summary 必须是对象');
  } else {
    for (const k of SUMMARY_KEYS) {
      if (!Array.isArray(data.daily_summary[k])) {
        err('BAD_DAILY_SUMMARY', `daily_summary.${k}`, `${k} 必须是数组`);
      } else if (data.daily_summary[k].some((v) => typeof v !== 'string')) {
        err('BAD_DAILY_SUMMARY', `daily_summary.${k}`, `${k} 里只允许字符串`);
      }
    }
  }

  if (!isPlainObject(data.statistics)) {
    err('BAD_STATISTICS', 'statistics', 'statistics 必须是对象');
  } else {
    for (const k of STAT_KEYS) {
      const v = data.statistics[k];
      if (!Number.isInteger(v) || v < 0) {
        err('BAD_STATISTICS', `statistics.${k}`, `${k} 必须是非负整数，实际是 ${JSON.stringify(v ?? null)}`);
      }
    }
  }

  // ---- 上下文（没有上下文就无法核对证据 / target，直接拒）
  const eventIds = new Set();
  if (!Array.isArray(ctx.events)) {
    err('MISSING_CONTEXT', '', '调用方必须传入 ctx.events，否则无法核对 evidence_event_ids');
  } else {
    for (const e of ctx.events) if (nz(e?.event_id)) eventIds.add(e.event_id);
  }

  const catalog = normalizeCatalog(ctx.existingCatalog);
  const catalogIds = new Set(catalog.items.map((i) => i.id));
  const catalogById = new Map(catalog.items.map((i) => [i.id, i]));
  const types = new Set((Array.isArray(ctx.types) && ctx.types.length ? ctx.types : (catalog.types.length ? catalog.types : FALLBACK_TYPES))
    .map((t) => String(t).trim()));

  const counts = { created: 0, updated: 0, no_change: 0, archive_candidates: 0, needs_review: 0 };

  if (Array.isArray(data.actions)) {
    data.actions.forEach((a, i) => {
      const at = `actions[${i}]`;
      if (!isPlainObject(a)) { err('BAD_ACTION_OBJECT', at, '每个 action 必须是对象'); return; }

      const action = normalizeAction(a.action);
      if (!ACTIONS.includes(action)) {
        err('BAD_ACTION_VALUE', `${at}.action`, `只能是 ${ACTIONS.join(' / ')}，实际是 ${JSON.stringify(a.action ?? null)}`);
        return; // 值都不对，后面的 target/memory 规则无从套用
      }
      if (action === 'NO_CHANGE') counts.no_change += 1;
      else if (action === 'CREATE') counts.created += 1;
      else if (action === 'UPDATE') counts.updated += 1;
      else if (action === 'ARCHIVE_CANDIDATE') counts.archive_candidates += 1;
      else if (action === 'NEEDS_REVIEW') counts.needs_review += 1;

      // reason：必须说清为什么
      if (!nz(a.reason)) err('EMPTY_REASON', `${at}.reason`, 'reason 不能为空');

      // target_id / expected_hash
      const target = nz(a.target_id);
      const expected = nz(a.expected_hash);

      if (action === 'CREATE') {
        if (target !== null) err('CREATE_HAS_TARGET', `${at}.target_id`, 'CREATE 的 target_id 必须是 null');
        if (expected !== null) err('CREATE_HAS_HASH', `${at}.expected_hash`, 'CREATE 的 expected_hash 必须是 null');
      }
      if (target !== null && !catalogIds.has(target)) {
        err('UNKNOWN_TARGET', `${at}.target_id`, `target_id ${target} 不在现有记忆库里`);
      }
      if (action === 'UPDATE') {
        if (target === null) err('UPDATE_NO_TARGET', `${at}.target_id`, 'UPDATE 必须带 target_id');
        if (target !== null && !catalogIds.has(target)) {
          err('UPDATE_UNKNOWN_TARGET', `${at}.target_id`, `UPDATE 的 target_id ${target} 不在现有记忆库里`);
        }
        if (expected === null) {
          err('UPDATE_NO_HASH', `${at}.expected_hash`, 'UPDATE 必须带 expected_hash（抄目录里的 hash 前缀）');
        }
      }
      if (action === 'ARCHIVE_CANDIDATE' && target === null) {
        err('ARCHIVE_NO_TARGET', `${at}.target_id`, 'ARCHIVE_CANDIDATE 必须指向一条已有记忆');
      }
      if (expected !== null) {
        if (!HEX_RE.test(expected) || expected.length < MIN_HASH_PREFIX) {
          err('BAD_HASH', `${at}.expected_hash`, `expected_hash 必须是 ≥${MIN_HASH_PREFIX} 位十六进制，实际是 ${JSON.stringify(a.expected_hash)}`);
        } else {
          const known = target ? catalogById.get(target)?.hash : null;
          if (known && !String(known).toLowerCase().startsWith(expected.toLowerCase())) {
            err('HASH_MISMATCH', `${at}.expected_hash`, `expected_hash 与 ${target} 当前内容的 hash 前缀不一致（条目可能已被改动）`);
          }
        }
      }

      // evidence
      const ev = a.evidence_event_ids;
      if (ev !== undefined && !Array.isArray(ev)) {
        err('BAD_EVIDENCE', `${at}.evidence_event_ids`, 'evidence_event_ids 必须是数组');
      } else if (Array.isArray(ev)) {
        ev.forEach((id, k) => {
          if (typeof id !== 'string' || !nz(id)) {
            err('BAD_EVIDENCE', `${at}.evidence_event_ids[${k}]`, '事件 id 必须是非空字符串');
          } else if (!eventIds.has(id)) {
            err('UNKNOWN_EVIDENCE', `${at}.evidence_event_ids[${k}]`, `事件 id ${id} 不在当天事件里（疑似编造）`);
          }
        });
        if ((action === 'CREATE' || action === 'UPDATE') && ev.length === 0) {
          err('NO_EVIDENCE', `${at}.evidence_event_ids`, `${action} 至少要引用一条真实事件`);
        }
      } else if (action === 'CREATE' || action === 'UPDATE') {
        err('NO_EVIDENCE', `${at}.evidence_event_ids`, `${action} 至少要引用一条真实事件`);
      }

      // memory 五字段
      const needsMemory = action === 'CREATE' || action === 'UPDATE';
      const mem = a.memory;
      if (needsMemory && !isPlainObject(mem)) {
        err('MISSING_MEMORY', `${at}.memory`, `${action} 必须带 memory 对象（恰好五个字段）`);
        return;
      }
      if (mem === undefined || mem === null) return;
      if (!isPlainObject(mem)) { err('BAD_MEMORY', `${at}.memory`, 'memory 必须是对象'); return; }
      validateMemory(mem, at, { types, err });
    });
  }

  // ---- 统计一致性只报警告（不因此拒收整份输出，数字由程序自己数）
  if (isPlainObject(data.statistics)) {
    for (const k of STAT_KEYS) {
      const declared = data.statistics[k];
      if (Number.isInteger(declared) && declared !== counts[k]) {
        warn('STATS_MISMATCH', `statistics.${k}`, `声明 ${declared}，实际 ${counts[k]}`);
      }
    }
  }

  return done();
}

/** 五字段硬校验：恰好五个、名字逐字、类型在集合内、正文非空且不超 2000 字符 */
function validateMemory(mem, at, { types, err }) {
  const keys = Object.keys(mem);
  const missing = MEMORY_FIELDS.filter((k) => !Object.prototype.hasOwnProperty.call(mem, k));
  const extra = keys.filter((k) => !MEMORY_FIELDS.includes(k));

  if (keys.length !== MEMORY_FIELDS.length) {
    err('MEMORY_FIELD_COUNT', `${at}.memory`, `memory 必须恰好 ${MEMORY_FIELDS.length} 个字段（${MEMORY_FIELDS.join(' / ')}），实际 ${keys.length} 个：${keys.join(' / ') || '无'}`);
  }
  if (missing.length) err('MEMORY_FIELD_MISSING', `${at}.memory`, `缺少字段：${missing.join(' / ')}`);
  if (extra.length) err('MEMORY_FIELD_EXTRA', `${at}.memory`, `多出字段：${extra.join(' / ')}`);

  for (const k of MEMORY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(mem, k)) continue;
    if (typeof mem[k] !== 'string') {
      err('MEMORY_FIELD_TYPE', `${at}.memory.${k}`, `${k} 必须是字符串，实际是 ${typeof mem[k]}`);
    }
  }

  const body = typeof mem['正文'] === 'string' ? mem['正文'] : '';
  if (!nz(body)) {
    err('EMPTY_BODY', `${at}.memory.正文`, '正文不能为空');
  } else if (charCount(body) > BODY_MAX_CHARS) {
    err('BODY_TOO_LONG', `${at}.memory.正文`, `正文 ${charCount(body)} 字符，超过上限 ${BODY_MAX_CHARS}`);
  }
  for (const k of ['标题', '来源', '为什么记']) {
    if (typeof mem[k] === 'string' && !nz(mem[k])) err('EMPTY_FIELD', `${at}.memory.${k}`, `${k} 不能为空`);
  }

  // 类型逐字比对，不 trim：多一个空格也算写错，交给上游重出，不在校验器里悄悄修
  const type = typeof mem['类型'] === 'string' ? mem['类型'] : null;
  if (type !== null && !types.has(type)) {
    err('BAD_TYPE', `${at}.memory.类型`, `类型 ${JSON.stringify(mem['类型'])} 不在现有集合 [${[...types].join(' / ')}] 里`);
  }
}
