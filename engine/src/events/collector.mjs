// collector.mjs — 多 Agent 事件采集器：按 Adapter 合同发现来源、增量提取、统一脱敏后落盘。
// 与原 events.mjs（Pi 单源）共用 events/interactions/<day>.jsonl 与 .engine/cursors.json 格式。
import fs from 'node:fs';
import path from 'node:path';
import { writeFile, sha256, writeJsonAtomic } from '../writer.mjs';
import { getAdapter, ADAPTER_LIST } from './adapters/index.mjs';
import { normalizeEvent, filterEventByPolicy } from './normalizer.mjs';
import { normalizePolicy, envPolicyFromEnv } from './redactor.mjs';
import { readCursor, writeCursors } from './cursor.mjs';
import { eventsFileFor, dayOf, loadExistingIds } from '../events.mjs';

export function collectEvents({
  rootDir,
  adapters = ADAPTER_LIST,
  adapterOptions = {},
  dryRun = false,
  now = Date.now,
  hooks = {},
  staleMs = 10 * 60_000,
  policy = envPolicyFromEnv(),
} = {}) {
  if (!rootDir) throw new Error('collectEvents 缺少 rootDir');
  const normalizedPolicy = normalizePolicy(policy);
  const cursor = readCursor({ rootDir });
  const plan = [];
  const report = {
    sources: 0, scannedFiles: 0, lines: 0, events: 0, filtered: 0, redacted: 0,
    kinds: {}, skipped: {}, rescan: [], byDay: {}, perFile: [], byAdapter: {},
  };
  const preview = [];

  for (const adapter of adapters) {
    const sources = adapter.discover({ adapterOptions });
    report.sources += sources.length;
    report.byAdapter[adapter.id] = report.byAdapter[adapter.id] ?? { sources: sources.length, files: 0, events: 0 };
    for (const s of sources) {
      const cursorKey = s.adapter === 'pi' ? s.source : `${s.adapter}:${s.source}`;
      const prev = cursor.sources[cursorKey] ?? null;
      let fromLine = prev ? prev.lastLine + 1 : 0;
      let rescan = false;
      if (prev) {
        const truncated = s.lines < (prev.lineCount ?? prev.lastLine + 1) || s.lines <= prev.lastLine;
        let rewritten = false;
        if (prev.lastSha256 && s.lines > 0) {
          try {
            const parts = fs.readFileSync(s.file, 'utf8').split('\n');
            if (prev.lastLine < parts.length && parts[prev.lastLine] !== undefined) rewritten = sha256(parts[prev.lastLine]) !== prev.lastSha256;
          } catch { /* ignore */ }
        }
        if (truncated || rewritten) { rescan = true; fromLine = 0; }
      }
      let r;
      try {
        r = adapter.extract({ source: s, fromLine, now: now(), staleMs });
      } catch (err) {
        report.skipped[`error:${err.code ?? 'ERR'}`] = (report.skipped[`error:${err.code ?? 'ERR'}`] || 0) + 1;
        continue;
      }
      report.scannedFiles += 1;
      report.byAdapter[adapter.id].files += 1;
      report.lines += r.stats.lines;
      for (const [k, v] of Object.entries(r.stats.skipped ?? {})) report.skipped[k] = (report.skipped[k] || 0) + v;
      const events = [];
      for (const rawEvent of r.events) {
        const filtered = filterEventByPolicy(rawEvent, normalizedPolicy);
        if (!filtered) { report.filtered += 1; continue; }
        const normalized = normalizeEvent(filtered, { adapter: adapter.id, agentId: s.agentId, policy: normalizedPolicy });
        if (normalized.redaction?.applied) report.redacted += 1;
        events.push(normalized);
      }
      for (const e of events) {
        report.events += 1;
        report.kinds[e.kind] = (report.kinds[e.kind] || 0) + 1;
        report.byAdapter[adapter.id].events += 1;
        const d = e.ts ? String(e.ts).slice(0, 10) : 'unknown';
        report.byDay[d] = (report.byDay[d] || 0) + 1;
        if (dryRun && preview.length < 500) preview.push(e);
      }
      if (rescan) report.rescan.push({ source: cursorKey, adapter: adapter.id, fromLine: 0, previousLastLine: prev?.lastLine ?? null });
      report.perFile.push({
        adapter: adapter.id, source: cursorKey, lines: r.stats.lines, fromLine, rescan,
        emitted: events.length, nextLine: r.nextLine,
        parseFail: r.stats.parseFail, partialTail: r.stats.partialTail,
      });
      plan.push({ adapter, source: s, cursorKey, prev, rescan, fromLine, result: { ...r, events } });
      void writeJsonAtomic;
    }
  }

  if (dryRun) return { ...report, written: 0, cursorLines: 0, dryRun: true, preview };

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
        root: rootDir, target: relTarget, content,
        expectedHash: existing.hash,
        op: existing.hash === null ? 'create' : 'update',
        reason: 'events-collect', now, hooks,
      });
      writtenDays.push({ day, file: relTarget, added: fresh.length, total: existing.count + fresh.length });
    }
  } catch (err) {
    return { ...report, written: 0, cursorLines: 0, ok: false, error: { code: err.code ?? 'ERROR', message: err.message } };
  }

  const entries = plan
    .filter((p) => p.result.nextLine >= 0)
    .map((p) => ({ source: p.cursorKey, line: p.result.nextLine, hash: p.result.nextSha256, lineCount: p.result.stats.lines }));
  if (entries.length) writeCursors({ rootDir, entries, now });
  return { ...report, written: writtenDays.reduce((n, d) => n + d.added, 0), days: writtenDays, cursorLines: entries.length, ok: true };
}

export { getAdapter };
