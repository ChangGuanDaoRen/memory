// write-entry.test.mjs — 条目+索引成对写入、pending 补记、垃圾清理
// 全部在系统临时目录建靶库，绝不碰真实记忆库。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { sha256, enginePaths, writeJsonAtomic, txnPath, hashOfFile } from '../src/writer.mjs';
import { writeMemoryEntry, indexHashOf } from '../src/write-entry.mjs';
import { selfcheck } from '../src/selfcheck.mjs';
import { parseIndex } from '../src/parse.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRITE_ENTRY_URL = pathToFileURL(path.join(HERE, '..', 'src', 'write-entry.mjs')).href;

const DAY = 86_400_000;

// ---------------------------------------------------------------- 靶库

function entryText(id, body = '正文内容', date = '2026-01-01') {
  return [
    `# ${id}`,
    '',
    `日期：${date}`,
    '来源：[测试 2026-01-01]',
    '标签：事实',
    '类型：事实',
    '为什么记：成对写入测试用',
    '',
    body,
    '',
  ].join('\n');
}

function indexLine(id, date = '2026-01-01', one = '测试条目') {
  return `- ${date} ${id} | ${one} | 事实 | 成对写入测试用`;
}

function makeLib(ids = ['20260101-001', '20260101-002']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-entry-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  const lines = ids.map((id) => {
    fs.writeFileSync(path.join(root, 'entries', `${id}.md`), entryText(id), 'utf8');
    return indexLine(id);
  });
  fs.writeFileSync(path.join(root, 'index.md'), `# INDEX\n\n${lines.join('\n')}\n`, 'utf8');
  return root;
}

const readText = (f) => fs.readFileSync(f, 'utf8');
const indexText = (root) => readText(path.join(root, 'index.md'));
const pendingFile = (root) => path.join(enginePaths(root).engineDir, 'pending-index.jsonl');
const resolvedFile = (root) => path.join(enginePaths(root).engineDir, 'pending-index.resolved.jsonl');

function pendingLines(root) {
  const f = pendingFile(root);
  if (!fs.existsSync(f)) return [];
  return readText(f).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

function changeRecords(root) {
  const dir = enginePaths(root).changesDir;
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    for (const line of readText(path.join(dir, name)).split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

function writeNew(root, id = '20260101-003', body = '新条目正文', oneLine = '新条目一句话') {
  return writeMemoryEntry({
    rootDir: root,
    entry: { content: entryText(id, body), oneLine, type: '事实', why: '成对写入测试用' },
  });
}

// ---------------------------------------------------------------- 1 正常写

test('1 正常写：条目 + 索引都更新，返回 committed', () => {
  const root = makeLib();
  const res = writeNew(root);

  assert.equal(res.ok, true);
  assert.equal(res.indexStatus, 'committed');
  assert.equal(res.entryId, '20260101-003');
  assert.equal(res.entryHash, sha256(entryText('20260101-003', '新条目正文')));
  assert.equal(readText(path.join(root, 'entries/20260101-003.md')), entryText('20260101-003', '新条目正文'));

  assert.equal(res.indexHash, hashOfFile(root, 'index.md'));
  const parsed = parseIndex(indexText(root));
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0].id, '20260101-003');
  assert.equal(parsed.items[0].oneLine, '新条目一句话');

  const recs = changeRecords(root);
  assert.deepEqual(recs.map((r) => r.target).sort(), ['entries/20260101-003.md', 'index.md']);

  const sc = selfcheck({ root });
  assert.equal(sc.status, 'OK', sc.reasons.join('; '));
  assert.equal(sc.verify.healthy, true);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
});

// ---------------------------------------------------------------- 2 索引失败 → pending

test('2 索引写失败：条目保留，返回 pending，pending-index.jsonl 有一条', () => {
  const root = makeLib();
  const indexBefore = indexText(root);

  const res = writeMemoryEntry({
    rootDir: root,
    entry: { content: entryText('20260101-003', '索引会失败'), oneLine: '失败条目', type: '事实', why: '测试' },
    hooks: { indexWrite: () => { throw new Error('模拟索引写失败'); } },
  });

  assert.equal(res.ok, true);
  assert.equal(res.indexStatus, 'pending');
  assert.equal(res.indexHash, null);
  assert.equal(res.pendingRecorded, true);
  assert.equal(res.error.message, '模拟索引写失败');

  assert.equal(readText(path.join(root, 'entries/20260101-003.md')), entryText('20260101-003', '索引会失败'));
  assert.equal(indexText(root), indexBefore, '索引不应被改动');

  const lines = pendingLines(root);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].entryId, '20260101-003');
  assert.equal(lines[0].entryPath, 'entries/20260101-003.md');
  assert.equal(lines[0].entryHash, res.entryHash);
  assert.ok(Number.isFinite(Date.parse(lines[0].at)));
  assert.match(lines[0].reason, /模拟索引写失败/);
  assert.equal(lines[0].indexLine, '- 2026-01-01 20260101-003 | 失败条目 | 事实 | 测试');
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
});

// ---------------------------------------------------------------- 3 selfcheck 补记

test('3 之后跑 selfcheck：索引补上，pending 变 resolved', () => {
  const root = makeLib();
  writeMemoryEntry({
    rootDir: root,
    entry: { content: entryText('20260101-003', '等自检来补'), oneLine: '待补条目', type: '事实', why: '测试' },
    hooks: { indexWrite: () => { throw new Error('模拟索引写失败'); } },
  });

  const sc = selfcheck({ root });

  assert.equal(sc.cleanup.pendingIndex.processed, 1);
  assert.equal(sc.cleanup.pendingIndex.resolved.length, 1);
  assert.equal(sc.cleanup.pendingIndex.resolved[0].action, 'index-line-added');
  assert.equal(sc.cleanup.pendingIndex.orphans.length, 0);
  assert.equal(sc.status, 'OK', sc.reasons.join('; '));
  assert.equal(sc.verify.healthy, true);

  const parsed = parseIndex(indexText(root));
  assert.equal(parsed.items.length, 3);
  const added = parsed.items.find((it) => it.id === '20260101-003');
  assert.ok(added);
  assert.equal(added.oneLine, '待补条目', '补记要用登记时的索引行，不是 id');

  assert.equal(pendingLines(root).length, 0, '主文件只留未解决');
  const resolved = readText(resolvedFile(root)).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(resolved.length, 1);
  assert.ok(Number.isFinite(Date.parse(resolved[0].resolvedAt)));
});

// ---------------------------------------------------------------- 4 expectedIndexHash

test('4 expectedIndexHash 不符：抛 CONFLICT，条目文件不存在', () => {
  const root = makeLib();
  const indexBefore = indexText(root);

  assert.throws(
    () => writeMemoryEntry({
      rootDir: root,
      entry: { content: entryText('20260101-003'), oneLine: '不该写' },
      expectedIndexHash: 'f'.repeat(64),
    }),
    (err) => {
      assert.equal(err.code, 'CONFLICT');
      assert.equal(err.details.entryNotWritten, true);
      assert.equal(err.details.currentIndexHash, sha256(indexBefore));
      return true;
    },
  );

  assert.equal(fs.existsSync(path.join(root, 'entries/20260101-003.md')), false);
  assert.equal(indexText(root), indexBefore);
  assert.deepEqual(pendingLines(root), []);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
});

// ---------------------------------------------------------------- 5 tmp 清理

test('5 陈年 .tmp-* 被清掉（>24h），新文件保留', () => {
  const root = makeLib();
  const p = enginePaths(root);
  fs.mkdirSync(p.engineDir, { recursive: true });
  const old = new Date(Date.now() - 25 * 3600 * 1000);
  const fresh = new Date(Date.now() - 1 * 3600 * 1000);

  const eOld = path.join(p.engineDir, '.tmp-old-engine');
  const eNew = path.join(p.engineDir, '.tmp-new-engine');
  const dOld = path.join(root, 'entries', '.tmp-old-entries');
  const dNew = path.join(root, 'entries', '.tmp-new-entries');
  for (const f of [eOld, eNew, dOld, dNew]) fs.writeFileSync(f, 'x', 'utf8');
  fs.utimesSync(eOld, old, old);
  fs.utimesSync(eNew, fresh, fresh);
  fs.utimesSync(dOld, old, old);
  fs.utimesSync(dNew, fresh, fresh);

  const sc = selfcheck({ root });

  assert.equal(fs.existsSync(eOld), false);
  assert.equal(fs.existsSync(dOld), false);
  assert.equal(fs.existsSync(eNew), true);
  assert.equal(fs.existsSync(dNew), true);
  assert.equal(sc.cleanup.tmp.deleted.length, 2);
  assert.ok(sc.cleanup.tmp.deleted.some((d) => d.path.includes('.tmp-old-engine')));
  assert.ok(sc.cleanup.tmp.deleted.some((d) => d.path.includes('.tmp-old-entries')));
  assert.equal(sc.cleanup.tmp.kept.length, 2);
  assert.equal(sc.status, 'OK');
});

// ---------------------------------------------------------------- 6 versions 保留期

test('6 versions：每组只留最近 10 个，30 天以上的删掉，并写 purge 账本', () => {
  const root = makeLib();
  const p = enginePaths(root);
  fs.mkdirSync(p.versionsDir, { recursive: true });
  fs.mkdirSync(p.txnDir, { recursive: true });

  const targetA = 'entries/20260101-001.md';
  const targetB = 'entries/20260101-002.md';
  const makeVersion = (id, target, ageMs) => {
    const vf = path.join(p.versionsDir, `${id}.before`);
    fs.writeFileSync(vf, 'old', 'utf8');
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(vf, t, t);
    writeJsonAtomic(txnPath(root, id), {
      txnId: id, op: 'update', target, state: 'committed',
      startedAt: new Date().toISOString(), beforeHash: 'a', afterHash: 'b',
    });
  };

  for (let i = 0; i < 12; i++) makeVersion(`20260101T0000${String(i).padStart(2, '0')}-1-aaaa0${i}`, targetA, (i + 1) * 60_000);
  makeVersion('20260101T000000-2-bbbbb1', targetB, 40 * DAY);

  const sc = selfcheck({ root });
  const remaining = fs.readdirSync(p.versionsDir).filter((n) => n.endsWith('.before'));

  assert.equal(remaining.length, 10, 'A 组留 10；B 组 40 天全删');
  assert.ok(remaining.every((n) => !n.includes('bbbbb1')));
  assert.equal(sc.cleanup.versions.groups, 2);
  assert.equal(sc.cleanup.versions.deleted.length, 3);
  assert.deepEqual(sc.cleanup.versions.deleted.map((d) => d.reason).sort(), ['age', 'keep-limit', 'keep-limit']);

  assert.ok(sc.cleanup.versions.manifestPath);
  const manifest = JSON.parse(readText(sc.cleanup.versions.manifestPath));
  assert.equal(manifest.keepPerTarget, 10);
  assert.equal(manifest.deleted.length, 3);
  assert.equal(sc.status, 'OK');
});

// ---------------------------------------------------------------- 7 孤儿

test('7 条目被手工删掉：pending 标 orphan，索引没被动', () => {
  const root = makeLib();
  writeMemoryEntry({
    rootDir: root,
    entry: { content: entryText('20260101-003', '会被删掉'), oneLine: '孤儿条目', type: '事实', why: '测试' },
    hooks: { indexWrite: () => { throw new Error('模拟索引写失败'); } },
  });
  fs.rmSync(path.join(root, 'entries/20260101-003.md'));
  const indexBefore = indexText(root);
  const indexHashBefore = sha256(indexBefore);

  const sc = selfcheck({ root });

  assert.equal(sc.cleanup.pendingIndex.orphans.length, 1);
  assert.equal(sc.cleanup.pendingIndex.orphans[0].entryId, '20260101-003');
  assert.match(sc.cleanup.pendingIndex.orphans[0].reason, /不存在/);
  assert.equal(sc.status, 'DEGRADED');
  assert.ok(sc.reasons.some((s) => s.includes('20260101-003')));

  assert.equal(sha256(indexText(root)), indexHashBefore, '索引不得被改动');
  assert.equal(parseIndex(indexText(root)).items.length, 2);

  const lines = pendingLines(root);
  assert.equal(lines.length, 1, '未解决的行留在主文件');
  assert.match(lines[0].orphanReason, /不存在/);
  assert.ok(Number.isFinite(Date.parse(lines[0].orphanAt)));
  assert.equal(fs.existsSync(resolvedFile(root)), false);
});

// ---------------------------------------------------------------- 8 单次锁

test('8 只拿一次锁：并发两次调用，一次成功一次立刻失败', () => {
  const root = makeLib();
  const script = path.join(root, 'entry-child.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { writeMemoryEntry } from ${JSON.stringify(WRITE_ENTRY_URL)};
const [root, contentFile] = process.argv.slice(2);
const content = fs.readFileSync(contentFile, 'utf8');
const t0 = Date.now();
try {
  const r = writeMemoryEntry({ rootDir: root, entry: { content, oneLine: '并发条目', type: '事实', why: '测试' } });
  console.log(JSON.stringify({ ok: true, indexStatus: r.indexStatus, ms: Date.now() - t0 }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code, message: e.message, ms: Date.now() - t0 }));
}
`, 'utf8');

  const contentFile = path.join(root, 'entry-content.txt');
  fs.writeFileSync(contentFile, entryText('20260101-003', '并发写入'), 'utf8');

  const t0 = Date.now();
  const rA = spawnSync(process.execPath, [script, root, contentFile], { encoding: 'utf8' });
  const rB = spawnSync(process.execPath, [script, root, contentFile], { encoding: 'utf8' });
  const wall = Date.now() - t0;
  const a = JSON.parse(rA.stdout.trim());
  const b = JSON.parse(rB.stdout.trim());

  assert.equal([a, b].filter((x) => x.ok).length, 1, `应恰好一个成功：${rA.stdout} | ${rB.stdout}`);
  const failed = [a, b].find((x) => !x.ok);
  assert.ok(['LOCK_BUSY', 'CONFLICT'].includes(failed.code), `失败应是 LOCK_BUSY/CONFLICT，实际 ${failed.code}`);
  assert.ok(wall < 5000, `不应死等，实际 ${wall}ms`);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);

  const items = parseIndex(indexText(root)).items;
  assert.equal(items.filter((it) => it.id === '20260101-003').length, 1, '索引里只能有一行');
});

// ---------------------------------------------------------------- 9 幂等

test('9 补记幂等：selfcheck 跑两次，不重复补索引行', () => {
  const root = makeLib();
  writeMemoryEntry({
    rootDir: root,
    entry: { content: entryText('20260101-003', '幂等'), oneLine: '幂等条目', type: '事实', why: '测试' },
    hooks: { indexWrite: () => { throw new Error('模拟索引写失败'); } },
  });

  const first = selfcheck({ root });
  assert.equal(first.cleanup.pendingIndex.resolved.length, 1);
  const hashAfterFirst = sha256(indexText(root));

  const second = selfcheck({ root });
  assert.equal(second.cleanup.pendingIndex.processed, 0);
  assert.equal(sha256(indexText(root)), hashAfterFirst);
  assert.equal(parseIndex(indexText(root)).items.filter((it) => it.id === '20260101-003').length, 1);
  assert.equal(second.status, 'OK');
});

// ---------------------------------------------------------------- 10 hash 不符

test('10 条目 hash 与记录不符：标 orphan，不动索引', () => {
  const root = makeLib();
  writeMemoryEntry({
    rootDir: root,
    entry: { content: entryText('20260101-003', '原始内容'), oneLine: '改过条目', type: '事实', why: '测试' },
    hooks: { indexWrite: () => { throw new Error('模拟索引写失败'); } },
  });
  const entryAbs = path.join(root, 'entries/20260101-003.md');
  fs.writeFileSync(entryAbs, entryText('20260101-003', '被外部改过'), 'utf8');
  const indexBefore = sha256(indexText(root));

  const sc = selfcheck({ root });

  assert.equal(sc.cleanup.pendingIndex.orphans.length, 1);
  assert.match(sc.cleanup.pendingIndex.orphans[0].reason, /hash 不符/);
  assert.equal(sha256(indexText(root)), indexBefore);
  assert.equal(sc.status, 'DEGRADED');
  assert.equal(pendingLines(root).length, 1);
});
