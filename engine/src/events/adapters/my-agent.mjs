// my-agent.mjs — my-agent Host 事件适配器：读取 data/members/<member>/sessions/*.jsonl 增量事件。
// 不依赖 my-agent 内部模块；只读取稳定落盘格式（role/text/steps/error）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from '../../writer.mjs';
import { normalizeEvent, filterEventByPolicy } from '../normalizer.mjs';
import { normalizePolicy, LEGACY_EXTRACT_POLICY } from '../redactor.mjs';

export const id = 'my-agent';
const CONTENT_CAP = 20000;
const EXCERPT = 400;
const ARGS_CAP = 1200;

const shortHash = (s) => sha256(String(s)).slice(0, 10);
const cut = (s, n) => {
  const t = String(s ?? '');
  return t.length <= n ? t : `${t.slice(0, n)}…[截断 ${t.length - n} 字]`;
};

export function defaultMyAgentHome(env = process.env) {
  if (env.MY_AGENT_HOME && env.MY_AGENT_HOME.trim() !== '') return path.resolve(env.MY_AGENT_HOME);
  return path.join(os.homedir(), 'my-agent');
}

function walkJsonl(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJsonl(p, out);
    else if (ent.isFile() && ent.name.endsWith('.jsonl')) out.push(p);
  }
  return out.sort();
}

export function discover({ myAgentHome = defaultMyAgentHome(), adapterOptions = {} } = {}) {
  const home = path.resolve(adapterOptions.myAgentHome ?? myAgentHome);
  const membersDir = path.join(home, 'data', 'members');
  const out = [];
  let members = [];
  try { members = fs.readdirSync(membersDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return out; }
  for (const member of members.sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = path.join(membersDir, member.name);
    let memberInfo = null;
    try { memberInfo = JSON.parse(fs.readFileSync(path.join(dir, 'member.json'), 'utf8')); } catch { /* 缺文件仍可采 */ }
    const agentId = typeof memberInfo?.id === 'string' && memberInfo.id ? memberInfo.id : member.name;
    const sessionsDir = path.join(dir, 'sessions');
    for (const file of walkJsonl(sessionsDir)) {
      const rel = path.relative(home, file).split(path.sep).join('/');
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      const text = fs.readFileSync(file, 'utf8');
      const complete = text === '' || text.endsWith('\n');
      const lines = text === '' ? 0 : text.split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === '')).length;
      out.push({ adapter: id, source: rel, file, kind: 'session', lines, bytes: st.size, mtime: new Date(st.mtimeMs).toISOString(), complete, agentId, sessionId: path.basename(file, '.jsonl') });
    }
  }
  return out;
}

function lineHash(line) { return sha256(line); }

export function extract({ source, fromLine = 0, now = Date.now, staleMs = 10 * 60_000, policy = LEGACY_EXTRACT_POLICY } = {}) {
  const file = source.file;
  const rel = source.source;
  const buf = fs.readFileSync(file, 'utf8');
  const rawParts = buf.split('\n');
  const complete = rawParts[rawParts.length - 1] === '';
  if (complete) rawParts.pop();
  const total = rawParts.length;
  const stats = { lines: total, scanned: 0, parsed: 0, parseFail: 0, partialTail: false, emitted: {}, skipped: {} };
  const skip = (why) => { stats.skipped[why] = (stats.skipped[why] || 0) + 1; };
  const start = Math.max(0, fromLine | 0);
  if (start >= total) {
    const last = Math.min(start, total) - 1;
    return { events: [], nextLine: last, nextSha256: last >= 0 && rawParts[last] !== undefined ? lineHash(rawParts[last]) : null, rescan: false, stats };
  }
  const events = [];
  for (let i = start; i < total; i += 1) {
    const raw = rawParts[i];
    if (!raw.trim()) continue;
    stats.scanned += 1;
    let j;
    try { j = JSON.parse(raw); } catch {
      const isTail = i === total - 1 && !complete;
      if (isTail) { stats.partialTail = true; break; }
      stats.parseFail += 1; skip('parse_fail_line');
      continue;
    }
    stats.parsed += 1;
    const h = lineHash(raw);
    const evtId = (suffix = '') => `evt_${shortHash(rel)}_${i}${suffix}_${h.slice(0, 6)}`;
    const ts = typeof j.at === 'string' ? j.at : null;
    const src = { file: rel, line: i, line_sha256: h };
    const sid = j.sessionId ?? source.sessionId ?? `file:${shortHash(rel)}`;
    if (j.role === 'user') {
      const text = typeof j.text === 'string' ? j.text : '';
      if (!text && !(Array.isArray(j.attachments) && j.attachments.length)) { skip('user_empty'); continue; }
      events.push({
        event_id: evtId(), ts, source: src, session_id: sid, kind: 'user_message', role: 'user',
        content: cut(text || `[附件 ${j.attachments.length} 个]`, CONTENT_CAP),
        meta: { attachments: Array.isArray(j.attachments) ? j.attachments.length : 0 },
      });
      continue;
    }
    if (j.role === 'assistant') {
      if (typeof j.text === 'string' && j.text.trim() !== '') {
        events.push({
          event_id: evtId(), ts, source: src, session_id: sid, kind: 'assistant_final', role: 'assistant',
          content: cut(j.text, CONTENT_CAP),
          meta: { error: j.error ? true : false, model: j.model ?? null, duration_ms: j.durationMs ?? null },
        });
      } else if (typeof j.error === 'string' && j.error.trim() !== '') {
        skip('assistant_error_only');
      } else skip('assistant_no_text');
      const steps = Array.isArray(j.steps) ? j.steps : [];
      const calls = new Map();
      let callIndex = 0;
      for (const step of steps) {
        if (!step || typeof step !== 'object') continue;
        if (step.kind === 'call') {
          const key = step.callId ?? `idx-${callIndex}`;
          calls.set(key, { step, callIndex });
          callIndex += 1;
        } else if (step.kind === 'result') {
          const key = step.callId ?? null;
          const draft = key ? calls.get(key) : null;
          if (!draft) { skip('tool_result_without_call'); continue; }
          calls.delete(key);
          const { step: call, callIndex: idx } = draft;
          const isError = !['ok', 'success', 'succeeded'].includes(String(step.status ?? 'ok').toLowerCase()) && step.status !== undefined;
          const argsText = cut(JSON.stringify(call.input ?? {}), ARGS_CAP);
          const resultText = String(step.result ?? '');
          events.push({
            event_id: evtId(`_c${idx}`), ts, source: src, session_id: sid,
            kind: isError ? 'tool_error' : 'tool_call', role: 'tool',
            content: cut(`${call.tool ?? 'tool'}: ${argsText}`, CONTENT_CAP),
            meta: {
              tool: call.tool ?? null,
              tool_call_id: call.callId ?? null,
              is_error: isError,
              result_line: i,
              result_sha256: sha256(raw),
              result_bytes: Buffer.byteLength(resultText, 'utf8'),
              result_excerpt: cut(resultText, EXCERPT),
              nothing_to_report: resultText ? undefined : true,
            },
          });
        }
      }
      for (const [key, draft] of calls) {
        skip('tool_call_without_result');
        void key; void draft;
      }
      continue;
    }
    skip(`role:${j.role ?? 'unknown'}`);
  }
  let safeLine = total - 1;
  if (stats.partialTail) safeLine = Math.min(safeLine, total - 2);
  const normalizedPolicy = normalizePolicy(policy);
  const processed = [];
  for (const rawEvent of events) {
    const filteredEvent = filterEventByPolicy(rawEvent, normalizedPolicy);
    if (!filteredEvent) {
      const why = rawEvent.kind?.startsWith('tool_') ? `tool_excluded:${rawEvent.meta?.tool ?? '?'}` : 'policy_excluded';
      skip(why);
      continue;
    }
    processed.push(normalizeEvent(filteredEvent, { adapter: id, agentId: source.agentId ?? null, policy: normalizedPolicy }));
  }
  const kept = processed.filter((e) => e.source.line <= safeLine).sort((a, b) => a.source.line - b.source.line);
  for (const e of kept) stats.emitted[e.kind] = (stats.emitted[e.kind] || 0) + 1;
  const deferred = processed.length - kept.length;
  if (deferred) stats.skipped.deferred_until_result = deferred;
  return {
    events: kept,
    nextLine: Math.min(safeLine, total - 1),
    nextSha256: safeLine >= 0 && rawParts[safeLine] !== undefined ? lineHash(rawParts[safeLine]) : null,
    rescan: false,
    stats,
  };
}

export default { id, discover, extract, defaultMyAgentHome };
