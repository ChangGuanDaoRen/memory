// mcp.test.mjs — stdio MCP 协议的零依赖测试：node --test test/
//
// 每个用例都真起一个子进程、走真实的 stdin/stdout 管道，
// 不 mock 协议层——要测的就是「客户端看到的东西」。
// 记忆库一律用临时 fixture（MEMORY_ROOT 指向临时目录），绝不碰真实记忆库。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'mcp-server.mjs');

/** 临时目录里造一个最小记忆库 */
function makeFixture({ indexLines = [], entries = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-mcp-test-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.md'), indexLines.join('\n') + '\n', 'utf8');
  for (const [rel, text] of Object.entries(entries)) {
    fs.writeFileSync(path.join(root, 'entries', rel), text, 'utf8');
  }
  return root;
}

/** 两条关于腐蚀的条目 */
function corrosionFixture() {
  return makeFixture({
    indexLines: [
      '- 2026-01-01 20260101-001 | 海水里孔蚀的观察 | 事实 | 免得重复做实验',
      '- 2026-01-01 20260101-002 | 缝隙腐蚀的条件 | 事实 | 免得重复做实验',
    ],
    entries: {
      '20260101-001.md':
        '# 20260101-001\n\n日期：2026-01-01\n标签：事实\n为什么记：免得重复做实验\n标题：海水里孔蚀的观察\n\n海水里的金属表面会先出现小孔，随后扩展成孔蚀。\n',
      '20260101-002.md':
        '# 20260101-002\n\n日期：2026-01-01\n标签：事实\n为什么记：免得重复做实验\n标题：缝隙腐蚀的条件\n\n缝隙里氧浓度低，腐蚀会更快。\n',
    },
  });
}

/**
 * 起一个服务进程，把 lines 全部写进 stdin，读完 stdout 后等它自己退出。
 * @param {string[]} lines 每条是要发出去的一行（原样，含坏 JSON）
 * @param {string} rootDir 传给 MEMORY_ROOT
 * @returns {Promise<{out: object[], raw: string[], stderr: string, code: number|null}>}
 */
function runSession(lines, rootDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MEMORY_ROOT: rootDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let outBuf = '';
    let errBuf = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { outBuf += d; });
    child.stderr.on('data', (d) => { errBuf += d; });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`服务进程超时未退出；stdout=${outBuf}`));
    }, 20000);

    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const raw = outBuf.split('\n').map((s) => s.trim()).filter((s) => s !== '');
      const parsed = [];
      for (const line of raw) {
        // stdout 每一行都必须是合法 JSON，非协议输出直接在这里炸
        parsed.push(JSON.parse(line));
      }
      resolve({ out: parsed, raw, stderr: errBuf, code });
    });

    for (const line of lines) child.stdin.write(line + '\n');
    child.stdin.end();
  });
}

/** 建连 + 初始化，返回含 id 1 的响应 */
async function initAnd(rootDir, extraLines) {
  const res = await runSession([
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    ...extraLines,
  ], rootDir);
  return res;
}

test('initialize 返回 protocolVersion 与 serverInfo', async () => {
  const root = corrosionFixture();
  const { out } = await initAnd(root, []);
  // 只收到 initialize 一条：notifications/initialized 是通知，不能有响应
  assert.equal(out.length, 1);
  const r = out[0];
  assert.equal(r.jsonrpc, '2.0');
  assert.equal(r.id, 1);
  // 客户端要的是 2026-07-28（本服务不支持）→ 回自己最新的受支持版本，客户端据此判断
  assert.equal(r.result.protocolVersion, '2025-11-25');
  assert.equal(r.result.serverInfo.name, 'memory-engine');
  assert.match(r.result.serverInfo.version, /^\d+\.\d+\.\d+/);
  assert.deepEqual(r.result.capabilities.tools, {});
});

test('initialize 版本协商：客户端版本受支持时原样回', async () => {
  const root = corrosionFixture();
  const res = await runSession([
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}',
  ], root);
  assert.equal(res.out[0].result.protocolVersion, '2025-06-18');
});

test('tools/list 返回五个工具（三读两写），各自有 name/description/inputSchema', async () => {
  const root = corrosionFixture();
  const { out } = await initAnd(root, [
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
  ]);
  const r = out.find((x) => x.id === 2);
  assert.ok(r, '没有 id=2 的响应');
  const tools = r.result.tools;
  assert.equal(tools.length, 5);
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['memory_add', 'memory_context', 'memory_get', 'memory_search', 'memory_supersede'],
  );
  for (const t of tools) {
    assert.equal(typeof t.name, 'string');
    assert.ok(t.name.length > 0);
    assert.equal(typeof t.description, 'string');
    assert.ok(t.description.length > 20, `${t.name} 的描述太短，模型看不出什么时候该用`);
    assert.equal(typeof t.inputSchema, 'object');
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(Array.isArray(t.inputSchema.required));
  }
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(byName.memory_context.inputSchema.required, ['task']);
  assert.deepEqual(byName.memory_search.inputSchema.required, ['query']);
  assert.deepEqual(byName.memory_get.inputSchema.required, ['ids']);
});

test('未知方法返回 -32601', async () => {
  const root = corrosionFixture();
  const { out } = await initAnd(root, [
    '{"jsonrpc":"2.0","id":3,"method":"resources/list"}',
  ]);
  const r = out.find((x) => x.id === 3);
  assert.ok(r);
  assert.equal(r.result, undefined);
  assert.equal(r.error.code, -32601);
});

test('tools/call 调 memory_search 正常返回文本结果', async () => {
  const root = corrosionFixture();
  const { out } = await initAnd(root, [
    '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"金属孔蚀","topK":5}}}',
  ]);
  const r = out.find((x) => x.id === 4);
  assert.ok(r);
  assert.equal(r.error, undefined);
  const content = r.result.content;
  assert.equal(Array.isArray(content), true);
  assert.equal(content[0].type, 'text');
  assert.equal(typeof content[0].text, 'string');
  assert.ok(content[0].text.includes('20260101-001'), '结果里应该出现命中的 id');
  const rows = JSON.parse(content[0].text);
  assert.ok(Array.isArray(rows));
  assert.ok(rows.length >= 1);
  for (const key of ['id', 'title', 'score', 'idf_coverage', 'snippet']) {
    assert.ok(key in rows[0], `结果缺字段 ${key}`);
  }
});

test('tools/call 缺必需参数返回 -32602', async () => {
  const root = corrosionFixture();
  const { out } = await initAnd(root, [
    '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"memory_search","arguments":{}}}',
    '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"memory_get","arguments":{"ids":[]}}}',
    '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"memory_context","arguments":{"budget":100}}}',
    '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"不存在的工具","arguments":{}}}',
  ]);
  for (const id of [5, 6, 7, 8]) {
    const r = out.find((x) => x.id === id);
    assert.ok(r, `缺 id=${id} 的响应`);
    assert.equal(r.error?.code, -32602, `id=${id} 应该返回 -32602`);
  }
});

test('坏 JSON 行返回 -32700 且进程不崩，后续请求照常响应', async () => {
  const root = corrosionFixture();
  const res = await initAnd(root, [
    '这不是 JSON {{{',
    '{"jsonrpc":"2.0","id":9,"method":"ping"}',
  ]);
  const parseErr = res.out.find((x) => x.error?.code === -32700);
  assert.ok(parseErr, '没有 -32700 响应');
  assert.equal(parseErr.id, null);
  const ping = res.out.find((x) => x.id === 9);
  assert.ok(ping, '坏 JSON 之后进程死了，ping 没有响应');
  assert.deepEqual(ping.result, {});
  assert.equal(res.code, 0);
});

test('memory_context 有 warnings 时文本开头含警告标记', async () => {
  // fixture 里只有腐蚀，问一个库里完全没有的话题 → topic_absent
  const root = corrosionFixture();
  const { out } = await initAnd(root, [
    '{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"memory_context","arguments":{"task":"量子色动力学的重整化群方程","budget":1500}}}',
  ]);
  const r = out.find((x) => x.id === 10);
  assert.ok(r);
  const text = r.result.content[0].text;
  assert.equal(text.startsWith('⚠'), true, `文本开头没有警告标记: ${text.slice(0, 60)}`);
  assert.ok(text.split('\n')[0].includes('库里没有这个话题'), '首行没有点明话题缺失');
  // 警告行之后仍然必须是可解析的完整 JSON
  const body = text.slice(text.indexOf('\n\n') + 2);
  const ctx = JSON.parse(body);
  assert.ok(ctx.warnings.includes('topic_absent'));
});

test('memory_get 按 id 返回全文，缺 id 时标 found:false 而不是崩', async () => {
  const root = corrosionFixture();
  const { out } = await initAnd(root, [
    '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"memory_get","arguments":{"ids":["20260101-002","29991231-999"]}}}',
  ]);
  const r = out.find((x) => x.id === 11);
  assert.ok(r);
  assert.equal(r.error, undefined);
  const rows = JSON.parse(r.result.content[0].text);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, '20260101-002');
  assert.equal(rows[0].found, true);
  assert.ok(rows[0].body.includes('氧浓度'));
  assert.equal(rows[0].type, '事实');
  assert.equal(rows[0].why_remember, '免得重复做实验');
  assert.equal(rows[1].found, false);
  assert.equal(rows[1].body, null);
});

test('stdout 只有协议 JSON：每条响应都能按行解析，日志全在 stderr', async () => {
  const root = corrosionFixture();
  const res = await initAnd(root, [
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    '{"jsonrpc":"2.0","id":12,"method":"tools/list"}',
    '{"jsonrpc":"2.0","id":13,"method":"ping"}',
  ]);
  // raw 已在 runSession 里逐行 JSON.parse 过，到这里说明干净
  assert.equal(res.raw.length, res.out.length);
  assert.deepEqual(res.out.map((x) => x.id), [1, 12, 13]);
  assert.ok(res.stderr.includes('[mcp-server]'), 'stderr 应该有启动日志');
});
