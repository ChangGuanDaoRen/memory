// turn-run.mjs — 单轮提炼：一轮对话 → 提示词 → 模型 → 校验 → 草稿
//
// 读：<root>/index.md 的**最后 40 行**（只给 id | 一句话 | 类型，不给 hash）
// 写：只追加 <rootDir>/.drafts/turns-<YYYY-MM-DD>.jsonl
// 绝不写 entries/、index.md。本模块只产草稿。
//
// 成本纪律：prompt 硬预算 1500 token 级别，目录一句话截到 ONELINE_CLIP 字。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { callModelDetailed, resolveModelConfig, BUILTIN_MODEL_CONFIG } from './llm.mjs';

export const PROMPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'prompts', 'turn_consolidation.md');
export const SCHEMA_VERSION = 'turn-memory/1.0';
export const ACTIONS = ['CREATE', 'UPDATE', 'NO_CHANGE'];
export const MEMORY_FIELDS = ['标题', '正文', '类型', '来源', '为什么记'];
export const TYPES = ['事实', '偏好', '决策', '禁止'];
export const DRAFTS_DIR = '.drafts';
export const CATALOG_LIMIT = 40;
export const ONELINE_CLIP = 16;
export const BODY_MAX_CHARS = 500;
export const MAX_PROMPT_TOKENS = 1500;
export const TURN_CLIP = 600;          // 单条消息进提示词的字符上限
const TURN_CLIP_STEPS = [TURN_CLIP, 300, 150];
const CLIP_STEPS = [16, 12, 8];
const ROW_FLOOR = 8;                   // 目录再挤也至少留 8 条（检测重复/矛盾的最小上下文）
// 仅作内置兜底；真正用哪个模型由 resolveModelConfig() 决定（环境变量 > config.json > 这里）
export const DEFAULT_PROVIDER = BUILTIN_MODEL_CONFIG.provider;
export const DEFAULT_MODEL = BUILTIN_MODEL_CONFIG.model;

const HEX_RE = /^[0-9a-f]+$/i;
const MIN_HASH_PREFIX = 8;

const nz = (v) => (v === undefined || v === null ? null : (String(v).trim() || null));
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (s) => createHash('sha256').update(String(s ?? ''), 'utf8').digest('hex');

/** 保守 token 估算（与 consolidate.mjs / context.mjs 同口径），仅在模型不回 usage 时兜底 */
export function estimateTokens(text) {
  const s = typeof text === 'string' ? text : '';
  if (!s) return 0;
  const cjk = (s.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  return Math.ceil((cjk + (s.length - cjk) / 4) * 1.1);
}

// ---------------------------------------------------------------- 目录（只读，末 40 行）

/**
 * 读 index.md，取最后 limit 条可解析条目。
 * 行格式：`- 日期 id | 一句话 | 类型 | 为什么记`
 * @returns {{id:string, oneLine:string, type:string, hash:string}[]}
 */
export function readCatalogTail(rootDir, { limit = CATALOG_LIMIT, clip = ONELINE_CLIP } = {}) {
  const file = path.join(path.resolve(rootDir), 'index.md');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^-\s+(.*)$/.exec(line);
    if (!m) continue;
    const parts = m[1].split(' | ');
    const head = (parts[0] ?? '').trim();
    const id = head.split(/\s+/).pop() ?? '';
    if (!id) continue;
    rows.push({
      id,
      oneLine: (parts[1] ?? '').trim().slice(0, clip),
      type: (parts[2] ?? '').trim(),
      hash: sha256(line.trim()),
    });
  }
  return limit > 0 ? rows.slice(-limit) : rows;
}

export function renderCatalogTail(rows, clip = ONELINE_CLIP) {
  if (!Array.isArray(rows) || rows.length === 0) return '（记忆库为空）';
  return rows.map((r) => `- ${r.id} | ${String(r.oneLine ?? '').slice(0, clip)} | ${r.type}`).join('\n');
}

// ---------------------------------------------------------------- 提示词

export function renderTurn(messages, { clip = TURN_CLIP } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const kept = list
    .filter((m) => isObj(m) && typeof m.text === 'string' && m.text.trim() !== '')
    .map((m) => {
      const who = nz(m.role) === 'assistant' ? 'AI' : '用户';
      const t = String(m.text).trim();
      return `${who}：${t.length <= clip ? t : `${t.slice(0, clip)}…`}`;
    });
  return kept.length ? kept.join('\n\n') : '（空）';
}

/**
 * 组装单轮提炼提示词，并硬压 MAX_PROMPT_TOKENS 预算。
 * 放宽顺序：目录条数 → 一句话截断 → 对话截断（先保对话完整，目录可缩）。
 * @returns {{prompt:string, approxTokens:number, catalogUsed:number, clip:number, turnClip:number}}
 */
export function buildTurnPrompt({ date, catalog, messages, template = null, maxTokens = MAX_PROMPT_TOKENS } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? ''))) throw new TypeError(`date 必须是 YYYY-MM-DD：${date}`);
  const tpl = template === null ? fs.readFileSync(PROMPT_PATH, 'utf8') : String(template);
  const rows = Array.isArray(catalog) ? catalog : [];

  const render = (rs, clip, turnClip) => tpl
    .split('{{DATE}}').join(date)
    .split('{{CATALOG}}').join(renderCatalogTail(rs, clip))
    .split('{{TURN}}').join(renderTurn(messages, { clip: turnClip }));

  const counts = [];
  const orig = Math.max(rows.length, 1);
  for (let n = orig; n >= 1; n = Math.max(1, n === orig ? Math.floor(n * 0.8) : Math.floor(n * 0.8))) {
    counts.push(n);
    if (n <= ROW_FLOOR) break;
  }
  if (!counts.includes(ROW_FLOOR) && orig > ROW_FLOOR) counts.push(ROW_FLOOR);
  if (!counts.includes(1)) counts.push(1);

  let fallback = null;
  for (const n of counts) {
    const rs = rows.slice(-n);
    for (const clip of CLIP_STEPS) {
      for (const turnClip of TURN_CLIP_STEPS) {
        const prompt = render(rs, clip, turnClip);
        const approxTokens = estimateTokens(prompt);
        const meta = { prompt, approxTokens, catalogUsed: rs.length, clip, turnClip };
        if (approxTokens <= maxTokens) return meta;
        if (!fallback || approxTokens < fallback.approxTokens) fallback = meta;
      }
    }
  }
  return fallback;
}

// ---------------------------------------------------------------- 解析 + 校验

export function stripFences(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.replace(/^\uFEFF/, '').trim();
  const m = /^```[ \t]*(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/.exec(s);
  return m ? m[1].trim() : s;
}

/**
 * 解析并校验。绝不抛异常，绝不修补。
 * @returns {{ok:boolean, data:object|null, errors:{code:string,path:string,message:string}[], warnings:object[]}}
 */
export function parseTurnResult(raw, { catalog = [], date = null } = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, at, message) => errors.push({ code, path: at, message });
  const warn = (code, at, message) => warnings.push({ code, path: at, message });
  const done = (data) => ({ ok: errors.length === 0, data: errors.length ? null : data, errors, warnings });

  const text = stripFences(raw);
  if (!text) { err('EMPTY_INPUT', '', '模型输出为空'); return done(null); }

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    err('INVALID_JSON', '', `JSON 解析失败：${e.message}`);
    return done(null);
  }
  if (!isObj(data)) { err('BAD_ROOT', '', '顶层必须是对象'); return done(null); }

  if (data.schema_version !== SCHEMA_VERSION) {
    err('BAD_SCHEMA_VERSION', 'schema_version', `必须是 ${SCHEMA_VERSION}，实际是 ${JSON.stringify(data.schema_version ?? null)}`);
  }
  if (!Array.isArray(data.actions)) {
    err('BAD_ACTIONS', 'actions', 'actions 必须是数组');
    return done(data);
  }

  const byId = new Map((Array.isArray(catalog) ? catalog : []).map((r) => [r.id, r]));

  data.actions.forEach((a, i) => {
    const at = `actions[${i}]`;
    if (!isObj(a)) { err('BAD_ACTION_OBJECT', at, '每个 action 必须是对象'); return; }
    const action = nz(a.action);
    if (!ACTIONS.includes(action)) {
      err('BAD_ACTION_VALUE', `${at}.action`, `只能是 ${ACTIONS.join(' / ')}，实际是 ${JSON.stringify(a.action ?? null)}`);
      return;
    }
    const target = nz(a.target_id);

    if (typeof a.confidence !== 'number' || Number.isNaN(a.confidence) || a.confidence < 0 || a.confidence > 1) {
      err('BAD_CONFIDENCE', `${at}.confidence`, `confidence 必须是 0~1 的数字，实际是 ${JSON.stringify(a.confidence ?? null)}`);
    }
    if (action === 'CREATE' && target !== null) {
      err('CREATE_HAS_TARGET', `${at}.target_id`, 'CREATE 的 target_id 必须是 null');
    }
    if (action === 'UPDATE') {
      if (target === null) err('UPDATE_NO_TARGET', `${at}.target_id`, 'UPDATE 必须带 target_id');
      else if (byId.size && !byId.has(target)) err('UPDATE_UNKNOWN_TARGET', `${at}.target_id`, `target_id ${target} 不在目录里`);
    }
    if (target !== null) {
      const expected = nz(a.expected_hash);
      if (action === 'UPDATE' && byId.size) {
        if (expected === null) {
          // 目录不给 hash，模型多半不填：由引擎补算，不视为失败
          const known = byId.get(target)?.hash ?? null;
          if (known) { a.expected_hash = known.slice(0, 12); warn('HASH_FILLED', `${at}.expected_hash`, 'expected_hash 缺省，已按目录当前行补算'); }
        } else if (!HEX_RE.test(expected) || expected.length < MIN_HASH_PREFIX) {
          err('BAD_HASH', `${at}.expected_hash`, `expected_hash 必须是 ≥${MIN_HASH_PREFIX} 位十六进制`);
        } else {
          const known = byId.get(target)?.hash ?? null;
          if (known && !known.toLowerCase().startsWith(expected.toLowerCase())) {
            err('HASH_MISMATCH', `${at}.expected_hash`, `expected_hash 与 ${target} 当前内容不一致`);
          }
        }
      }
    }
    if (!nz(a.reason)) err('EMPTY_REASON', `${at}.reason`, 'reason 不能为空');

    if (action === 'NO_CHANGE') return;
    const mem = a.memory;
    if (!isObj(mem)) { err('MISSING_MEMORY', `${at}.memory`, `${action} 必须带 memory 对象`); return; }
    const keys = Object.keys(mem);
    const missing = MEMORY_FIELDS.filter((k) => !keys.includes(k));
    const extra = keys.filter((k) => !MEMORY_FIELDS.includes(k));
    if (keys.length !== MEMORY_FIELDS.length) {
      err('MEMORY_FIELD_COUNT', `${at}.memory`, `memory 必须恰好 ${MEMORY_FIELDS.length} 个字段，实际 ${keys.length} 个：${keys.join(' / ') || '无'}`);
    }
    if (missing.length) err('MEMORY_FIELD_MISSING', `${at}.memory`, `缺少字段：${missing.join(' / ')}`);
    if (extra.length) err('MEMORY_FIELD_EXTRA', `${at}.memory`, `多出字段：${extra.join(' / ')}`);
    for (const k of ['标题', '正文', '来源', '为什么记']) {
      if (mem[k] !== undefined && typeof mem[k] !== 'string') err('MEMORY_FIELD_TYPE', `${at}.memory.${k}`, `${k} 必须是字符串`);
    }
    if (typeof mem['正文'] === 'string' && mem['正文'].trim() === '') err('EMPTY_BODY', `${at}.memory.正文`, '正文不能为空');
    if (typeof mem['正文'] === 'string' && mem['正文'].length > BODY_MAX_CHARS) {
      err('BODY_TOO_LONG', `${at}.memory.正文`, `正文 ${mem['正文'].length} 字，超过 ${BODY_MAX_CHARS}`);
    }
    if (typeof mem['类型'] === 'string' && !TYPES.includes(mem['类型'].trim())) {
      err('BAD_TYPE', `${at}.memory.类型`, `类型只能是 ${TYPES.join(' / ')}，实际是 ${JSON.stringify(mem['类型'])}`);
    }
  });

  if (date && data.date !== undefined && data.date !== date) {
    warn('DATE_MISMATCH', 'date', `输出日期 ${JSON.stringify(data.date)} 与请求日期 ${date} 不一致`);
  }

  return done(data);
}

// ---------------------------------------------------------------- 草稿

export function draftFile(rootDir, date, at = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}`;
  return path.join(path.resolve(rootDir), DRAFTS_DIR, `turns-${stamp}.jsonl`);
}

function appendDraft(rootDir, date, rows) {
  const file = draftFile(rootDir, date);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
  return file;
}

// ---------------------------------------------------------------- 主流程

/**
 * 跑一次单轮提炼。只写草稿，绝不碰 entries/。
 * @returns {Promise<{ok:boolean, actions:object[], draftPath:string|null, usage:object, durationMs:number, skipped:string|null, errors:object[]}>}
 */
export async function runTurnConsolidate({
  rootDir,
  messages,
  catalogLimit = CATALOG_LIMIT,
  date = new Date().toISOString().slice(0, 10),
  provider = null,
  model = null,
  temperature = null,
  callModel = callModelDetailed,
  template = null,
  writeDraftFile = true,
  configFile = undefined,
} = {}) {
  if (!rootDir) throw new TypeError('rootDir 必填');
  const cfg = resolveModelConfig(configFile ? { configFile } : {});
  for (const w of cfg.warnings) console.warn(`[turn-run] ${w}`);
  provider = provider ?? cfg.provider;
  model = model ?? cfg.model;
  temperature = temperature ?? cfg.temperature;
  const t0 = Date.now();
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const result = { ok: false, actions: [], draftPath: null, usage, durationMs: 0, skipped: null, errors: [] };

  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => isObj(m) && typeof m.text === 'string' && m.text.trim() !== '');
  if (list.length === 0) {
    result.skipped = 'empty-messages';
    result.ok = true;
    result.durationMs = Date.now() - t0;
    return result;
  }

  const catalog = readCatalogTail(rootDir, { limit: catalogLimit });
  const built = buildTurnPrompt({ date, catalog, messages: list, template });
  const { prompt, approxTokens } = built;
  usage.prompt_tokens = approxTokens;

  let raw = '';
  let reported = null;
  try {
    const resp = await callModel({
      provider, model, messages: [{ role: 'user', content: prompt }], temperature, timeoutMs: cfg.timeoutMs,
    });
    raw = typeof resp === 'string' ? resp : String(resp?.text ?? '');
    reported = (typeof resp === 'object' && resp && isObj(resp.usage)) ? resp.usage : null;
    if (reported) {
      if (Number.isFinite(reported.prompt_tokens)) usage.prompt_tokens = reported.prompt_tokens;
      if (Number.isFinite(reported.completion_tokens)) usage.completion_tokens = reported.completion_tokens;
    }
  } catch (err) {
    result.skipped = 'llm-error';
    result.errors.push({ code: err.code ?? 'LLM_ERROR', path: '', message: err.message });
    result.durationMs = Date.now() - t0;
    if (writeDraftFile) {
      result.draftPath = appendDraft(rootDir, date, [{
        ts: new Date().toISOString(), ok: false, date, error: err.message, raw, prompt_tokens: usage.prompt_tokens,
      }]);
    }
    return result;
  }

  if (!Number.isFinite(usage.completion_tokens) || usage.completion_tokens === 0) {
    usage.completion_tokens = estimateTokens(raw);
  }
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  usage.prompt_tokens_est = approxTokens;

  const validation = parseTurnResult(raw, { catalog, date });
  result.ok = validation.ok;
  result.errors = validation.errors;
  result.actions = validation.ok ? (validation.data.actions ?? []) : [];
  result.durationMs = Date.now() - t0;

  if (writeDraftFile) {
    const base = {
      ts: new Date().toISOString(),
      date,
      ok: validation.ok,
      duration_ms: result.durationMs,
      usage,
      catalog_lines: built.catalogUsed,
      catalog_limit: catalog.length,
      catalog_clip: built.clip,
      turn_clip: built.turnClip,
      validation: { ok: validation.ok, errors: validation.errors, warnings: validation.warnings },
      raw,
    };
    const rows = validation.ok && result.actions.length > 0
      ? result.actions.map((a, i) => ({ ...base, index: i + 1, action: a }))
      : [{ ...base, index: 0, action: null }];
    result.draftPath = appendDraft(rootDir, date, rows);
  }

  return result;
}

export default runTurnConsolidate;
