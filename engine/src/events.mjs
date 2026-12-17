// 事件采集：把 pi 的 JSONL 会话文件抽成「互动事件」，带引用游标。
// 零依赖。所有写入都走 writer 的原子写 / WAL。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFile, hashOfFile, sha256, writeJsonAtomic, appendJsonl, ENGINE_DIR } from './writer.mjs';
import { redactText, redactStructured, normalizePolicy, envPolicyFromEnv, LEGACY_EXTRACT_POLICY } from './events/redactor.mjs';
import { normalizeEvent, filterEventByPolicy } from './events/normalizer.mjs';

export const DEFAULT_AGENT_DIR = process.env.MEMORY_AGENT_DIR?.trim() || path.join(os.homedir(), '.pi', 'agent');
export const EVENTS_SUBDIR = 'events/interactions';
export const CURSOR_FILE = `${ENGINE_DIR}/cursors.json`;
export const EVENT_LOG = `${ENGINE_DIR}/log/events.jsonl`;

const EXCERPT = 400;        // 工具结果摘录长度
const ARGS_CAP = 1200;      // 工具参数摘要上限
const CONTENT_CAP = 20000;  // 单条事件正文上限

// ---------------------------------------------------------------- 小工具

const shortHash = (s) => sha256(String(s)).slice(0, 10);
const iso = (s) => (typeof s === 'string' && s ? s : null);
const cut = (s, n) => {
  const t = String(s ?? '');
  return t.length <= n ? t : `${t.slice(0, n)}…[截断 ${t.length - n} 字]`;
};

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function walkJsonl(dir, out = []) {
  if (!dir) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, out);
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- 来源

/**
 * 列出可采来源。目录不存在不报错（本机可能只有其中一个）。
 * rel 以 sessionsDir / workersDir 的共同父目录为基准，形如
 *   sessions/--C--brain-core--/2026-...jsonl
 *   sessions-workers/20261129-a1-0786f4.jsonl
 */
export function scanSources({ sessionsDir, workersDir } = {}) {
  const base = commonBase(sessionsDir, workersDir);
  const out = [];
  const push = (file, kind) => {
    const st = fs.statSync(file);
    const raw = fs.readFileSync(file);
    const nl = countLines(raw);
    out.push({
      file,
      rel: path.relative(base, file).split(path.sep).join('/'),
      kind,
      bytes: st.size,
      mtime: new Date(st.mtimeMs).toISOString(),
      lines: nl.total,
      complete: nl.complete, // 末行是否有换行（写入中途 → false）
    });
  };
  for (const f of walkJsonl(sessionsDir).sort()) push(f, 'session');
  for (const f of walkJsonl(workersDir).sort()) push(f, 'worker');
  return out;
}

function commonBase(a, b) {
  let p = path.resolve(a ?? b ?? '.');
  let q = path.resolve(b ?? a ?? '.');
  while (p !== q && !q.startsWith(p + path.sep)) {
    const up = path.dirname(p);
    if (up === p) break;
    p = up;
  }
  return p;
}

/** 数行：total = 物理行数（不含末尾空行），complete = 是否以换行结尾 */
export function countLines(buf) {
  const s = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  if (s === '') return { total: 0, complete: true };
  const parts = s.split('\n');
  const complete = parts[parts.length - 1] === '';
  if (complete) parts.pop();
  return { total: parts.length, complete };
}

// ---------------------------------------------------------------- 提取

/**
 * 从 fromLine（0-based，含）开始提取事件。
 * @returns {{events: object[], nextLine: number, nextSha256: string|null,
 *            rescan: boolean, stats: object}}
 *   nextLine 是「可以安全认为已处理完」的最后一行下标；-1 表示一行都没处理。
 *   有工具调用还没看到结果时，游标会停在那个调用之前，下次重扫（event_id 保证幂等）。
 */
export function extractEvents({ file, fromLine = 0, relFile = null, now = Date.now(), staleMs = 10 * 60_000, policy = LEGACY_EXTRACT_POLICY } = {}) {
  const rel = relFile ?? file;
  const buf = fs.readFileSync(file, 'utf8');
  const rawParts = buf.split('\n');
  const complete = rawParts[rawParts.length - 1] === '';
  if (complete) rawParts.pop();
  const total = rawParts.length;

  const stats = {
    lines: total,
    scanned: 0,
    parsed: 0,
    parseFail: 0,
    partialTail: false,
    emitted: {},
    skipped: {},
  };
  const skip = (why) => { stats.skipped[why] = (stats.skipped[why] || 0) + 1; };

  const start = Math.max(0, fromLine | 0);
  if (start >= total) {
    // 没有新行：游标不变，行哈希必须沿用最后一行的（不能写成 null，否则下次判不出「文件被替换」）
    const last = Math.min(start, total) - 1;
    return {
      events: [],
      nextLine: last,
      nextSha256: last >= 0 && rawParts[last] !== undefined ? sha256(rawParts[last]) : null,
      rescan: false,
      stats,
    };
  }

  const events = [];
  let fileSessionId = null; // 来自第 0 行 type=session，整份文件的 message 都用它
  const shaMemo = new Map();
  const lineSha = (line) => {
    let h = shaMemo.get(line);
    if (!h) { h = sha256(rawParts[line]); shaMemo.set(line, h); }
    return h;
  };
  const calls = new Map();   // toolCallId -> 未决事件草稿（等结果）
  const orphanResults = new Set();
  let lastAssistantLine = -1;

  const srcOf = (line) => ({ file: rel, line, line_sha256: lineSha(line) });
  // event_id 里带行哈希前 6 位：同一行同内容 → 同 id（幂等），文件被替换导致「同号不同内容」→ 新 id（不丢事件）
  const evtId = (line, suffix = '') => `evt_${shortHash(rel)}_${line}${suffix}_${lineSha(line).slice(0, 6)}`;

  for (let i = start; i < total; i += 1) {
    const raw = rawParts[i];
    if (!raw.trim()) continue;
    stats.scanned += 1;
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      // 末行且文件未以换行结尾 → 大概率是写入中途的半行：停在它之前，下次再来
      const isTail = i === total - 1 && !complete;
      if (isTail) { stats.partialTail = true; break; }
      stats.parseFail += 1;
      skip('parse_fail_line');
      continue;
    }
    stats.parsed += 1;

    if (j.type === 'session') {
      if (fileSessionId === null) fileSessionId = j.id ?? null;
      // 会话元信息只认第一行，且只发一次
      if (i === 0) {
        events.push({
          event_id: evtId(0),
          ts: iso(j.timestamp),
          source: srcOf(0),
          session_id: j.id ?? null,
          kind: 'session_meta',
          role: 'system',
          content: `会话开始 cwd=${j.cwd ?? '?'}`,
          meta: { cwd: j.cwd ?? null, version: j.version ?? null, parent_session: j.parentSession ?? null },
        });
      } else skip('session_line_not_first');
      continue;
    }

    if (j.type !== 'message' || !j.message) {
      // model_change / thinking_level_change / compaction / context_edit / custom* 一律跳过
      skip(`type:${j.type}`);
      continue;
    }

    const m = j.message;
    const sid = sessionIdOf(file, j, rel, fileSessionId);

    if (m.role === 'user') {
      const { text, images } = blocksInfo(m.content);
      if (!text && !images) { skip('user_empty'); continue; }
      const rawContent = cut(text || `[图片 ${images} 张]`, CONTENT_CAP);
      const redactedUser = redactText(rawContent, policy.extraSecrets ?? []);
      events.push({
        event_id: evtId(i),
        ts: iso(j.timestamp ?? m.timestamp),
        source: srcOf(i),
        session_id: sid,
        kind: 'user_message',
        role: 'user',
        content: redactedUser.value,
        meta: { images, blocks: blockTypes(m.content), ...(redactedUser.changed ? { redacted: true } : {}) },
      });
      continue;
    }

    if (m.role === 'assistant') {
      lastAssistantLine = i;
      // 只有「最终回复」才算：stopReason=stop 且有正文。
      // toolUse = 中间态（带工具调用），thinking 块永远不进正文。
      if (m.stopReason !== 'stop') { skip(`assistant_${m.stopReason ?? 'unknown'}`); }
      const { text } = blocksInfo(m.content);
      const toolBlocks = (Array.isArray(m.content) ? m.content : []).filter((b) => b && b.type === 'toolCall');
      for (let k = 0; k < toolBlocks.length; k += 1) {
        const b = toolBlocks[k];
        const args = b.arguments ?? {};
        const argsRedacted = redactStructured(args, policy.extraSecrets ?? []);
        calls.set(b.id, {
          line: i,
          blockIndex: k,
          name: b.name ?? null,
          ts: iso(j.timestamp),
          sessionId: sid,
          argsText: cut(safeJson(argsRedacted.value), ARGS_CAP),
          redactionFields: argsRedacted.changedFields,
          argsError: b.argumentsError ?? null,
          src: srcOf(i),
          eventId: toolBlocks.length > 1 ? evtId(i, `_c${k}`) : evtId(i),
        });
      }
      if (m.stopReason === 'stop') {
        if (!text) { skip('assistant_no_text'); continue; }
        const redactedAssistant = redactText(cut(text, CONTENT_CAP), policy.extraSecrets ?? []);
        events.push({
          event_id: evtId(i),
          ts: iso(j.timestamp),
          source: srcOf(i),
          session_id: sid,
          kind: 'assistant_final',
          role: 'assistant',
          content: redactedAssistant.value,
          meta: {
            model: m.model ?? null,
            provider: m.provider ?? null,
            thinking_blocks: (Array.isArray(m.content) ? m.content : []).filter((b) => b && b.type === 'thinking').length,
            duration_ms: m.durationMs ?? null,
            stop_reason: m.stopReason,
            ...(redactedAssistant.changed ? { redacted: true } : {}),
          },
        });
      }
      continue;
    }

    if (m.role === 'toolResult') {
      const draft = m.toolCallId ? calls.get(m.toolCallId) : null;
      if (!draft) { orphanResults.add(m.toolCallId ?? '?'); skip('tool_result_without_call'); continue; }
      calls.delete(m.toolCallId);
      const textRaw = blocksInfo(m.content).text;
      const textRedacted = redactText(textRaw, policy.extraSecrets ?? []);
      const isError = m.isError === true;
      events.push({
        event_id: draft.eventId,
        ts: draft.ts,
        source: draft.src, // 引用指向「调用点」那一行；结果行在 meta 里
        session_id: draft.sessionId,
        kind: isError ? 'tool_error' : 'tool_call',
        role: 'tool',
        content: cut(`${draft.name ?? 'tool'}: ${draft.argsText}`, CONTENT_CAP),
        meta: {
          tool: draft.name,
          tool_call_id: m.toolCallId,
          is_error: isError,
          duration_ms: m.durationMs ?? null,
          result_line: i,
          result_sha256: sha256(rawParts[i]),
          result_bytes: Buffer.byteLength(textRaw ?? '', 'utf8'),
          result_excerpt: cut(textRedacted.value, EXCERPT),
          args_error: draft.argsError,
          nothing_to_report: textRaw ? undefined : true,
          ...((textRedacted.changed || (draft.redactionFields?.length ?? 0) > 0) ? { redacted: true } : {}),
        },
      });
      continue;
    }

    skip(`role:${m.role}`);
  }

  // 未决工具调用的收尾：
  //  pi 的写入顺序是 assistant(toolCall…) → toolResult… → 下一条 assistant，
  //  所以「后面又出现了 assistant」⇒ 这条调用的结果永远不会来了（中止/崩溃），
  //  按规则「只采有结果的调用」丢弃，但游标必须能越过它，否则永久卡死。
  //  文件末尾 + 文件已静默（mtime 早于 staleMs）同理；文件还热就保留为未决，游标停在它之前。
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
  const settled = now - mtimeMs > staleMs;
  for (const [id, c] of [...calls.entries()]) {
    if (lastAssistantLine > c.line) {
      calls.delete(id);
      skip('tool_call_without_result');
    } else if (settled) {
      calls.delete(id);
      skip('tool_call_unanswered_settled');
    }
  }

  // 还没拿到结果的工具调用：游标停在最早的那个调用之前
  let safeLine = total - 1;
  for (const c of calls.values()) safeLine = Math.min(safeLine, c.line - 1);
  if (stats.partialTail) safeLine = Math.min(safeLine, total - 2);

  const normalizedPolicy = normalizePolicy(policy);
  const filtered = [];
  for (const rawEvent of events) {
    const filteredEvent = filterEventByPolicy(rawEvent, normalizedPolicy);
    if (!filteredEvent) {
      const why = rawEvent.kind?.startsWith('tool_') ? `tool_excluded:${rawEvent.meta?.tool ?? '?'}` : 'policy_excluded';
      skip(why);
      continue;
    }
    filtered.push(normalizeEvent(filteredEvent, { adapter: 'pi', agentId: 'pi', policy: normalizedPolicy }));
  }
  const kept = filtered.filter((e) => e.source.line <= safeLine).sort((a, b) => a.source.line - b.source.line);
  for (const e of kept) stats.emitted[e.kind] = (stats.emitted[e.kind] || 0) + 1;
  const deferred = filtered.length - kept.length;
  if (deferred) stats.skipped.deferred_until_result = deferred;
  stats.pendingToolCalls = calls.size;
  if (orphanResults.size) stats.skipped.orphan_tool_results = orphanResults.size;

  return {
    events: kept,
    nextLine: Math.min(safeLine, total - 1),
    nextSha256: safeLine >= 0 && rawParts[safeLine] !== undefined ? sha256(rawParts[safeLine]) : null,
    rescan: false,
    stats,
  };
}

function sessionIdOf(file, j, rel, fileSessionId) {
  if (j.sessionId) return j.sessionId;
  if (fileSessionId) return fileSessionId;
  // 文件名形如 2026-11-27T05-29-10-453Z_01a21b7a-....jsonl 或 20261129-a1-0786f4.jsonl
  const base = path.basename(file, '.jsonl');
  const m = base.match(/_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return m ? m[1] : `file:${shortHash(rel)}`;
}

function blocksInfo(content) {
  if (typeof content === 'string') return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: '', images: 0 };
  const texts = [];
  let images = 0;
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    else if (b.type === 'image') images += 1;
    // thinking / toolCall / 任何增量块：不进正文
  }
  return { text: texts.join('\n').trim(), images };
}

function blockTypes(content) {
  if (!Array.isArray(content)) return typeof content;
  return content.map((b) => (b && b.type) ?? '?').join('+');
}

function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

// ---------------------------------------------------------------- 游标

export function cursorPath(rootDir) {
  return path.join(path.resolve(rootDir), CURSOR_FILE);
}

export function readCursor({ rootDir } = {}) {
  const p = cursorPath(rootDir);
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { version: j.version ?? 1, sources: j.sources ?? {} };
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, sources: {} };
    throw err;
  }
}

/** 写一个来源的游标（读-改-写整份 cursors.json，原子替换） */
export function writeCursor({ rootDir, source, line, hash, lineCount = null, now = Date.now } = {}) {
  const cur = readCursor({ rootDir });
  const prev = cur.sources[source];
  if (prev && line < prev.lastLine) {
    // 游标不回退：回退由 RESCAN 分支显式处理（会带 rescan 标记重写）
    return { ok: true, unchanged: true, prev };
  }
  cur.version = 1;
  cur.sources[source] = {
    lastLine: line,
    lastSha256: hash ?? null,
    updatedAt: new Date(now()).toISOString(),
    ...(lineCount == null ? {} : { lineCount }),
  };
  writeJsonAtomic(cursorPath(rootDir), cur);
  return { ok: true, unchanged: false, entry: cur.sources[source] };
}

/** 批量写多个来源游标（一次落盘，用于整轮采集） */
export function writeCursors({ rootDir, entries, now = Date.now } = {}) {
  const cur = readCursor({ rootDir });
  const at = new Date(now()).toISOString();
  for (const e of entries ?? []) {
    cur.sources[e.source] = { lastLine: e.line, lastSha256: e.hash ?? null, updatedAt: at, lineCount: e.lineCount ?? null };
  }
  cur.version = 1;
  writeJsonAtomic(cursorPath(rootDir), cur);
  return cur;
}

function logEvent(rootDir, record) {
  try {
    appendJsonl(path.join(path.resolve(rootDir), EVENT_LOG), record);
  } catch { /* 日志失败不影响主流程 */ }
}

// ---------------------------------------------------------------- 落盘

// 分片粒度：一天一个文件。
// 实测峰值 8367 事件/天、平均 1.5KB/事件 ≈ 12MB/天；按月单文件会到 150MB+，
// 而本引擎的写入是「读-改-写 + 原子替换」，每次重写 150MB 不可接受；一天一文件 ≈ 4.5MB 常态。
export const dayOf = (ts) => (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}/.test(ts) ? ts.slice(0, 10) : 'unknown');

export function eventsFileFor(rootDir, day) {
  return path.join(path.resolve(rootDir), EVENTS_SUBDIR, `${day}.jsonl`);
}

/** 读某月已有事件的 id 集合（幂等靠它） */
export function loadExistingIds(file) {
  const ids = new Set();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { ids, text: '', count: 0, hash: null };
    throw err;
  }
  let count = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    count += 1;
    try {
      const j = JSON.parse(line);
      if (j.event_id) ids.add(j.event_id);
    } catch { /* 坏行留给 verify 处理 */ }
  }
  return { ids, text, count, hash: sha256(text) };
}

/**
 * 采集一轮。
 * @param {object} o
 * @param {string} o.rootDir 记忆库根（演练用副本）
 * @param {string} [o.sessionsDir]
 * @param {string} [o.workersDir]
 * @param {boolean} [o.dryRun] true = 只统计，绝不写任何文件
 * @param {number} [o.now]
 * @param {object} [o.hooks] 透传给 writer.writeFile（测试注入失败用）
 */
export function collect({ rootDir, sessionsDir, workersDir, dryRun = false, now = Date.now, hooks = {}, staleMs = 10 * 60_000 } = {}) {
  if (!rootDir) throw new Error('collect 缺少 rootDir');
  const agentDir = DEFAULT_AGENT_DIR;
  const sources = scanSources({
    // null = 显式不要这一类来源；undefined = 用默认目录
    sessionsDir: sessionsDir === undefined ? path.join(agentDir, 'sessions') : sessionsDir,
    workersDir: workersDir === undefined ? path.join(agentDir, 'sessions-workers') : workersDir,
  });
  const cursor = readCursor({ rootDir });
  const plan = [];
  const report = { sources: sources.length, scannedFiles: 0, lines: 0, events: 0, kinds: {}, skipped: {}, rescan: [], byDay: {}, perFile: [] };

  for (const s of sources) {
    const prev = cursor.sources[s.rel] ?? null;
    let fromLine = prev ? prev.lastLine + 1 : 0;
    let rescan = false;

    if (prev) {
      const truncated = s.lines < (prev.lineCount ?? prev.lastLine + 1) || s.lines <= prev.lastLine;
      const rewritten = prev.lastSha256 && s.lines > 0 && lineHashAt(s.file, prev.lastLine) !== prev.lastSha256;
      if (truncated || rewritten) {
        rescan = true;
        fromLine = 0;
      }
    }

    let r;
    try {
      r = extractEvents({ file: s.file, fromLine, relFile: s.rel, now: now(), staleMs });
    } catch (err) {
      report.skipped[`error:${err.code ?? 'ERR'}`] = (report.skipped[`error:${err.code ?? 'ERR'}`] || 0) + 1;
      continue;
    }

    report.scannedFiles += 1;
    report.lines += r.stats.lines;
    report.events += r.events.length;
    for (const [k, v] of Object.entries(r.stats.emitted)) report.kinds[k] = (report.kinds[k] || 0) + v;
    for (const [k, v] of Object.entries(r.stats.skipped)) report.skipped[k] = (report.skipped[k] || 0) + v;
    for (const e of r.events) {
      const d = e.ts ? e.ts.slice(0, 10) : 'unknown';
      report.byDay[d] = (report.byDay[d] || 0) + 1;
    }
    if (rescan) report.rescan.push({ source: s.rel, fromLine: 0, previousLastLine: prev?.lastLine ?? null });
    report.perFile.push({
      source: s.rel,
      lines: r.stats.lines,
      fromLine,
      rescan,
      emitted: r.events.length,
      nextLine: r.nextLine,
      pendingToolCalls: r.stats.pendingToolCalls ?? 0,
      parseFail: r.stats.parseFail,
      partialTail: r.stats.partialTail,
      kinds: r.stats.emitted,
    });

    plan.push({ source: s, rescan, fromLine, result: r });
  }

  if (dryRun) {
    // Dry-run 展示本轮将写入的（已脱敏）事件与策略过滤结果，供审阅后再决定是否真写。
    const preview = [];
    for (const p of plan) for (const e of p.result.events) {
      if (preview.length < 500) preview.push(e);
    }
    return { ...report, written: 0, cursorLines: 0, dryRun: true, preview };
  }

  // 1) 先落事件（按天分片，event_id 去重）
  const byDay = new Map();
  for (const p of plan) {
    for (const e of p.result.events) {
      const d = dayOf(e.ts);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(e);
    }
  }

  const writtenDays = [];
  try {
    for (const day of [...byDay.keys()].sort()) {
      const target = eventsFileFor(rootDir, day);
      const relTarget = path.relative(path.resolve(rootDir), target).split(path.sep).join('/');
      const existing = loadExistingIds(target);
      const fresh = byDay.get(day).filter((e) => !existing.ids.has(e.event_id));
      if (!fresh.length) continue;
      fresh.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || String(a.event_id).localeCompare(String(b.event_id)));
      const body = existing.text && !existing.text.endsWith('\n') ? `${existing.text}\n` : existing.text;
      const content = body + fresh.map((e) => JSON.stringify(e)).join('\n') + '\n';
      writeFile({
        root: rootDir,
        target: relTarget,
        content,
        expectedHash: existing.hash,
        op: existing.hash === null ? 'create' : 'update',
        reason: 'events-collect',
        now,
        hooks,
      });
      writtenDays.push({ day, file: relTarget, added: fresh.length, total: existing.count + fresh.length });
    }
  } catch (err) {
    // 事件没落成 → 游标一个都不许动
    return { ...report, written: 0, cursorLines: 0, months: writtenDays, ok: false, error: { code: err.code ?? 'ERROR', message: err.message } };
  }

  // 2) 事件落盘成功后才推进游标
  const entries = plan
    .filter((p) => p.result.nextLine >= 0)
    .map((p) => ({ source: p.source.rel, line: p.result.nextLine, hash: p.result.nextSha256, lineCount: p.result.stats.lines }));
  const anyAdvance = plan.some((p) => p.result.events.length > 0 || p.rescan || (cursor.sources[p.source.rel]?.lastLine ?? -1) !== p.result.nextLine);
  if (entries.length && anyAdvance) writeCursors({ rootDir, entries, now });

  for (const r of report.rescan) logEvent(rootDir, { ts: new Date(now()).toISOString(), kind: 'RESCAN', ...r });
  for (const d of writtenDays) logEvent(rootDir, { ts: new Date(now()).toISOString(), kind: 'WRITE', ...d });

  return { ...report, written: writtenDays.reduce((n, d) => n + d.added, 0), months: writtenDays, cursorLines: entries.length, ok: true };
}

function lineHashAt(file, line) {
  try {
    const parts = fs.readFileSync(file, 'utf8').split('\n');
    if (line < 0 || line >= parts.length || parts[line] === undefined) return null;
    return sha256(parts[line]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--json') o.json = true;
    else if (a === '--root') o.rootDir = argv[++i];
    else if (a === '--sessions') o.sessionsDir = argv[++i];
    else if (a === '--workers') o.workersDir = argv[++i];
    else if (a === '--agent') o.agentDir = argv[++i];
    else if (a === '--limit') o.limit = Number(argv[++i]);
    else if (a === '--allow-real') o.allowReal = true;
  }
  return o;
}

export const REAL_ROOT = process.env.MEMORY_ROOT?.trim() || path.join(os.homedir(), 'memory-data');

// opts.realRoot 只给测试用：把「真实库」概念注入到临时目录，避免测试碰真实路径。
// 生产调用 main() / main(argv) 时 realRoot 恒为 REAL_ROOT。
export function main(argv = process.argv.slice(2), opts = {}) {
  const a = parseArgs(argv);
  const realRoot = opts.realRoot ?? REAL_ROOT;
  const agentDir = a.agentDir ?? DEFAULT_AGENT_DIR;
  const rootDir = a.rootDir ?? realRoot;

  // 纪律：真实库只读。默认只允许干跑；真写必须 --allow-real 或换 --root 到副本。
  if (!a.dryRun && path.resolve(rootDir) === path.resolve(realRoot) && !a.allowReal) {
    console.log('拒绝写入真实记忆库：请用 --dry-run 只统计，或 --root <副本> 演练。确需真写加 --allow-real。');
    return { ok: false, refused: true, rootDir };
  }

  const res = collect({
    rootDir,
    sessionsDir: a.sessionsDir === undefined ? path.join(agentDir, 'sessions') : a.sessionsDir,
    workersDir: a.workersDir === undefined ? path.join(agentDir, 'sessions-workers') : a.workersDir,
    dryRun: a.dryRun ?? false,
  });

  if (a.json) {
    console.log(JSON.stringify(res, null, 2));
    return res;
  }

  const days = Object.keys(res.byDay).sort();
  const recent = days.filter((d) => Date.now() - Date.parse(`${d}T00:00:00Z`) <= 30 * 86400_000);
  const recentTotal = recent.reduce((n, d) => n + res.byDay[d], 0);
  const avg = recent.length ? (recentTotal / recent.length) : 0;

  console.log(`模式        ${res.dryRun ? 'DRY-RUN（不写任何文件）' : '真实写入'}`);
  console.log(`来源        ${res.sources} 个文件（扫描 ${res.scannedFiles}，总 ${res.lines} 行）`);
  console.log(`事件        ${res.events} 个${res.dryRun ? '' : `，新落盘 ${res.written}`}`);
  console.log(`kind 分布   ${JSON.stringify(res.kinds)}`);
  if (Object.keys(res.skipped).length) console.log(`跳过        ${JSON.stringify(res.skipped)}`);
  if (res.rescan.length) console.log(`RESCAN      ${res.rescan.length} 个来源被截断/替换，从 0 重扫`);
  if (res.months?.length) console.log(`落盘        ${res.months.map((m) => `${m.month}:+${m.added}`).join(' ')}`);
  if (res.ok === false) console.log(`失败        ${res.error.code}: ${res.error.message}（游标未推进）`);
  console.log(`按天        ${days.length} 天有事件；最近 30 天 ${recentTotal} 个，日均 ${avg.toFixed(1)}`);
  const heavy = Object.entries(res.byDay).sort((x, y) => y[1] - x[1]).slice(0, 5);
  console.log(`最重的 5 天 ${heavy.map(([d, n]) => `${d}=${n}`).join('  ')}`);
  const top = [...res.perFile].sort((x, y) => y.emitted - x.emitted).slice(0, 5);
  console.log('事件最多的文件:');
  for (const f of top) console.log(`  ${f.emitted.toString().padStart(6)}  ${f.source}  (行 ${f.lines}, 起点 ${f.fromLine})`);
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
