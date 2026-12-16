// 事件采集测试：全部在系统临时目录里造假 JSONL，不碰真实库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractEvents, scanSources, collect, readCursor, writeCursor, countLines, main, REAL_ROOT,
  eventsFileFor, loadExistingIds, dayOf,
} from '../src/events.mjs';
import { sha256, WriterError } from '../src/writer.mjs';

// ---------------------------------------------------------------- 造假数据

let uid = 0;
const id = () => `01a2${String(uid++).padStart(20, '0')}`;

const TS = '2026-11-20T10:00:00.000Z';

const L = (o) => JSON.stringify(o);

const sessionLine = (sid = 'sess-1') => L({ type: 'session', version: 3, id: sid, timestamp: TS, cwd: path.join(os.tmpdir(), 'work') });

const userLine = (text, ts = TS) => L({
  type: 'message', id: id(), parentId: null, timestamp: ts,
  message: { role: 'user', content: [{ type: 'text', text }], timestamp: ts },
});

const assistantLine = ({ content, stopReason = 'stop', ts = TS, extra = {} }) => L({
  type: 'message', id: id(), parentId: null, timestamp: ts,
  message: {
    role: 'assistant', content, api: 'openai', provider: 'p', model: 'm',
    usage: {}, stopReason, timestamp: ts, durationMs: 12, thinkingLevel: 'off', ...extra,
  },
});

const callBlock = (callId, name, args) => ({ type: 'toolCall', id: callId, name, arguments: args });

const resultLine = ({ callId, name, text, isError = false, ts = TS }) => L({
  type: 'message', id: id(), parentId: null, timestamp: ts,
  message: { role: 'toolResult', toolCallId: callId, toolName: name, content: [{ type: 'text', text }], isError, durationMs: 5, timestamp: ts },
});

function writeJsonl(dir, name, lines) {
  const f = path.join(dir, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.join('\n') + '\n', 'utf8');
  return f;
}

function tmpRoot() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'me-events-'));
  const sessions = path.join(d, 'sessions', '--proj--');
  fs.mkdirSync(sessions, { recursive: true });
  const root = path.join(d, 'mem');
  fs.mkdirSync(root, { recursive: true });
  return { base: d, sessions, root };
}

const kinds = (evts) => evts.map((e) => e.kind);

// ---------------------------------------------------------------- 1 用户消息

test('1 识别用户消息，并带行号/行哈希引用', () => {
  const { sessions } = tmpRoot();
  const lines = [sessionLine(), userLine('帮我把这份报告压缩到两页')];
  const f = writeJsonl(sessions, 'a.jsonl', lines);

  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/a.jsonl' });
  const user = r.events.filter((e) => e.kind === 'user_message');
  assert.equal(user.length, 1);
  assert.equal(user[0].role, 'user');
  assert.equal(user[0].content, '帮我把这份报告压缩到两页');
  assert.equal(user[0].source.line, 1);
  assert.equal(user[0].source.line_sha256, sha256(lines[1]));
  assert.equal(user[0].source.file, 'sessions/a.jsonl');
  assert.match(user[0].event_id, /^evt_[0-9a-f]{10}_1_[0-9a-f]{6}$/);
  assert.equal(user[0].session_id, 'sess-1');
});

// ---------------------------------------------------------------- 2 最终回复

test('2 只认最终回复，thinking / toolUse 中间态不进', () => {
  const { sessions } = tmpRoot();
  const lines = [
    sessionLine(),
    userLine('查一下磁盘'),
    // 中间态：thinking + toolCall，stopReason=toolUse
    assistantLine({
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: '我应该先 df -h' },
        callBlock('c1', 'bash', { command: 'df -h' }),
      ],
    }),
    resultLine({ callId: 'c1', name: 'bash', text: 'Filesystem Size Used' }),
    // 最终态：thinking + text，stopReason=stop
    assistantLine({
      stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: '这是内部推理，不该出现在事件里' },
        { type: 'text', text: '根分区用了 62%。' },
      ],
    }),
  ];
  const f = writeJsonl(sessions, 'b.jsonl', lines);

  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/b.jsonl' });
  const finals = r.events.filter((e) => e.kind === 'assistant_final');
  assert.equal(finals.length, 1);
  assert.equal(finals[0].content, '根分区用了 62%。');
  assert.ok(!finals[0].content.includes('内部推理'));
  assert.equal(finals[0].source.line, 4);
  assert.equal(finals[0].meta.thinking_blocks, 1);
  // 中间态那条 assistant 没产出 assistant_final（只可能有 tool_call）
  assert.equal(r.events.filter((e) => e.source.line === 2 && e.kind === 'assistant_final').length, 0);
  assert.equal(r.stats.skipped.assistant_toolUse, 1);
});

// ---------------------------------------------------------------- 3 有结果的工具调用

test('3 有结果的工具调用才采，且引用指向调用行、结果行在 meta', () => {
  const { sessions } = tmpRoot();
  const lines = [
    sessionLine(),
    userLine('看看目录'),
    assistantLine({ stopReason: 'toolUse', content: [callBlock('c9', 'bash', { command: 'ls -la' })] }),
    resultLine({ callId: 'c9', name: 'bash', text: 'total 24\ndrwxr-xr-x 1 user 0 0' }),
  ];
  const f = writeJsonl(sessions, 'c.jsonl', lines);

  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/c.jsonl' });
  const calls = r.events.filter((e) => e.kind === 'tool_call');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].role, 'tool');
  assert.match(calls[0].content, /^bash: \{"command":"ls -la"\}$/);
  assert.equal(calls[0].source.line, 2);           // 引用调用行
  assert.equal(calls[0].meta.result_line, 3);      // 结果行
  assert.equal(calls[0].meta.is_error, false);
  assert.equal(calls[0].meta.tool, 'bash');
  assert.match(calls[0].meta.result_excerpt, /total 24/);
  assert.equal(calls[0].session_id, 'sess-1');
});

test('3b 一行里多个工具调用各自成事件', () => {
  const { sessions } = tmpRoot();
  const lines = [
    sessionLine(),
    assistantLine({
      stopReason: 'toolUse',
      content: [callBlock('k1', 'read', { path: 'a.txt' }), callBlock('k2', 'read', { path: 'b.txt' })],
    }),
    resultLine({ callId: 'k1', name: 'read', text: 'A' }),
    resultLine({ callId: 'k2', name: 'read', text: 'B' }),
  ];
  const f = writeJsonl(sessions, 'c2.jsonl', lines);
  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/c2.jsonl' });
  const calls = r.events.filter((e) => e.kind === 'tool_call');
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].event_id, calls[1].event_id);
  assert.match(calls[0].event_id, /_c0_/);
  assert.match(calls[1].event_id, /_c1_/);
});

// ---------------------------------------------------------------- 4 报错的工具调用

test('4 报错的工具调用 → kind=tool_error', () => {
  const { sessions } = tmpRoot();
  const lines = [
    sessionLine(),
    assistantLine({ stopReason: 'toolUse', content: [callBlock('e1', 'bash', { command: 'nope' })] }),
    resultLine({ callId: 'e1', name: 'bash', text: 'command not found: nope', isError: true }),
  ];
  const f = writeJsonl(sessions, 'd.jsonl', lines);
  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/d.jsonl' });
  assert.deepEqual(kinds(r.events.filter((e) => e.kind.includes('tool'))), ['tool_error']);
  assert.equal(r.events[1].meta.is_error, true);
  assert.match(r.events[1].meta.result_excerpt, /command not found/);
});

test('4b 调用没有结果 → 不采；但后面出现 assistant 时游标能越过（不卡死）', () => {
  const { sessions } = tmpRoot();
  const lines = [
    sessionLine(),
    assistantLine({ stopReason: 'toolUse', content: [callBlock('x1', 'bash', { command: 'sleep 999' })] }),
    userLine('算了，停'),                       // 用户中止，结果永远不来
    assistantLine({ stopReason: 'stop', content: [{ type: 'text', text: '好的，停止了。' }] }),
  ];
  const f = writeJsonl(sessions, 'd2.jsonl', lines);
  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/d2.jsonl' });
  assert.equal(r.events.filter((e) => e.kind.startsWith('tool')).length, 0);
  assert.equal(r.stats.skipped.tool_call_without_result, 1);
  assert.ok(r.events.some((e) => e.kind === 'assistant_final' && e.source.line === 3));
  assert.equal(r.nextLine, 3);
});

// ---------------------------------------------------------------- 5 跳过流式增量块

test('5 跳过流式增量块与 UI/元数据行', () => {
  const { sessions } = tmpRoot();
  const lines = [
    sessionLine(),
    userLine('说点什么'),
    L({ type: 'custom', customType: 'stream-delta', data: { text: '你' }, id: id(), parentId: null, timestamp: TS }),
    L({ type: 'custom_message', customType: 'weiyuan-report', display: true, content: '报告', id: id(), parentId: null, timestamp: TS }),
    // 假的半成品 assistant（没有 stopReason、只有增量块）
    L({
      type: 'message', id: id(), parentId: null, timestamp: TS,
      message: { role: 'assistant', content: [{ type: 'text_delta', text: '你' }], timestamp: TS },
    }),
    assistantLine({ stopReason: 'stop', content: [{ type: 'text', text: '你好。' }] }),
    L({ type: 'model_change', id: id(), parentId: null, timestamp: TS, provider: 'p', modelId: 'm' }),
    L({ type: 'thinking_level_change', id: id(), parentId: null, timestamp: TS, thinkingLevel: 'high' }),
    L({ type: 'context_edit', id: id(), parentId: null, timestamp: TS, targetId: 'x', replacement: null }),
    L({ type: 'compaction', id: id(), parentId: null, timestamp: TS, summary: 's', firstKeptEntryId: 'x', tokensBefore: 1 }),
  ];
  const f = writeJsonl(sessions, 'e.jsonl', lines);
  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/e.jsonl' });
  assert.deepEqual(kinds(r.events), ['session_meta', 'user_message', 'assistant_final']);
  assert.equal(r.events[2].content, '你好。');       // 只保留完整回复
  assert.equal(r.stats.skipped['type:custom'], 1);
  assert.equal(r.stats.skipped['type:context_edit'], 1);
});

// ---------------------------------------------------------------- 6 增量采集

test('6 增量采集：第二次只处理新行', () => {
  const { base, sessions, root } = tmpRoot();
  const lines = [sessionLine(), userLine('第一句'), userLine('第二句')];
  const f = writeJsonl(sessions, 'f.jsonl', lines);

  const first = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  assert.equal(first.events, 3);
  assert.equal(first.written, 3);
  const cur1 = readCursor({ rootDir: root });
  const rel = Object.keys(cur1.sources)[0];
  assert.equal(cur1.sources[rel].lastLine, 2);

  // 追加两行
  fs.appendFileSync(f, [userLine('第三句'), assistantLine({ stopReason: 'stop', content: [{ type: 'text', text: '收到' }] })].join('\n') + '\n');

  const second = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  assert.equal(second.perFile[0].fromLine, 3);
  assert.equal(second.perFile[0].emitted, 2);
  assert.equal(second.written, 2);
  const cur2 = readCursor({ rootDir: root });
  assert.equal(cur2.sources[rel].lastLine, 4);

  const month = dayOf(TS);
  const { ids } = loadExistingIds(eventsFileFor(root, month));
  assert.equal(ids.size, 5);

  // 第三次没有任何新行 → 不写、事件数 0
  const third = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  assert.equal(third.events, 0);
  assert.equal(third.written, 0);
  assert.equal(loadExistingIds(eventsFileFor(root, month)).count, 5);
  fs.rmSync(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 7 游标后推进

test('7 事件写失败 → 游标不动、文件未被写', () => {
  const { base, sessions, root } = tmpRoot();
  writeJsonl(sessions, 'g.jsonl', [sessionLine(), userLine('写不进去也要保证游标不动')]);

  const res = collect({
    rootDir: root, sessionsDir: sessions, workersDir: null,
    hooks: { beforeRename: () => { throw new WriterError('INJECTED', '注入的写失败'); } },
  });

  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'INJECTED');
  assert.equal(res.written, 0);
  assert.deepEqual(readCursor({ rootDir: root }).sources, {});
  const month = dayOf(TS);
  assert.equal(fs.existsSync(eventsFileFor(root, month)), false, '失败时不应留下事件文件');

  // 修好后重跑 → 正常落盘并推进
  const ok = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  assert.equal(ok.ok, true);
  assert.equal(ok.written, 2);
  assert.equal(Object.keys(readCursor({ rootDir: root }).sources).length, 1);
  fs.rmSync(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 8 截断 → RESCAN

test('8 文件被截断 → RESCAN 从 0 重扫', () => {
  const { base, sessions, root } = tmpRoot();
  const f = writeJsonl(sessions, 'h.jsonl', [sessionLine(), userLine('旧1'), userLine('旧2'), userLine('旧3')]);
  collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  const rel = Object.keys(readCursor({ rootDir: root }).sources)[0];
  assert.equal(readCursor({ rootDir: root }).sources[rel].lastLine, 3);

  // 截断重写成更短的文件
  fs.writeFileSync(f, [sessionLine(), userLine('新的唯一一句')].join('\n') + '\n', 'utf8');
  const res = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });

  assert.equal(res.rescan.length, 1);
  assert.equal(res.rescan[0].source, rel);
  assert.equal(res.rescan[0].previousLastLine, 3);
  assert.equal(res.perFile[0].fromLine, 0);
  const evs = loadExistingIds(eventsFileFor(root, dayOf(TS)));
  const texts = fs.readFileSync(eventsFileFor(root, dayOf(TS)), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(texts.some((e) => e.content === '新的唯一一句'));
  assert.equal(readCursor({ rootDir: root }).sources[rel].lastLine, 1);
  assert.ok(evs.ids.size >= 3);

  // RESCAN 落进日志
  const logFile = path.join(root, '.engine', 'log', 'events.jsonl');
  const logged = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(logged.some((x) => x.kind === 'RESCAN' && x.source === rel));
  fs.rmSync(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 9 幂等

test('9 同一事件重复扫描不产生重复文件/重复行（靠 event_id）', () => {
  const { base, sessions, root } = tmpRoot();
  const lines = [
    sessionLine(),
    userLine('幂等测试'),
    assistantLine({ stopReason: 'toolUse', content: [callBlock('z1', 'bash', { command: 'pwd' })] }),
    resultLine({ callId: 'z1', name: 'bash', text: '/c/my' }),
  ];
  writeJsonl(sessions, 'i.jsonl', lines);

  const a1 = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  const a2 = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  assert.equal(a1.written, 3);
  assert.equal(a2.written, 0);

  // 抹掉游标强行全量重扫：id 一样 → 一行都不新增
  fs.rmSync(path.join(root, '.engine', 'cursors.json'), { force: true });
  const a3 = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  assert.equal(a3.events, 3);
  assert.equal(a3.written, 0);

  const ids = fs.readFileSync(eventsFileFor(root, dayOf(TS)), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l).event_id);
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3);
  fs.rmSync(base, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 附加

test('10 末行写了一半（无换行）→ 游标停在它之前，不吞事件', () => {
  const { sessions } = tmpRoot();
  const good = [sessionLine(), userLine('完整行')];
  const f = path.join(sessions, 'j.jsonl');
  fs.writeFileSync(f, good.join('\n') + '\n' + '{"type":"message","message":{"role":"us', 'utf8');

  const r = extractEvents({ file: f, fromLine: 0, relFile: 'sessions/j.jsonl' });
  assert.equal(r.stats.partialTail, true);
  assert.equal(r.nextLine, 1);
  assert.equal(r.events.filter((e) => e.kind === 'user_message').length, 1);

  // 补全后能拿到那一行
  fs.writeFileSync(f, good.join('\n') + '\n' + userLine('补全的第三行'), 'utf8');
  const r2 = extractEvents({ file: f, fromLine: r.nextLine + 1, relFile: 'sessions/j.jsonl' });
  assert.equal(r2.events.filter((e) => e.kind === 'user_message').length, 1);
  assert.equal(r2.events[0].content, '补全的第三行');
});

test('11 dry-run 不写任何文件', () => {
  const { base, sessions, root } = tmpRoot();
  writeJsonl(sessions, 'k.jsonl', [sessionLine(), userLine('干跑'), userLine('也要有事件')]);
  const before = fs.readdirSync(root);
  const res = collect({ rootDir: root, sessionsDir: sessions, workersDir: null, dryRun: true });
  assert.equal(res.dryRun, true);
  assert.equal(res.events, 3);
  assert.deepEqual(fs.readdirSync(root), before);
  assert.equal(fs.existsSync(path.join(root, '.engine')), false);
  assert.deepEqual(readCursor({ rootDir: root }).sources, {});
  assert.ok(res.byDay[dayOf(TS) + '-20'] === 3 || Object.values(res.byDay).reduce((a, b) => a + b, 0) === 3);
  fs.rmSync(base, { recursive: true, force: true });
});

test('13 没有新行时不清空 lastSha256（否则下次判不出文件被替换）', () => {
  const { base, sessions, root } = tmpRoot();
  writeJsonl(sessions, 'm.jsonl', [sessionLine(), userLine('尾巴')]);
  collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  const rel = Object.keys(readCursor({ rootDir: root }).sources)[0];
  const first = readCursor({ rootDir: root }).sources[rel];
  assert.ok(first.lastSha256, '首采后必须有行哈希');

  const again = collect({ rootDir: root, sessionsDir: sessions, workersDir: null });
  assert.equal(again.events, 0);
  const second = readCursor({ rootDir: root }).sources[rel];
  assert.equal(second.lastLine, first.lastLine);
  assert.equal(second.lastSha256, first.lastSha256);
  fs.rmSync(base, { recursive: true, force: true });
});

test('14 CLI 默认拒绝写真实库，除非 --allow-real', () => {
  // 默认实参仍是真实库路径（不碰盘：拒绝发生在 collect 之前）
  const plain = main([]);
  assert.equal(plain.refused, true);
  assert.equal(plain.ok, false);
  assert.equal(path.resolve(plain.rootDir), path.resolve(REAL_ROOT));
  assert.equal(path.resolve(REAL_ROOT), path.resolve(process.env.MEMORY_ROOT?.trim() || path.join(os.homedir(), 'memory-data')));

  // 真正验「拒绝时不建目录」这段逻辑：把 realRoot 注入临时根目录
  const { base, root } = tmpRoot();
  const before = fs.readdirSync(root);
  const refused = main([], { realRoot: root });
  assert.equal(refused.refused, true);
  assert.equal(refused.ok, false);
  assert.equal(path.resolve(refused.rootDir), path.resolve(root));
  assert.equal(fs.existsSync(path.join(root, '.engine')), false, '默认调用不得在真实库造 .engine');
  assert.equal(fs.existsSync(path.join(root, 'events')), false, '默认调用不得在真实库造 events');
  assert.deepEqual(fs.readdirSync(root), before, '被拒绝时临时根目录不得有任何新增');
  fs.rmSync(base, { recursive: true, force: true });
});

test('12 scanSources 同时列 sessions 与 workers，相对路径可作游标键', () => {
  const { base, root } = tmpRoot();
  const sessions = path.join(base, 'sessions', '--proj--');
  const workers = path.join(base, 'sessions-workers');
  writeJsonl(sessions, 'l.jsonl', [sessionLine()]);
  writeJsonl(workers, '20261120-a1-abc.jsonl', [sessionLine('w-1')]);
  const list = scanSources({ sessionsDir: sessions, workersDir: workers });
  assert.equal(list.length, 2);
  const rels = list.map((s) => s.rel).sort();
  assert.deepEqual(rels, ['sessions-workers/20261120-a1-abc.jsonl', 'sessions/--proj--/l.jsonl']);
  assert.equal(list.find((s) => s.kind === 'worker').lines, 1);
  assert.equal(countLines('a\nb\n').total, 2);
  assert.equal(countLines('a\nb').complete, false);
  fs.rmSync(base, { recursive: true, force: true });
});
