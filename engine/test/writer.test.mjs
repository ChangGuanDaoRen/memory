// writer.test.mjs — 写入器 / 自检的行为测试（node:test）
// 全部在系统临时目录里建靶库，绝不碰真实记忆库。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import {
  writeFile, acquireLock, releaseLock, readLock, touchLock, sha256,
  enginePaths, hashOfFile, listTxns, readTxn, txnPath, writeJsonAtomic,
  WriterError,
} from '../src/writer.mjs';
import { selfcheck } from '../src/selfcheck.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WRITER_URL = pathToFileURL(path.join(HERE, '..', 'src', 'writer.mjs')).href;

// ---------------------------------------------------------------- 靶库

function entryText(id, body = '正文内容', date = '2026-01-01') {
  return [
    `# ${id}`,
    '',
    `日期：${date}`,
    '来源：[测试 2026-01-01]',
    '标签：事实',
    '类型：事实',
    '为什么记：写入器测试用',
    '',
    body,
    '',
  ].join('\n');
}

function indexLine(id, date = '2026-01-01', one = '测试条目') {
  return `- ${date} ${id} | ${one} | 事实 | 写入器测试用`;
}

function makeLib(ids = ['20260101-001', '20260101-002']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-engine-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  const lines = ids.map((id) => {
    fs.writeFileSync(path.join(root, 'entries', `${id}.md`), entryText(id), 'utf8');
    return indexLine(id);
  });
  fs.writeFileSync(path.join(root, 'index.md'), `# INDEX\n\n${lines.join('\n')}\n`, 'utf8');
  return root;
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function changesRecords(root) {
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

function tmpFilesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.startsWith('.tmp-'));
}

// ---------------------------------------------------------------- 1 新建

test('1 写一条新记忆：文件在、内容对、changes 有一条', () => {
  const root = makeLib();
  const target = 'entries/20260101-003.md';
  const content = entryText('20260101-003', '新写的正文');
  const res = writeFile({ root, target, content });

  assert.equal(res.ok, true);
  assert.equal(res.op, 'create');
  assert.equal(res.beforeHash, null);
  assert.equal(res.afterHash, sha256(content));
  assert.equal(readText(path.join(root, target)), content);

  const recs = changesRecords(root);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].target, target);
  assert.equal(recs[0].afterHash, sha256(content));
  assert.equal(recs[0].beforeHash, null);
  assert.equal(recs[0].op, 'create');

  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
  assert.deepEqual(tmpFilesIn(path.join(root, 'entries')), []);
});

// ---------------------------------------------------------------- 2 更新

test('2 更新已有记忆：内容变了，旧 hash 进 changes', () => {
  const root = makeLib();
  const target = 'entries/20260101-001.md';
  const abs = path.join(root, target);
  const old = readText(abs);
  const oldHash = sha256(old);
  const next = entryText('20260101-001', '改过的正文');

  const res = writeFile({ root, target, content: next, expectedHash: oldHash });

  assert.equal(res.ok, true);
  assert.equal(res.op, 'update');
  assert.equal(res.beforeHash, oldHash);
  assert.equal(readText(abs), next);

  const recs = changesRecords(root);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].beforeHash, oldHash);
  assert.equal(recs[0].afterHash, sha256(next));
  assert.ok(recs[0].target === target);

  // 旧版本内容可从 changes 记录的 beforePath 读回来
  assert.equal(recs[0].beforeBytes, Buffer.byteLength(old));
  assert.match(recs[0].beforePath, /^\.engine\/versions\/.+\.before$/);
  assert.equal(readText(path.join(root, recs[0].beforePath)), old);
});

// ---------------------------------------------------------------- 3 冲突

test('3 expectedHash 不匹配 → CONFLICT，文件内容没变', () => {
  const root = makeLib();
  const target = 'entries/20260101-001.md';
  const abs = path.join(root, target);
  const before = readText(abs);

  assert.throws(() => writeFile({ root, target, content: entryText('20260101-001', '不该写进去'), expectedHash: 'f'.repeat(64) }), (err) => {
    assert.ok(err instanceof WriterError);
    assert.equal(err.code, 'CONFLICT');
    assert.equal(err.details.currentHash, sha256(before));
    assert.equal(err.details.expectedHash, 'f'.repeat(64));
    return true;
  });

  assert.equal(readText(abs), before);
  assert.equal(changesRecords(root).length, 0);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
  assert.deepEqual(tmpFilesIn(path.join(root, 'entries')), []);
});

// ---------------------------------------------------------------- 4 两进程抢锁

test('4 两个进程同时抢锁：第二个立刻失败，不是等死', () => {
  const root = makeLib();
  const handle = acquireLock(root, { reason: 'main', autoHeartbeat: false });
  try {
    const script = path.join(root, 'lock-child.mjs');
    fs.writeFileSync(script, `
import { acquireLock } from ${JSON.stringify(WRITER_URL)};
const root = process.argv[2];
const t0 = Date.now();
try {
  const l = acquireLock(root, { reason: 'child', autoHeartbeat: false });
  console.log(JSON.stringify({ ok: true, owner: l.owner, ms: Date.now() - t0 }));
  l.release();
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code, owner: e.details?.owner ?? null, ms: Date.now() - t0 }));
}
`, 'utf8');

    const t0 = Date.now();
    const out = JSON.parse(execFileSync(process.execPath, [script, root], { encoding: 'utf8' }).trim());
    const wall = Date.now() - t0;

    assert.equal(out.ok, false);
    assert.equal(out.code, 'LOCK_BUSY');
    assert.equal(out.owner.pid, process.pid);
    assert.ok(wall < 5000, `第二个进程应立即失败，实际 ${wall}ms`);
  } finally {
    handle.release();
  }
});

// ---------------------------------------------------------------- 5 owner.json

test('5 锁的 owner.json 内容正确', () => {
  const root = makeLib();
  const handle = acquireLock(root, { reason: 'unit-test', autoHeartbeat: false });
  const ownerFile = enginePaths(root).ownerFile;
  const owner = JSON.parse(readText(ownerFile));

  assert.equal(owner.pid, process.pid);
  assert.equal(typeof owner.host, 'string');
  assert.ok(owner.host.length > 0);
  assert.equal(owner.reason, 'unit-test');
  assert.ok(Number.isFinite(Date.parse(owner.startedAt)), 'startedAt 应是 ISO 时间');
  assert.ok(Number.isFinite(Date.parse(owner.heartbeatAt)), 'heartbeatAt 应是 ISO 时间');
  assert.deepEqual(Object.keys(owner).sort(), ['heartbeatAt', 'host', 'pid', 'reason', 'startedAt']);

  handle.release();
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
});

// ---------------------------------------------------------------- 6 心跳

test('6 心跳续租生效（时间推进 30s 后不再算遗留）', () => {
  const root = makeLib();
  const t0 = Date.now();
  const handle = acquireLock(root, { reason: 'hb', now: () => t0, autoHeartbeat: false });
  const startedAt = handle.owner.startedAt;

  // 手动推进 30 秒续租
  const next = touchLock(root, { now: () => t0 + 30_000, pid: process.pid });
  assert.equal(next.heartbeatAt, new Date(t0 + 30_000).toISOString());
  assert.equal(next.startedAt, startedAt);

  // 默认阈值 120s：30s 未过期
  const info = readLock(root, { now: t0 + 30_000 });
  assert.equal(info.stale, false);
  assert.equal(info.ageMs, 0);
  assert.equal(info.owner.startedAt, startedAt);

  handle.release();
});

// ---------------------------------------------------------------- 7 遗留锁回收

test('7 遗留锁（心跳超 120 秒）能回收并记录', () => {
  const root = makeLib();
  const { lockDir, ownerFile } = enginePaths(root);
  fs.mkdirSync(lockDir, { recursive: true });
  const old = {
    pid: 999999,
    host: 'ghost-host',
    startedAt: new Date(Date.now() - 600_000).toISOString(),
    heartbeatAt: new Date(Date.now() - 130_000).toISOString(),
    reason: 'crashed-writer',
  };
  writeJsonAtomic(ownerFile, old);

  const info = readLock(root);
  assert.equal(info.present, true);
  assert.equal(info.stale, true);

  const handle = acquireLock(root, { reason: 'reclaimer', autoHeartbeat: false });
  assert.equal(handle.owner.reason, 'reclaimer');
  handle.release();

  const logFile = path.join(enginePaths(root).logDir, 'lock-events.jsonl');
  const events = readText(logFile).trim().split('\n').map((l) => JSON.parse(l));
  const reclaim = events.find((e) => e.event === 'stale-lock-reclaimed');
  assert.ok(reclaim, '应记录回收事件');
  assert.equal(reclaim.oldOwner.pid, 999999);
  assert.equal(reclaim.oldOwner.reason, 'crashed-writer');
});

// ---------------------------------------------------------------- 8 活动锁不被抢

test('8 活动锁不被抢：抛 LOCK_BUSY 且原 owner 不变', () => {
  const root = makeLib();
  const { lockDir, ownerFile } = enginePaths(root);
  fs.mkdirSync(lockDir, { recursive: true });
  const live = {
    pid: 424242,
    host: 'live-host',
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    reason: 'live-writer',
  };
  writeJsonAtomic(ownerFile, live);

  assert.throws(() => acquireLock(root, { reason: 'intruder', autoHeartbeat: false }), (err) => {
    assert.equal(err.code, 'LOCK_BUSY');
    assert.equal(err.details.owner.pid, 424242);
    return true;
  });

  assert.equal(fs.existsSync(lockDir), true);
  const still = JSON.parse(readText(ownerFile));
  assert.equal(still.pid, 424242);
  assert.equal(still.reason, 'live-writer');

  fs.rmSync(lockDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 9 rename 前失败

test('9 rename 前抛错：临时文件清理、锁释放、目标文件没变', () => {
  const root = makeLib();
  const target = 'entries/20260101-001.md';
  const abs = path.join(root, target);
  const before = readText(abs);

  assert.throws(
    () => writeFile({
      root, target, content: entryText('20260101-001', '不该落盘'),
      hooks: { beforeRename: () => { throw new Error('boom-before-rename'); } },
    }),
    /boom-before-rename/,
  );

  assert.equal(readText(abs), before);
  assert.deepEqual(tmpFilesIn(path.join(root, 'entries')), []);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
  assert.equal(changesRecords(root).length, 0);

  const txn = listTxns(root).find((t) => t.target === target);
  assert.ok(txn, '应有事务记录');
  assert.equal(txn.state, 'aborted');
});

// ---------------------------------------------------------------- 10 pending → committed

test('10 pending 事务：重启自检识别 hash 后补记 committed', () => {
  const root = makeLib();
  const target = 'entries/20260101-001.md';
  const abs = path.join(root, target);
  const next = entryText('20260101-001', '崩溃前已经 rename 成功');

  assert.throws(
    () => writeFile({ root, target, content: next, simulateCrashAt: 'afterRename' }),
    (err) => { assert.equal(err.code, 'SIMULATED_CRASH'); return true; },
  );

  assert.equal(readText(abs), next);
  const txns = listTxns(root);
  assert.equal(txns.length, 1);
  assert.equal(txns[0].state, 'pending');
  assert.equal(fs.existsSync(enginePaths(root).lockDir), true, '崩溃应留下锁');

  // 模拟重启：锁心跳放旧
  const ownerFile = enginePaths(root).ownerFile;
  const owner = JSON.parse(readText(ownerFile));
  owner.heartbeatAt = new Date(Date.now() - 130_000).toISOString();
  writeJsonAtomic(ownerFile, owner);

  const r = selfcheck({ root });
  assert.equal(r.txn.pending, 1);
  assert.equal(r.txn.committed, 1);
  assert.equal(r.txn.quarantined, 0);
  assert.equal(r.lock.reclaimed, true);
  assert.equal(readTxn(root, txns[0].txnId).state, 'committed');
  assert.equal(r.status, 'OK', r.reasons.join('; '));
  assert.ok(fs.existsSync(r.detailsPath));
});

// ---------------------------------------------------------------- 11 quarantine

test('11 pending 且目标 hash 两者都不等 → 隔离，不覆盖', () => {
  const root = makeLib();
  const target = 'entries/20260101-002.md';
  const abs = path.join(root, target);

  // 造一个 pending 事务：before=A / after=B，但磁盘上是 C
  const A = entryText('20260101-002', 'A 版本');
  const B = entryText('20260101-002', 'B 版本');
  const C = entryText('20260101-002', 'C 版本（外部改过）');
  fs.writeFileSync(abs, C, 'utf8');

  const txnId = '20260101T000000000-999-deadbe';
  const payloadPath = path.join(enginePaths(root).txnDir, `${txnId}.payload`);
  fs.mkdirSync(path.dirname(payloadPath), { recursive: true });
  fs.writeFileSync(payloadPath, B, 'utf8');
  writeJsonAtomic(txnPath(root, txnId), {
    txnId,
    op: 'update',
    target,
    targetAbs: abs,
    beforeHash: sha256(A),
    afterHash: sha256(B),
    payloadPath: `txn/${txnId}.payload`,
    state: 'pending',
    startedAt: new Date().toISOString(),
    pid: 999,
    host: 'ghost',
  });

  const r = selfcheck({ root });
  assert.equal(r.status, 'BROKEN');
  assert.equal(r.txn.quarantined, 1);
  assert.equal(readTxn(root, txnId).state, 'quarantined');

  // 原位置不再有文件，且没有被覆盖成 B
  assert.equal(fs.existsSync(abs), false);
  const qdir = path.join(enginePaths(root).quarantineDir, txnId);
  const qfile = path.join(qdir, 'entries', '20260101-002.md');
  assert.equal(readText(qfile), C);
  const manifest = JSON.parse(readText(path.join(qdir, 'quarantine.json')));
  assert.equal(manifest.observedHash, sha256(C));
  assert.equal(manifest.moved, true);
  assert.ok(r.reasons.some((s) => s.includes('禁止自动覆盖')));
});

// ---------------------------------------------------------------- 12 读回校验失败

test('12 写后重读校验失败 → 报错（并回滚），不许报成功', () => {
  const root = makeLib();
  const target = 'entries/20260101-001.md';
  const abs = path.join(root, target);
  const original = readText(abs);
  const originalHash = sha256(original);

  assert.throws(
    () => writeFile({
      root, target, content: entryText('20260101-001', '想写进去但校验失败'),
      expectedHash: originalHash,
      hooks: { beforeReadback: () => fs.writeFileSync(abs, 'TAMPERED-BY-TEST', 'utf8') },
    }),
    (err) => {
      assert.equal(err.code, 'VERIFY_FAILED');
      assert.equal(err.details.rolledBack, true);
      return true;
    },
  );

  assert.equal(readText(abs), original, '失败必须回滚到写入前内容');
  assert.equal(changesRecords(root).length, 0);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
  const txn = listTxns(root).find((t) => t.target === target);
  assert.equal(txn.state, 'aborted');
});

// ---------------------------------------------------------------- 13 changes 日志

test('13 changes 日志：一天一个文件、一行一条 JSON、字段齐全', () => {
  const root = makeLib();
  const target = 'entries/20260101-003.md';
  writeFile({ root, target, content: entryText('20260101-003', 'v1') });
  writeFile({ root, target, content: entryText('20260101-003', 'v2'), expectedHash: sha256(entryText('20260101-003', 'v1')) });
  writeFile({ root, target, content: entryText('20260101-003', 'v3'), expectedHash: sha256(entryText('20260101-003', 'v2')) });

  const dir = enginePaths(root).changesDir;
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{8}\.jsonl$/);

  const raw = readText(path.join(dir, files[0]));
  const lines = raw.split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 3);
  const recs = lines.map((l) => JSON.parse(l));
  assert.deepEqual(recs.map((r) => r.op), ['create', 'update', 'update']);
  for (const r of recs) {
    assert.ok(Number.isFinite(Date.parse(r.ts)));
    assert.equal(r.target, target);
    assert.equal(typeof r.txnId, 'string');
    assert.match(r.afterHash, /^[0-9a-f]{64}$/);
    assert.equal(r.pid, process.pid);
  }
  assert.equal(recs[0].beforePath, null);
  assert.equal(readText(path.join(root, recs[1].beforePath)), entryText('20260101-003', 'v1'));
  assert.equal(readText(path.join(root, recs[2].beforePath)), entryText('20260101-003', 'v2'));
  assert.equal(recs[2].afterHash, sha256(readText(path.join(root, target))));
});

// ---------------------------------------------------------------- 14 并发写

test('14 并发写同一文件：串行成功、无内容损坏', () => {
  const root = makeLib();
  const target = 'entries/20260101-003.md';
  const payloadA = entryText('20260101-003', '并发 A 的完整内容');
  const payloadB = entryText('20260101-003', '并发 B 的完整内容');
  const fileA = path.join(root, 'payload-a.txt');
  const fileB = path.join(root, 'payload-b.txt');
  fs.writeFileSync(fileA, payloadA, 'utf8');
  fs.writeFileSync(fileB, payloadB, 'utf8');

  const script = path.join(root, 'write-child.mjs');
  fs.writeFileSync(script, `
import fs from 'node:fs';
import { writeFile } from ${JSON.stringify(WRITER_URL)};
const [root, target, payloadFile] = process.argv.slice(2);
const content = fs.readFileSync(payloadFile, 'utf8');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let last = null;
for (let i = 0; i < 400; i++) {
  try {
    const r = writeFile({ root, target, content });
    console.log(JSON.stringify({ ok: true, afterHash: r.afterHash, txnId: r.txnId }));
    process.exit(0);
  } catch (e) {
    last = e.code;
    if (e.code !== 'LOCK_BUSY') {
      console.log(JSON.stringify({ ok: false, code: e.code, message: e.message }));
      process.exit(0);
    }
    sleep(10);
  }
}
console.log(JSON.stringify({ ok: false, code: 'TIMEOUT', last }));
`, 'utf8');

  const rA = spawnSync(process.execPath, [script, root, target, fileA], { encoding: 'utf8' });
  const rB = spawnSync(process.execPath, [script, root, target, fileB], { encoding: 'utf8' });
  const outA = JSON.parse(rA.stdout.trim());
  const outB = JSON.parse(rB.stdout.trim());

  assert.equal(outA.ok, true, `A 失败：${rA.stdout}${rA.stderr}`);
  assert.equal(outB.ok, true, `B 失败：${rB.stdout}${rB.stderr}`);

  const finalText = readText(path.join(root, target));
  const finalHash = sha256(finalText);
  assert.ok(finalText === payloadA || finalText === payloadB, '文件必须是某次完整写入，不能是混合内容');
  assert.ok([outA.afterHash, outB.afterHash].includes(finalHash));

  const recs = changesRecords(root);
  assert.equal(recs.length, 2);
  assert.ok([outA.txnId, outB.txnId].every((id) => recs.some((r) => r.txnId === id)));
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
  assert.deepEqual(tmpFilesIn(path.join(root, 'entries')), []);
});

// ---------------------------------------------------------------- 15 越界拒写

test('15 越界路径拒写：root 外与 .engine 内都拒绝', () => {
  const root = makeLib();
  assert.throws(() => writeFile({ root, target: '../../evil.md', content: 'x' }), (e) => e.code === 'OUTSIDE_ROOT');
  assert.throws(() => writeFile({ root, target: '.engine/evil.md', content: 'x' }), (e) => e.code === 'RESERVED_PATH');
  assert.equal(fs.existsSync(path.join(path.dirname(root), 'evil.md')), false);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
});

// ---------------------------------------------------------------- 16 expectedHash 语义

test('16 expectedHash：null 只允许“文件不存在”', () => {
  const root = makeLib();
  const target = 'entries/20260101-003.md';
  const res = writeFile({ root, target, content: entryText('20260101-003'), expectedHash: null });
  assert.equal(res.beforeHash, null);

  assert.throws(
    () => writeFile({ root, target, content: entryText('20260101-003', 'v2'), expectedHash: null }),
    (e) => e.code === 'CONFLICT' && e.details.existed === true,
  );
});

// ---------------------------------------------------------------- 17 干净库自检

test('17 干净库自检 → OK，详情文件存在且可解析', () => {
  const root = makeLib();
  const r = selfcheck({ root });
  assert.equal(r.status, 'OK', r.reasons.join('; '));
  assert.equal(r.txn.pending, 0);
  assert.equal(r.verify.healthy, true);
  const details = JSON.parse(readText(r.detailsPath));
  assert.equal(details.status, 'OK');
  assert.equal(details.root, path.resolve(root));
});
