// 多 Agent 事件适配器 / 脱敏 / 策略过滤 / dry-run 预览测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectEvents } from '../src/events/collector.mjs';
import { getAdapter, ADAPTER_LIST } from '../src/events/adapters/index.mjs';
import { redactText, redactStructured, toolExcluded, normalizePolicy, DEFAULT_POLICY, envPolicyFromEnv } from '../src/events/redactor.mjs';
import { pruneEvents } from '../src/events/collector.mjs';
import { sha256 } from '../src/writer.mjs';
import { eventsFileFor } from '../src/events.mjs';

const CAPTURE_ALL = {
  captureUserMessages: true,
  captureAssistantFinal: true,
  captureToolCalls: true,
  includeToolArgs: true,
  includeToolResults: true,
};

const SECRETS = [
  'sk-supersecretkey1234567890',
  'ghp_supersecrettoken1234567890',
  'hunter2-password',
];

test('Redactor：常见凭据形态与结构化秘密字段脱敏，普通文本保持不变', () => {
  const text = `key=${SECRETS[0]} token: ${SECRETS[1]} Authorization: Bearer abcdefghijklmnop 普通内容`;
  const r = redactText(text);
  assert.equal(r.changed, true);
  for (const s of SECRETS.slice(0, 2)) assert.equal(r.value.includes(s), false);
  assert.match(r.value, /普通内容/);
  assert.equal(redactText('普通中文与 ls -la 不受影响').value, '普通中文与 ls -la 不受影响');
  const structured = redactStructured({
    apiKey: 'plain-secret-value',
    headers: { Authorization: 'Bearer xyzxyzxyzxyz', Cookie: 'sid=abc' },
    command: `curl -H "X-Token: ${SECRETS[0]}" https://example.test`,
    nested: { password: 'hunter2-password', note: '保留这一段' },
  });
  const flat = JSON.stringify(structured.value);
  assert.equal(flat.includes('plain-secret-value'), false);
  assert.equal(flat.includes('xyzxyzxyzxyz'), false);
  assert.equal(flat.includes('hunter2-password'), false);
  assert.equal(flat.includes(SECRETS[0]), false);
  assert.match(flat, /保留这一段/);
  assert.ok(structured.changedFields.length >= 3);
});

test('Redactor 策略：默认排除凭据管理工具与 memory_add/memory_supersede', () => {
  const p = normalizePolicy();
  for (const name of ['vault_get', 'get_password', 'cookie_store', 'memory_add', 'memory_supersede']) {
    assert.equal(toolExcluded(name, p), true, `${name} 应默认排除`);
  }
  for (const name of ['bash', 'read', 'search']) assert.equal(toolExcluded(name, p), false);
});

test('Pi Adapter + 脱敏端到端：事件文件/预览/日志不含秘密；来源行哈希仍指向原始行', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-ev-adapters-'));
  const sessions = path.join(base, 'pi', 'sessions', '--proj--');
  fs.mkdirSync(sessions, { recursive: true });
  const root = path.join(base, 'mem');
  fs.mkdirSync(root, { recursive: true });
  const ts = '2026-12-16T10:00:00.000Z';
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-1', timestamp: ts, cwd: 'C:/proj' }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: `请用这个 key ${SECRETS[0]} 和密码 ${SECRETS[2]} 登录` }] } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: `curl -H "Authorization: Bearer ${SECRETS[1]}"`, api_key: SECRETS[0] } }] } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: `result token=${SECRETS[1]}` }], isError: false } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c2', name: 'vault_get', arguments: { name: 'github' } }] } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c2', content: [{ type: 'text', text: SECRETS[1] }], isError: false } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `完成，密钥是 ${SECRETS[0]}` }] } }),
    '{"type":"message","message":{"role":"user","content":"半截',
  ];
  const file = path.join(sessions, 's1.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');

  const pi = getAdapter('pi');
  const sources = pi.discover({ adapterOptions: { sessionsDir: path.join(base, 'pi', 'sessions'), workersDir: null } });
  assert.equal(sources.length, 1);
  const extracted = pi.extract({ source: sources[0] });
  assert.ok(extracted.events.some((e) => e.kind === 'user_message'));
  assert.ok(extracted.events.some((e) => e.kind === 'tool_call' && e.meta.tool === 'bash'));
  assert.equal(extracted.events.some((e) => e.meta?.tool === 'vault_get'), false, '凭据工具默认排除');
  for (const e of extracted.events) {
    for (const secret of SECRETS) assert.equal(JSON.stringify(e).includes(secret), false, `事件里仍有秘密：${e.kind}`);
  }
  const userEvent = extracted.events.find((e) => e.kind === 'user_message');
  assert.equal(userEvent.source.line_sha256, sha256(lines[1]), '来源哈希必须指向未脱敏的原始行');

  // dry-run：不写文件，但给出预览（已脱敏）且排除凭据工具
  const before = fs.readdirSync(root);
  const dry = collectEvents({
    rootDir: root,
    adapters: [pi],
    adapterOptions: { sessionsDir: path.join(base, 'pi', 'sessions'), workersDir: null },
    dryRun: true,
    policy: CAPTURE_ALL,
  });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written, 0);
  assert.deepEqual(fs.readdirSync(root), before);
  assert.ok(Array.isArray(dry.preview) && dry.preview.length > 0);
  assert.equal(dry.preview.some((e) => e.meta?.tool === 'vault_get'), false);
  for (const s of SECRETS) assert.equal(JSON.stringify(dry.preview).includes(s), false);

  // 真正写盘（临时库）：事件文件/日志/游标都不含秘密
  const real = collectEvents({
    rootDir: root,
    adapters: [pi],
    adapterOptions: { sessionsDir: path.join(base, 'pi', 'sessions'), workersDir: null },
    policy: CAPTURE_ALL,
  });
  assert.equal(real.ok, true);
  assert.ok(real.written > 0);
  const eventFiles = fs.readdirSync(path.join(root, 'events', 'interactions'));
  assert.ok(eventFiles.length >= 1);
  for (const name of eventFiles) {
    const text = fs.readFileSync(path.join(root, 'events', 'interactions', name), 'utf8');
    for (const s of SECRETS) assert.equal(text.includes(s), false, `事件文件泄露秘密：${name}`);
    for (const line of text.split('\n').filter(Boolean)) {
      const evt = JSON.parse(line);
      assert.ok(evt.event_id && evt.source?.file && evt.source?.line_sha256);
      assert.ok(evt.source_adapter);
    }
  }
  // 事件写入不触碰/不自动提交任何长期记忆条目或 Git
  assert.equal(fs.existsSync(path.join(root, 'index.md')), false);
  // 增量：第二次不重复写
  const again = collectEvents({
    rootDir: root, adapters: [pi],
    adapterOptions: { sessionsDir: path.join(base, 'pi', 'sessions'), workersDir: null },
    policy: CAPTURE_ALL,
  });
  assert.equal(again.written, 0);
  assert.equal(again.events, 0);
  fs.rmSync(base, { recursive: true, force: true });
});

test('my-agent Adapter：读取 my-agent 会话 JSONL，识别 Session/Agent，抽取 user/assistant/tool，不采 thinking', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-myagent-adapter-'));
  const home = path.join(base, 'my-agent');
  const memberDir = path.join(home, 'data', 'members', 'm-test');
  const sessionsDir = path.join(memberDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(memberDir, 'member.json'), JSON.stringify({ id: 'm-test', name: '测试委员' }));
  const ts = '2026-12-16T11:00:00.000Z';
  const lines = [
    JSON.stringify({ at: ts, role: 'user', text: `my-agent 用户消息 key=${SECRETS[0]}` }),
    JSON.stringify({
      at: ts, role: 'assistant', text: `最终回复，token=${SECRETS[1]}`, error: null, durationMs: 20,
      steps: [
        { kind: 'call', callId: 'c1', tool: 'bash', input: { command: 'ls -la', password: SECRETS[2] } },
        { kind: 'result', callId: 'c1', status: 'ok', result: `结果含 ${SECRETS[1]}` },
        { kind: 'call', callId: 'c2', tool: 'vault_read', input: { key: 'x' } },
        { kind: 'result', callId: 'c2', status: 'ok', result: SECRETS[1] },
      ],
    }),
    JSON.stringify({ at: ts, role: 'assistant', text: '', error: '模型错误: token=abc123secret', steps: [] }),
    '{"at":"2026-12-16T11:00:01Z","role":"user","text":"未写完',
  ];
  const file = path.join(sessionsDir, 's-test.jsonl');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  const adapter = getAdapter('my-agent');
  const sources = adapter.discover({ adapterOptions: { myAgentHome: home } });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].agentId, 'm-test');
  assert.equal(sources[0].sessionId, 's-test');
  const r = adapter.extract({ source: sources[0], policy: CAPTURE_ALL });
  assert.equal(r.stats.partialTail, true, '末行半截应标记 partialTail');
  assert.ok(r.events.some((e) => e.kind === 'user_message' && e.session_id === 's-test'));
  const tool = r.events.find((e) => e.kind === 'tool_call' && e.meta.tool === 'bash');
  assert.ok(tool);
  assert.equal(r.events.some((e) => e.meta?.tool === 'vault_read'), false);
  for (const e of r.events) for (const s of SECRETS) assert.equal(JSON.stringify(e).includes(s), false);
  // 没有 thinking 内容进入事件
  assert.equal(JSON.stringify(r.events).includes('thinking'), false);

  const root = path.join(base, 'mem');
  fs.mkdirSync(root, { recursive: true });
  const dry = collectEvents({ rootDir: root, adapters: [adapter], adapterOptions: { myAgentHome: home }, dryRun: true, policy: CAPTURE_ALL });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.preview.some((e) => e.source_adapter === 'my-agent'));
  assert.ok(dry.preview.some((e) => e.agent_id === 'm-test'));
  const real = collectEvents({ rootDir: root, adapters: [adapter], adapterOptions: { myAgentHome: home }, policy: CAPTURE_ALL });
  assert.equal(real.ok, true);
  assert.ok(real.written >= 2);
  const text = fs.readFileSync(eventsFileFor(root, '2026-12-16'), 'utf8');
  for (const s of SECRETS) assert.equal(text.includes(s), false);
  assert.match(text, /my-agent 用户消息/);
  // 补全半截行后增量采集只采新行
  fs.writeFileSync(file, lines.slice(0, -1).concat(JSON.stringify({ at: ts, role: 'user', text: '补全的消息' })).join('\n') + '\n', 'utf8');
  const second = collectEvents({ rootDir: root, adapters: [adapter], adapterOptions: { myAgentHome: home }, policy: CAPTURE_ALL });
  assert.equal(second.ok, true);
  assert.ok(second.events >= 1);
  fs.rmSync(base, { recursive: true, force: true });
});


test('默认最小化与独立开关：各内容类型互不影响，envPolicyFromEnv 逐类启用', () => {
  for (const key of ['captureUserMessages', 'captureAssistantFinal', 'captureToolCalls', 'includeToolArgs', 'includeToolResults']) {
    assert.equal(DEFAULT_POLICY[key], false, `${key} 默认应关闭`);
  }
  const p = envPolicyFromEnv({
    MEMORY_EVENT_CAPTURE_USER: '1',
    MEMORY_EVENT_CAPTURE_ASSISTANT: '0',
    MEMORY_EVENT_CAPTURE_TOOLS: '1',
    MEMORY_EVENT_TOOL_ARGS: '0',
    MEMORY_EVENT_TOOL_RESULTS: '1',
  });
  assert.equal(p.captureUserMessages, true);
  assert.equal(p.captureAssistantFinal, false);
  assert.equal(p.captureToolCalls, true);
  assert.equal(p.includeToolArgs, false);
  assert.equal(p.includeToolResults, true);
});

test('Access Profile collectEvents 门禁：关闭时 collector 不产出事件也不写盘', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-gate-'));
  const sessions = path.join(base, 'sessions', '--proj--');
  fs.mkdirSync(sessions, { recursive: true });
  const root = path.join(base, 'mem'); fs.mkdirSync(root, { recursive: true });
  const ts = '2026-12-16T10:00:00.000Z';
  fs.writeFileSync(path.join(sessions, 's1.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: ts }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
  ].join('\n') + '\n');
  const pi = getAdapter('pi');
  const opts = { rootDir: root, adapters: [pi], adapterOptions: { sessionsDir: path.join(base, 'sessions'), workersDir: null }, policy: CAPTURE_ALL };
  const disabled = collectEvents({ ...opts, accessProfile: { name: 'readonly', agentId: 'a', collectEvents: false } });
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.reason, 'COLLECT_EVENTS_DISABLED');
  assert.equal(disabled.events, 0);
  assert.equal(disabled.written, 0);
  assert.equal(fs.existsSync(path.join(root, 'events')), false, '门禁关闭时不能创建事件目录/写入事件');
  const allowed = collectEvents({ ...opts, accessProfile: { name: 'my-agent', agentId: 'a', collectEvents: true } });
  assert.equal(allowed.ok, true);
  assert.ok(allowed.written > 0);
  fs.rmSync(base, { recursive: true, force: true });
});

test('最小化默认策略下 collector 不采集任何内容，工具参数/结果分别可关', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-policy-'));
  const sessions = path.join(base, 'sessions', '--proj--');
  fs.mkdirSync(sessions, { recursive: true });
  const root = path.join(base, 'mem'); fs.mkdirSync(root, { recursive: true });
  const ts = '2026-12-16T10:00:00.000Z';
  fs.writeFileSync(path.join(sessions, 's1.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: ts }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: 'user text' }] } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls', password: 'hunter2-password' } }] } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'result token=ghp_supersecrettoken1234567890' }], isError: false } }),
    JSON.stringify({ type: 'message', timestamp: ts, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'assistant final' }] } }),
  ].join('\n') + '\n');
  const pi = getAdapter('pi');
  const baseOpts = { rootDir: root, adapters: [pi], adapterOptions: { sessionsDir: path.join(base, 'sessions'), workersDir: null }, accessProfile: { name: 'a', collectEvents: true } };
  const none = collectEvents({ ...baseOpts, dryRun: true });
  assert.equal(none.events, 0, '默认关掉全部内容类型时不应产出事件');
  const noArgs = collectEvents({ ...baseOpts, dryRun: true, policy: { captureUserMessages: true, captureAssistantFinal: false, captureToolCalls: true, includeToolArgs: false, includeToolResults: true } });
  assert.deepEqual(none.events, 0);
  assert.ok(noArgs.preview.some((e) => e.kind === 'user_message'));
  assert.equal(noArgs.preview.some((e) => e.kind === 'assistant_final'), false, '关闭助手回复不应影响用户消息/工具');
  const tool = noArgs.preview.find((e) => e.kind === 'tool_call');
  assert.ok(tool);
  assert.equal(tool.meta.arguments_omitted, true);
  const flat = JSON.stringify(noArgs.preview);
  assert.equal(flat.includes('hunter2-password'), false);
  assert.equal(flat.includes('ghp_supersecrettoken1234567890'), false);
  fs.rmSync(base, { recursive: true, force: true });
});

test('事件保留期清理：默认 dry-run 不删，显式删除只删过期事件文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-prune-'));
  const dir = path.join(root, 'events', 'interactions'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '2026-01-01.jsonl'), 'old\n');
  fs.writeFileSync(path.join(dir, '2026-12-16.jsonl'), 'new\n');
  fs.writeFileSync(path.join(root, 'index.md'), 'keep\n');
  const now = Date.parse('2026-12-17T00:00:00.000Z');
  const dry = pruneEvents({ rootDir: root, retentionDays: 30, now });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.expired, 1);
  assert.ok(fs.existsSync(path.join(dir, '2026-01-01.jsonl')));
  const real = pruneEvents({ rootDir: root, retentionDays: 30, now, dryRun: false });
  assert.equal(real.expired, 1);
  assert.equal(fs.existsSync(path.join(dir, '2026-01-01.jsonl')), false);
  assert.ok(fs.existsSync(path.join(dir, '2026-12-16.jsonl')));
  assert.ok(fs.existsSync(path.join(root, 'index.md')));
  fs.rmSync(root, { recursive: true, force: true });
});
