// MCP 双协议兼容（旧版 initialize + 现代 2026-07-28）测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'mcp-server.mjs');

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-modern-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.md'), '- 2026-01-01 20260101-001 | 现代协议条目 | 事实 | 测试现代协议\n', 'utf8');
  fs.writeFileSync(path.join(root, 'entries', '20260101-001.md'), '# 20260101-001\n\n日期：2026-01-01\n来源：test\n标签：事实\n为什么记：测试现代协议\n\n现代协议工具调用内容。\n', 'utf8');
  return root;
}

function runSession(lines, rootDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MEMORY_ROOT: rootDir, MEMORY_AGENT_ID: '', MEMORY_ACCESS_PROFILE: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let outBuf = ''; let errBuf = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { outBuf += d; });
    child.stderr.on('data', (d) => { errBuf += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')); }, 15000);
    child.on('close', () => {
      clearTimeout(timer);
      resolve({ out: outBuf.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)), stderr: errBuf });
    });
    for (const line of lines) child.stdin.write(`${line}\n`);
    child.stdin.end();
  });
}

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
};
const modernParams = (extra = {}) => ({ _meta: { ...MODERN_META }, ...extra });
const legacyInit = (extra = {}) => ({
  protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' }, ...extra,
});
const L = (o) => JSON.stringify(o);

test('现代协议：server/discover 无握手发现，tools/list 与 tools/call 带现代元数据', async () => {
  const root = makeFixture();
  const res = await runSession([
    L({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: modernParams() }),
    L({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: modernParams() }),
    L({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { ...modernParams(), name: 'memory_search', arguments: { query: '现代协议' } } }),
  ], root);
  const disc = res.out.find((x) => x.id === 1);
  assert.equal(disc.error, undefined);
  assert.equal(disc.result.resultType, 'complete');
  assert.deepEqual(disc.result.supportedVersions, ['2026-07-28']);
  assert.ok(disc.result.instructions.length > 20);
  assert.equal(disc.result.ttlMs, 3600000);
  assert.equal(disc.result.cacheScope, 'public');
  assert.equal(disc.result._meta['io.modelcontextprotocol/serverInfo'].name, 'memory-engine');
  const list = res.out.find((x) => x.id === 2);
  assert.equal(list.result.resultType, 'complete');
  assert.equal(list.result.ttlMs, 60000);
  assert.equal(list.result.cacheScope, 'private');
  assert.equal(list.result.tools.length, 5);
  assert.ok(list.result._meta['io.modelcontextprotocol/serverInfo']);
  const call = res.out.find((x) => x.id === 3);
  assert.equal(call.result.resultType, 'complete');
  assert.ok(call.result._meta['io.modelcontextprotocol/serverInfo']);
  assert.match(call.result.content[0].text, /20260101-001/);
  // 现代协议 ping 不提供
  const ping = await runSession([
    L({ jsonrpc: '2.0', id: 4, method: 'ping', params: modernParams() }),
  ], root);
  assert.equal(ping.out[0].error.code, -32601);
  assert.equal(ping.out[0].result, undefined);
});

test('旧版握手仍兼容，结果不混入现代字段；旧版 progressToken 元数据不触发现代协议', async () => {
  const root = makeFixture();
  const res = await runSession([
    L({ jsonrpc: '2.0', id: 1, method: 'initialize', params: legacyInit() }),
    L({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    L({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    L({ jsonrpc: '2.0', id: 3, method: 'ping', params: { _meta: { progressToken: 'legacy-token' } } }),
    L({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_get', arguments: { ids: ['20260101-001'] } } }),
  ], root);
  assert.equal(res.out.length, 4);
  const init = res.out.find((x) => x.id === 1);
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.equal(init.result.resultType, undefined);
  const list = res.out.find((x) => x.id === 2);
  assert.equal(list.result.resultType, undefined);
  assert.equal(list.result.ttlMs, undefined);
  assert.equal(list.result.cacheScope, undefined);
  assert.deepEqual(res.out.find((x) => x.id === 3).result, {});
  const call = res.out.find((x) => x.id === 4);
  assert.equal(call.result.resultType, undefined);
  assert.equal(call.result._meta, undefined);
  assert.match(call.result.content[0].text, /现代协议工具调用内容/);
});

test('现代协议严格校验：缺元数据 -32602、不支持版本 -32022、不静默降级', async () => {
  const root = makeFixture();
  const res = await runSession([
    L({ jsonrpc: '2.0', id: 1, method: 'server/discover' }),
    L({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1999-01-01' } } }),
    L({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }),
    L({ jsonrpc: '2.0', id: 4, method: 'server/discover', params: modernParams({ extra: true }) }),
    L({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } }),
    L({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: { _meta: 'not-object' } }),
  ], root);
  assert.equal(res.out.find((x) => x.id === 1).error.code, -32602);
  const unsupported = res.out.find((x) => x.id === 2);
  assert.equal(unsupported.error.code, -32022);
  assert.deepEqual(unsupported.error.data.supported, ['2026-07-28']);
  assert.equal(res.out.find((x) => x.id === 3).error.code, -32602);
  assert.equal(res.out.find((x) => x.id === 4).error.code, -32602);
  assert.equal(res.out.find((x) => x.id === 5).error.code, -32602);
  assert.equal(res.out.find((x) => x.id === 6).error.code, -32602);
  for (const r of res.out) assert.equal(r.result, undefined, '现代/非法请求不能返回旧版结果');
});

test('现代通知（notifications/cancelled）不回包，坏消息仍不崩', async () => {
  const root = makeFixture();
  const res = await runSession([
    L({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason: 'test' } }),
    L({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: modernParams() }),
  ], root);
  assert.deepEqual(res.out.map((x) => x.id), [1]);
});
