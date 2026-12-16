// parse.test.mjs — 零依赖测试：node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadAll, parseEntry, parseIndex } from '../src/parse.mjs';
import { verify, sha256 } from '../src/verify.mjs';

/** 临时目录里造一个最小记忆库（只写临时区，绝不碰真实库） */
function makeFixture({ indexLines, files }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-engine-test-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.md'), indexLines.join('\n') + '\n', 'utf8');
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(root, 'entries', rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
  }
  return root;
}

const SAMPLE = makeFixture({
  indexLines: [
    '- 2026-01-01 20260101-001 | 示例条目一 | 事实 | 示例来源',
    '- 2026-01-02 20260101-002 | 示例条目二 | 决策 | 示例用途',
    '- 2026-01-03 20260101-003 | 子目录条目 | 事实 | 示例用途',
  ],
  files: {
    '20260101-001.md': '# 20260101-001\n\n日期：2026-01-01\n来源：示例来源\n标签：事实\n为什么记：示例用途\n标题：示例标题一\n\n示例正文一。\n',
    '20260101-002.md': '# 20260101-002\n\n日期：2026-01-02\n来源：示例来源\n标签：决策\n为什么记：示例用途\n标题：示例标题二\n\n示例正文二。\n',
    '20260101-003/20260101-003.md': '# 20260101-003\n\n日期：2026-01-03\n来源：示例来源\n标签：事实\n为什么记：示例用途\n标题：示例标题三\n\n示例正文三。\n',
  },
});

// 1) 能读出全部条目，条数与目录里 md 文件数一致
test('1 全部条目可读，条数等于磁盘 md 文件数', () => {
  const lib = loadAll(SAMPLE);
  const files = fs.readdirSync(path.join(SAMPLE, 'entries'), { recursive: true })
    .filter((f) => String(f).endsWith('.md'));
  assert.equal(lib.entries.length, files.length);
  assert.equal(lib.entries.length, 3);
});

// 2) 每条都有 id
test('2 每条都有 id 且形如 YYYYMMDD-NNN', () => {
  const lib = loadAll(SAMPLE);
  for (const e of lib.entries) {
    assert.ok(e.id, `缺 id: ${e.relPath}`);
    assert.match(e.id, /^\d{8}-\d{3}$/);
  }
});

// 3) 五字段解析正确
test('3 五字段逐字对照', () => {
  const lib = loadAll(SAMPLE);
  const e = lib.entries.find((x) => x.id === '20260101-001');
  assert.ok(e, '找不到 20260101-001');
  assert.equal(e.title, '示例标题一');
  assert.equal(e.type, '事实');
  assert.equal(e.date, '2026-01-01');
  assert.equal(e.source, '示例来源');
  assert.equal(e.why, '示例用途');
  assert.equal(e.body, '示例正文一。');
});

// 4) 子目录里的条目也能读到
test('4 递归读取 entries 子目录', () => {
  const lib = loadAll(SAMPLE);
  const nested = lib.entries.find((e) => e.id === '20260101-003');
  assert.ok(nested);
  assert.match(nested.relPath, /20260101-003/);
  assert.equal(nested.body, '示例正文三。');
});

// 5) 缺字段的条目标出 null 而不是空串
test('5 缺字段为 null，不是空字符串', () => {
  const e = parseEntry('# 20991231-999\n\n日期：2099-12-31\n\n只有正文\n', { file: 'x.md' });
  assert.equal(e.type, null);
  assert.equal(e.source, null);
  assert.equal(e.why, null);
  assert.equal(e.title, '20991231-999');
  assert.equal(e.body, '只有正文');
  assert.notEqual(e.source, '');
  // 空值也归 null
  const e2 = parseEntry('# 20991231-998\n日期：\n来源：   \n标签：\n为什么记：\n', {});
  assert.equal(e2.date, null);
  assert.equal(e2.source, null);
  assert.equal(e2.type, null);
  assert.equal(e2.why, null);
});

// 6) 索引里有但磁盘没有的能被发现
test('6 索引有、磁盘没有', () => {
  const root = makeFixture({
    indexLines: [
      '- 2026-01-01 20260101-001 | 有文件 | 事实 | w',
      '- 2026-01-02 20260102-001 | 没文件 | 事实 | w',
    ],
    files: {
      '20260101-001.md': '# 20260101-001\n日期：2026-01-01\n来源：s\n标签：事实\n为什么记：w\n\n正文\n',
    },
  });
  const r = verify(root);
  assert.deepEqual(r.indexOnly.map((x) => x.id), ['20260102-001']);
  assert.equal(r.diskOnly.length, 0);
});

// 7) 磁盘有但索引没有的能被发现
test('7 磁盘有、索引没有', () => {
  const root = makeFixture({
    indexLines: ['- 2026-01-01 20260101-001 | 有索引 | 事实 | w'],
    files: {
      '20260101-001.md': '# 20260101-001\n日期：2026-01-01\n来源：s\n标签：事实\n为什么记：w\n\n正文\n',
      '20260103-001.md': '# 20260103-001\n日期：2026-01-03\n来源：s\n标签：事实\n为什么记：w\n\n孤儿正文\n',
    },
  });
  const r = verify(root);
  assert.deepEqual(r.diskOnly.map((x) => x.id), ['20260103-001']);
  assert.equal(r.indexOnly.length, 0);
});

// 8) 哈希算出来是 64 位十六进制
test('8 SHA256 为 64 位十六进制', () => {
  const h = sha256(Buffer.from('hello'));
  assert.equal(h.length, 64);
  assert.match(h, /^[0-9a-f]{64}$/);
  const r = verify(SAMPLE);
  assert.ok(r.hashes.files.length > 0);
  for (const f of r.hashes.files) assert.match(f.sha256, /^[0-9a-f]{64}$/);
  for (const l of r.hashes.index.lines) assert.match(l.sha256, /^[0-9a-f]{64}$/);
});

// 附加：五字段缺失检查真能报出来
test('附加 缺字段能被 verify 报出', () => {
  const root = makeFixture({
    indexLines: ['- 2026-01-01 20260101-001 | 缺字段 | 事实 | w'],
    files: {
      '20260101-001.md': '# 20260101-001\n日期：2026-01-01\n\n只有正文\n',
    },
  });
  const r = verify(root);
  assert.equal(r.missingFields.length, 1);
  assert.deepEqual(r.missingFields[0].missing.sort(), ['为什么记', '来源', '类型'].sort());
});

// 附加：ID 重复能被报出（索引 + 磁盘）
test('附加 ID 重复能被报出', () => {
  const root = makeFixture({
    indexLines: [
      '- 2026-01-01 20260101-001 | 第一次 | 事实 | w',
      '- 2026-01-01 20260101-001 | 第二次 | 事实 | w',
    ],
    files: {
      '20260101-001.md': '# 20260101-001\n日期：2026-01-01\n来源：s\n标签：事实\n为什么记：w\n\n正文\n',
      'sub/20260101-001.md': '# 20260101-001\n日期：2026-01-01\n来源：s\n标签：事实\n为什么记：w\n\n重复正文\n',
    },
  });
  const r = verify(root);
  assert.equal(r.duplicates.index.length, 1);
  assert.equal(r.duplicates.disk.length, 1);
  assert.equal(r.duplicates.index[0].count, 2);
  assert.equal(r.duplicates.disk[0].count, 2);
});

// 附加：index 解析与畸形行
test('附加 index 行解析与畸形行识别', () => {
  const { items, malformed } = parseIndex(
    ['- 2026-01-01 20260101-001 | 一句话 | 事实 | 为什么', '- 这行不是标准格式'].join('\n')
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].oneLine, '一句话');
  assert.equal(malformed.length, 1);
});
