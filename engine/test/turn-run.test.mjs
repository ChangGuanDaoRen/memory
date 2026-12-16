// turn-run.test.mjs — 单轮提炼：假 llm 注入，不真调模型、不碰真实库
// node --test test/turn-run.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runTurnConsolidate, readCatalogTail, buildTurnPrompt, parseTurnResult,
  draftFile, CATALOG_LIMIT, ONELINE_CLIP,
} from '../src/turn-run.mjs';

const DATE = '2026-12-01';
const TURN = [
  { role: 'user', text: '以后所有文档都用统一格式' },
  { role: 'assistant', text: '好的，记住了' },
];

function mkRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mem-turn-'));
}

function writeIndex(root, n, oneLine = '示例条目') {
  const lines = ['# INDEX', '', '## 条目索引', ''];
  for (let i = 1; i <= n; i += 1) {
    const id = `20261130-${String(i).padStart(3, '0')}`;
    lines.push(`- 2026-11-30 ${id} | ${oneLine}${i} | 事实 | 测试行 ${i}`);
  }
  fs.writeFileSync(path.join(root, 'index.md'), `${lines.join('\n')}\n`, 'utf8');
}

const stub = (payload) => async () => payload;

const createBody = (over = {}) => JSON.stringify({
  schema_version: 'turn-memory/1.0',
  actions: [{
    action: 'CREATE',
    target_id: null,
    expected_hash: null,
    confidence: 0.9,
    memory: {
      标题: '所有文档统一格式',
      正文: '2026-12-01 用户要求以后所有文档都用统一格式。',
      类型: '决策',
      来源: '2026-12-01 用户原话（本轮对话）',
      为什么记: '下次整理文档前先按这条执行，保持格式一致',
    },
    reason: '用户给出了新口径',
    ...over,
  }],
});

const draftLines = (root) => {
  const f = draftFile(root, DATE);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : [];
};

// ---------------------------------------------------------------- 1
test('1 模型返回空 actions → ok:true，actions 为空', async () => {
  const root = mkRoot();
  writeIndex(root, 3);
  const r = await runTurnConsolidate({
    rootDir: root, messages: TURN, date: DATE,
    callModel: stub('{"schema_version":"turn-memory/1.0","actions":[]}'),
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.actions, []);
  assert.ok(r.draftPath, '空结果也要留一行草稿');
  assert.equal(draftLines(root).length, 1);
});

// ---------------------------------------------------------------- 2
test('2 模型返回 CREATE → 草稿多一行且带原始输出', async () => {
  const root = mkRoot();
  writeIndex(root, 3);
  const raw = createBody();
  const r = await runTurnConsolidate({
    rootDir: root, messages: TURN, date: DATE, callModel: stub(raw),
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.actions.length, 1);
  const lines = draftLines(root);
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.action.action, 'CREATE');
  assert.equal(row.raw, raw);
  assert.equal(row.validation.ok, true);
});

test('2b 追加写入：第二轮回落到同一文件', async () => {
  const root = mkRoot();
  writeIndex(root, 3);
  const opts = { rootDir: root, messages: TURN, date: DATE };
  await runTurnConsolidate({ ...opts, callModel: stub('{"schema_version":"turn-memory/1.0","actions":[]}') });
  await runTurnConsolidate({ ...opts, callModel: stub(createBody()) });
  assert.equal(draftLines(root).length, 2, '同一天必须同一个 jsonl 文件、逐行追加');
});

// ---------------------------------------------------------------- 3
test('3 模型输出带 ```json 围栏 → 能解析', async () => {
  const root = mkRoot();
  writeIndex(root, 3);
  const raw = '```json\n' + JSON.stringify({
    schema_version: 'turn-memory/1.0',
    actions: [{
      action: 'CREATE', target_id: null, expected_hash: null, confidence: 0.7,
      memory: { 标题: 't', 正文: 'b', 类型: '偏好', 来源: 's', 为什么记: 'w' },
      reason: 'r',
    }],
  }) + '\n```';
  const r = await runTurnConsolidate({ rootDir: root, messages: TURN, date: DATE, callModel: stub(raw) });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.actions.length, 1);
  assert.equal(r.actions[0].memory.类型, '偏好');
});

// ---------------------------------------------------------------- 4
test('4 非法 JSON → ok:false，草稿里留着原始输出', async () => {
  const root = mkRoot();
  writeIndex(root, 3);
  const raw = '这不是 JSON { ]';
  const r = await runTurnConsolidate({ rootDir: root, messages: TURN, date: DATE, callModel: stub(raw) });
  assert.equal(r.ok, false);
  assert.equal(r.actions.length, 0);
  assert.ok(r.errors.some((e) => e.code === 'INVALID_JSON'), JSON.stringify(r.errors));
  const row = JSON.parse(draftLines(root)[0]);
  assert.equal(row.ok, false);
  assert.equal(row.raw, raw);
});

// ---------------------------------------------------------------- 5
test('5 UPDATE 缺 target_id → 校验失败', async () => {
  const root = mkRoot();
  writeIndex(root, 3);
  const raw = JSON.stringify({
    schema_version: 'turn-memory/1.0',
    actions: [{
      action: 'UPDATE', target_id: null, expected_hash: null, confidence: 0.8,
      memory: { 标题: 't', 正文: 'b', 类型: '决策', 来源: 's', 为什么记: 'w' },
      reason: '改口了',
    }],
  });
  const r = await runTurnConsolidate({ rootDir: root, messages: TURN, date: DATE, callModel: stub(raw) });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'UPDATE_NO_TARGET'), JSON.stringify(r.errors));
});

test('5b UPDATE 带合法 target → 引擎补算 expected_hash 并保留', async () => {
  const root = mkRoot();
  writeIndex(root, 3);
  const catalog = readCatalogTail(root);
  const raw = JSON.stringify({
    schema_version: 'turn-memory/1.0',
    actions: [{
      action: 'UPDATE', target_id: catalog[2].id, expected_hash: null, confidence: 0.8,
      memory: { 标题: 't', 正文: 'b', 类型: '决策', 来源: 's', 为什么记: 'w' },
      reason: '改口了',
    }],
  });
  const r = await runTurnConsolidate({ rootDir: root, messages: TURN, date: DATE, callModel: stub(raw) });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.match(r.actions[0].expected_hash, /^[0-9a-f]{12}$/i);
});

test('5c 正文超 500 字 / 类型不在集合 → 校验失败', async () => {
  const bad = parseTurnResult(JSON.stringify({
    schema_version: 'turn-memory/1.0',
    actions: [{
      action: 'CREATE', target_id: null, expected_hash: null, confidence: 1.5,
      memory: { 标题: 't', 正文: '字'.repeat(501), 类型: '笔记', 来源: 's', 为什么记: 'w' },
      reason: 'r',
    }],
  }));
  const codes = bad.errors.map((e) => e.code);
  assert.equal(bad.ok, false);
  assert.ok(codes.includes('BODY_TOO_LONG'), JSON.stringify(codes));
  assert.ok(codes.includes('BAD_TYPE'), JSON.stringify(codes));
  assert.ok(codes.includes('BAD_CONFIDENCE'), JSON.stringify(codes));
});

// ---------------------------------------------------------------- 6
test('6 目录只取最后 40 条，且不带 hash', async () => {
  const root = mkRoot();
  writeIndex(root, 100);
  const catalog = readCatalogTail(root);
  assert.equal(catalog.length, CATALOG_LIMIT);
  assert.equal(catalog.at(-1).id, '20261130-100');
  assert.equal(catalog[0].id, '20261130-061');

  const { prompt, approxTokens } = buildTurnPrompt({ date: DATE, catalog, messages: TURN });
  const catalogBlock = prompt.split('目录（最多 40 条，id|一句话|类型）：')[1].split('本轮对话：')[0];
  assert.equal(catalogBlock.trim().split('\n').length, 40);
  assert.match(catalogBlock, /^- \d{8}-\d{3} \| .* \| 事实$/m);
  assert.equal((catalogBlock.match(/\| [0-9a-f]{8,}/g) ?? []).length, 0, '目录行不许带 hash');
  assert.ok(approxTokens <= 1500, `prompt 估算 ${approxTokens} token，超预算`);

  const line = catalogBlock.trim().split('\n')[0];
  assert.ok(line.includes(catalog[0].oneLine), '一句话要保留');
  assert.ok(catalog[0].oneLine.length <= ONELINE_CLIP, '一句话要截断');

  assert.ok(prompt.length < 4000, `prompt 过长：${prompt.length} 字符`);
});

test('6b 40 条满配目距 + 600 字对话：prompt 硬压到 ≤1500 token', () => {
  const root = mkRoot();
  writeIndex(root, 40, '一二三四五六七八九十甲乙丙丁戊己');
  const catalog = readCatalogTail(root);
  assert.equal(catalog.length, 40);
  assert.equal(catalog[0].oneLine.length, 16);
  const built = buildTurnPrompt({
    date: DATE, catalog,
    messages: [{ role: 'user', text: '字'.repeat(300) }, { role: 'assistant', text: '字'.repeat(300) }],
  });
  assert.ok(built.approxTokens <= 1500, `prompt 估算 ${built.approxTokens} token，超预算（chars ${built.prompt.length}）`);
  assert.ok(built.catalogUsed >= 8, `目录缩过头：${built.catalogUsed} 条`);
  assert.equal((built.prompt.match(/^- \d{8}-\d{3} \|/gm) ?? []).length, built.catalogUsed);
  assert.ok(built.prompt.includes('用户：'), '对话不能被整段删掉');
});

// ---------------------------------------------------------------- 7
test('7 空 messages → skipped，不写草稿', async () => {
  const root = mkRoot();
  writeIndex(root, 2);
  let called = 0;
  const r = await runTurnConsolidate({
    rootDir: root, messages: [], date: DATE, callModel: async () => { called += 1; return '{}'; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, 'empty-messages');
  assert.equal(called, 0);
  assert.equal(r.draftPath, null);
});

test('8 模型抛错 → ok:false，草稿记下错误且不炸', async () => {
  const root = mkRoot();
  writeIndex(root, 2);
  const r = await runTurnConsolidate({
    rootDir: root, messages: TURN, date: DATE,
    callModel: async () => { const e = new Error('超时'); e.code = 'NETWORK_ERROR'; throw e; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.skipped, 'llm-error');
  const row = JSON.parse(draftLines(root)[0]);
  assert.equal(row.ok, false);
  assert.match(row.error, /超时/);
});
