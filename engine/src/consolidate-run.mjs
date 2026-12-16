// consolidate-run.mjs — 端到端每日提炼：事件 → 提示词 → 模型 → 校验 → 草稿
//
// 读：记忆库事件（复用 events.mjs 的游标，只读不推进）+ 现有记忆目录
// 写：只写 <root>/.drafts/<日期>-<时间戳>.json（引擎数据）
// 绝不写 entries/、index.md，也绝不推进游标。
//
// 用法：
//   node src/consolidate-run.mjs --date 2026-11-30
//   node src/consolidate-run.mjs --date 2026-11-30 --provider <provider> --model <model>
//   node src/consolidate-run.mjs --date 2026-11-30 --no-draft   # 一个字节都不写
//
// 退出码：0 = 草稿通过校验；2 = 模型输出没过校验（草稿仍落盘，供人工看）；1 = 运行错误。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCatalog, buildDailyPrompt, parseDailyResult, ACTIONS } from './consolidate.mjs';
import { scanSources, readCursor, extractEvents, DEFAULT_AGENT_DIR } from './events.mjs';
import { callModelDetailed, resolveModelConfig, CONFIG_HINT, BUILTIN_MODEL_CONFIG } from './llm.mjs';

export const DEFAULT_ROOT = process.env.MEMORY_ROOT?.trim() || path.join(os.homedir(), 'memory-data');
export const DRAFTS_DIR = '.drafts';
// 仅作内置兜底；真正用哪个模型由 resolveModelConfig() 决定（环境变量 > config.json > 这里）
export const DEFAULT_PROVIDER = BUILTIN_MODEL_CONFIG.provider;
export const DEFAULT_MODEL = BUILTIN_MODEL_CONFIG.model;

// 每类事件进提示词的内容上限（字符）。user 是唯一事实来源，给最多；
// assistant 只是背景；tool 只当证据，压到最短。
export const KIND_CAP = {
  session_meta: 200,
  user_message: 400,
  assistant_final: 150,
  tool_error: 150,
  tool_call: 120,
};
// 核心事件（不设总量上限，全留）：这些才是「用户说了什么」。
const CORE_KINDS = new Set(['session_meta', 'user_message', 'assistant_final']);
// 工具事件只按预算取最近的若干条，避免一天几千条 tool_call 把提示词撑爆。
export const DEFAULT_TOOL_BUDGET = 80;
// assistant 只是背景，给一个总量上限；超了从最旧的开始丢（当天的收尾比开头更常被追问）
export const DEFAULT_ASSISTANT_BUDGET = 20_000;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HERE = path.dirname(fileURLToPath(import.meta.url));

const nz = (v) => (v === undefined || v === null ? null : (String(v).trim() || null));
const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length <= n ? t : `${t.slice(0, n)}…`;
};

// ---------------------------------------------------------------- 事件（只读）

/**
 * 只读地取出某一天的事件。
 * 和 collect() 用同一套游标与 extractEvents，但**不调用 writeCursors**、不落事件文件。
 * 游标不存在 / 来源被截断时从 0 重扫（和 collect 的 RESCAN 判定同口径），仍然不写。
 */
export function loadDayEvents({ rootDir = DEFAULT_ROOT, date, sessionsDir, workersDir, agentDir = DEFAULT_AGENT_DIR } = {}) {
  if (!DATE_RE.test(String(date ?? ''))) throw new TypeError(`date 必须是 YYYY-MM-DD：${date}`);
  const cursor = readCursor({ rootDir });
  const sources = scanSources({
    sessionsDir: sessionsDir === undefined ? path.join(agentDir, 'sessions') : sessionsDir,
    workersDir: workersDir === undefined ? path.join(agentDir, 'sessions-workers') : workersDir,
  });
  const events = [];
  const perSource = [];
  let scannedFiles = 0;
  let lines = 0;
  const errors = [];

  for (const s of sources) {
    const prev = cursor.sources[s.rel] ?? null;
    let fromLine = prev ? prev.lastLine + 1 : 0;
    let rescan = false;
    if (prev) {
      const truncated = s.lines < (prev.lineCount ?? prev.lastLine + 1) || s.lines <= prev.lastLine;
      if (truncated) { rescan = true; fromLine = 0; }
    }
    let r;
    try {
      r = extractEvents({ file: s.file, fromLine, relFile: s.rel });
    } catch (err) {
      errors.push({ source: s.rel, code: err.code ?? 'ERR', message: err.message });
      continue;
    }
    scannedFiles += 1;
    lines += r.stats.lines;
    let hit = 0;
    for (const e of r.events) {
      if (String(e.ts ?? '').slice(0, 10) !== date) continue;
      events.push(e);
      hit += 1;
    }
    if (hit) perSource.push({ source: s.rel, fromLine, rescan, matched: hit, lines: r.stats.lines });
  }

  events.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')) || String(a.event_id).localeCompare(String(b.event_id)));
  return { events, sources: sources.length, scannedFiles, lines, perSource, errors, cursorUsed: Object.keys(cursor.sources).length, rescan: perSource.filter((p) => p.rescan).length };
}

/**
 * 挑进提示词的事件：
 *   · user_message / session_meta 全留（唯一事实来源，按 kindCap 截断正文）
 *   · assistant_final 受总量预算限制，超了从最旧的丢（背景信息，不是事实来源）
 *   · 工具事件只按条数预算取最近的若干条（只当证据）
 * @returns {{kept:object[], dropped:object, byKind:object, toolTotal:number, toolKept:number}}
 */
export function selectEvents(events, { toolBudget = DEFAULT_TOOL_BUDGET, assistantBudget = DEFAULT_ASSISTANT_BUDGET } = {}) {
  const byKind = {};
  const core = [];
  const assistants = [];
  const tools = [];
  for (const e of events) {
    const k = e.kind ?? '?';
    byKind[k] = (byKind[k] ?? 0) + 1;
    if (k === 'assistant_final') assistants.push(e);
    else if (CORE_KINDS.has(k)) core.push(e);
    else tools.push(e);
  }

  const dropped = {};
  const dropOne = (e) => { dropped[e.kind ?? '?'] = (dropped[e.kind ?? '?'] ?? 0) + 1; };

  // assistant：从新到旧累加，直到预算用完；剩下的（更旧的）丢弃
  const keptAssistants = [];
  let used = 0;
  for (let i = assistants.length - 1; i >= 0; i -= 1) {
    const len = Math.min(String(assistants[i].content ?? '').length, KIND_CAP.assistant_final);
    if (used + len > assistantBudget) { dropOne(assistants[i]); continue; }
    used += len;
    keptAssistants.push(assistants[i]);
  }

  const pickedTools = toolBudget > 0 ? tools.slice(-toolBudget) : [];
  for (const e of tools.slice(0, tools.length - pickedTools.length)) dropOne(e);

  const kept = [...core, ...keptAssistants, ...pickedTools]
    .sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')) || String(a.event_id).localeCompare(String(b.event_id)));
  return { kept, dropped, byKind, toolTotal: tools.length, toolKept: pickedTools.length, assistantTotal: assistants.length, assistantKept: keptAssistants.length };
}

/** 按 kind 预截断正文（提示词里再按 1200 上限兜底） */
export function clipForPrompt(events) {
  return events.map((e) => ({ ...e, content: clip(e.content, KIND_CAP[e.kind] ?? 1200) }));
}

// ---------------------------------------------------------------- 草稿

export function draftFileName(date, at = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `${date}-${stamp}.json`;
}

/** 一条 action 的人读摘要（一行） */
export function actionSummary(a, i) {
  const act = a?.action ?? '?';
  const mem = a?.memory ?? {};
  const title = nz(mem['标题']) ?? nz(a?.target_id) ?? '（无标题）';
  const type = nz(mem['类型']);
  const ev = Array.isArray(a?.evidence_event_ids) ? a.evidence_event_ids.length : 0;
  const target = nz(a?.target_id);
  const hash = nz(a?.expected_hash);
  const bits = [`#${i + 1}`, act];
  if (target) bits.push(`→ ${target}${hash ? ` @${String(hash).slice(0, 12)}` : ''}`);
  bits.push(type ? `${title}（${type}）` : title);
  if (ev) bits.push(`依据 ${ev} 条事件`);
  const reason = nz(a?.reason);
  if (reason) bits.push(clip(reason, 80));
  return bits.join(' · ');
}

/**
 * 生成草稿对象（不写盘）。
 */
export function buildDraft({ date, raw, validation, meta, provider, model, usage, finishReason, durationMs }) {
  const actions = Array.isArray(validation?.data?.actions)
    ? validation.data.actions.map((a, i) => ({
      index: i + 1,
      action: a.action,
      target_id: a.target_id ?? null,
      expected_hash: a.expected_hash ?? null,
      type: nz(a.memory?.['类型']),
      title: nz(a.memory?.['标题']),
      evidence_event_ids: a.evidence_event_ids ?? [],
      reason: a.reason ?? null,
      summary: actionSummary(a, i),
      memory: a.memory ?? null,
    }))
    : [];
  const counts = Object.fromEntries(ACTIONS.map((k) => [k, actions.filter((a) => a.action === k).length]));
  return {
    kind: 'daily-consolidation-draft',
    schema_version: 'daily-draft/1.0',
    created_at: new Date().toISOString(),
    date,
    engine: {
      provider, model,
      duration_ms: durationMs ?? null,
      usage: usage ?? null,
      finish_reason: finishReason ?? null,
      prompt_chars: meta?.chars ?? null,
      approx_tokens: meta?.approxTokens ?? null,
      event_total: meta?.eventTotal ?? null,
      event_used: meta?.eventUsed ?? null,
      dropped: meta?.dropped ?? {},
    },
    validation: {
      ok: validation?.ok === true,
      error_count: validation?.errors?.length ?? 0,
      errors: validation?.errors ?? [],
      warnings: validation?.warnings ?? [],
    },
    counts,
    actions,
    daily_summary: validation?.data?.daily_summary ?? null,
    statistics_declared: validation?.data?.statistics ?? null,
    raw,
  };
}

export function writeDraft(rootDir, draft, at = new Date()) {
  const dir = path.join(path.resolve(rootDir), DRAFTS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, draftFileName(draft.date, at));
  fs.writeFileSync(file, `${JSON.stringify(draft, null, 2)}\n`, 'utf8');
  return file;
}

// ---------------------------------------------------------------- 主流程

export async function runConsolidate({
  date,
  rootDir = DEFAULT_ROOT,
  provider = null,
  model = null,
  toolBudget = DEFAULT_TOOL_BUDGET,
  assistantBudget = DEFAULT_ASSISTANT_BUDGET,
  writeDraftFile = true,
  temperature = null,
  agentDir = DEFAULT_AGENT_DIR,
  log = console.log,
  configFile = undefined,
} = {}) {
  const cfg = resolveModelConfig(configFile ? { configFile } : {});
  for (const w of cfg.warnings) log(`配置警告     ${w}`);
  provider = provider ?? cfg.provider;
  model = model ?? cfg.model;
  temperature = temperature ?? cfg.temperature;
  if (!DATE_RE.test(String(date ?? ''))) throw new TypeError(`--date 必须是 YYYY-MM-DD：${date}`);
  const root = path.resolve(rootDir);

  const t0 = Date.now();
  const ev = loadDayEvents({ rootDir: root, date, agentDir });
  const picked = selectEvents(ev.events, { toolBudget, assistantBudget });

  const catalog = loadCatalog(root);
  const built = buildDailyPrompt({
    date,
    events: clipForPrompt(picked.kept),
    existingCatalog: catalog,
    eventCap: 1200,
  });
  const meta = {
    ...built.meta,
    eventTotal: ev.events.length,
    eventUsed: picked.kept.length,
    dropped: picked.dropped,
  };

  log(`模式         DRAFT-ONLY（不写记忆库；${writeDraftFile ? '草稿落 .drafts/' : '--no-draft，一个字节都不写'}）`);
  log(`根目录       ${root}`);
  log(`日期         ${date}`);
  log(`事件         ${ev.events.length} 条（kind ${JSON.stringify(picked.byKind)}）→ 入选 ${picked.kept.length} 条` +
    `（user+meta 全留；assistant ${picked.assistantKept}/${picked.assistantTotal} 受 ${assistantBudget} 字符预算；工具 ${picked.toolKept}/${picked.toolTotal}）`);
  if (Object.keys(picked.dropped).length) log(`舍弃         ${JSON.stringify(picked.dropped)}`);
  log(`目录         ${catalog.items.length} 条记忆，类型 ${catalog.types.join(' / ')}`);
  log(`提示词       ${built.prompt.length} 字符，约 ${built.meta.approxTokens} tokens`);
  log(`模型         ${provider}/${model}（来源 ${cfg.source}；换模型改 ${CONFIG_HINT}）`);

  const tCall = Date.now();
  const res = await callModelDetailed({
    provider,
    model,
    messages: [
      { role: 'system', content: '你是一个严格的长期记忆提炼器。只输出契约要求的纯 JSON，不加任何解释。' },
      { role: 'user', content: built.prompt },
    ],
    temperature,
    timeoutMs: cfg.timeoutMs,
  });
  const durationMs = Date.now() - tCall;
  log(`调用         完成，用时 ${(durationMs / 1000).toFixed(1)}s，finish_reason=${res.finish_reason ?? 'null'}` +
    `${res.usage ? `，usage=${JSON.stringify(res.usage)}` : ''}`);

  const validation = parseDailyResult(res.text, {
    events: picked.kept,
    existingCatalog: catalog,
    types: catalog.types,
    date,
  });

  const draft = buildDraft({
    date,
    raw: res.text,
    validation,
    meta,
    provider: res.provider,
    model: res.model,
    usage: res.usage,
    finishReason: res.finish_reason,
    durationMs,
  });

  let draftPath = null;
  if (writeDraftFile) {
    draftPath = writeDraft(root, draft);
    log(`草稿         ${draftPath}`);
  } else {
    log('草稿         （未写盘）');
  }

  log(`校验         ${validation.ok ? 'OK' : `拒收，${validation.errors.length} 处错误`}`);
  if (validation.warnings.length) log(`警告         ${validation.warnings.length} 条`);
  log(`动作         ${ACTIONS.filter((k) => draft.counts[k]).map((k) => `${k} ${draft.counts[k]}`).join(' / ') || '（无）'}`);
  if (draft.actions.length) {
    for (const a of draft.actions) log(`  ${a.summary}`);
  }
  if (!validation.ok) {
    for (const e of validation.errors.slice(0, 20)) log(`  ! ${e.code} @${e.path || '-'} ${e.message}`);
  }
  log(`总耗时       ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  return { ok: validation.ok, draft, draftPath, validation, meta: built.meta, durationMs, events: ev };
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const o = { writeDraftFile: true, toolBudget: DEFAULT_TOOL_BUDGET };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--date') o.date = argv[++i];
    else if (a.startsWith('--date=')) o.date = a.slice(7);
    else if (a === '--root') o.rootDir = argv[++i];
    else if (a.startsWith('--root=')) o.rootDir = a.slice(7);
    else if (a === '--provider') o.provider = argv[++i];
    else if (a === '--model') o.model = argv[++i];
    else if (a === '--tool-budget') o.toolBudget = Number(argv[++i]);
    else if (a === '--assistant-budget') o.assistantBudget = Number(argv[++i]);
    else if (a === '--temperature') o.temperature = Number(argv[++i]);
    else if (a === '--no-draft' || a === '--dry-run') o.writeDraftFile = false;
    else if (a === '--write-draft') o.writeDraftFile = true;
    else if (a === '--help' || a === '-h') o.help = true;
  }
  return o;
}

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (a.help) {
    console.log('用法：node src/consolidate-run.mjs --date YYYY-MM-DD [--root DIR] [--provider P] [--model M] [--tool-budget N] [--assistant-budget N] [--no-draft]');
    return 0;
  }
  const today = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const date = a.date ?? `${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}`;
  try {
    const r = await runConsolidate(a);
    return r.ok ? 0 : 2;
  } catch (err) {
    console.error(`提炼失败：${err.code ? `[${err.code}] ` : ''}${err.message}`);
    if (process.env.MEMORY_ENGINE_DEBUG) console.error(err);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; });
}
