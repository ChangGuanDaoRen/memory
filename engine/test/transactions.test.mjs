// Memory 事务：写锁内 ID 分配/重复标题检查、多进程并发 add、supersede 崩溃恢复
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { supersedeMemoryEntry, recoverSupersedeTransactions } from '../src/supersede.mjs';
import { parseIndex } from '../src/parse.mjs';
import { verify } from '../src/verify.mjs';
import { selfcheck } from '../src/selfcheck.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'mcp-server.mjs');

function entryText(id, body = '测试正文') {
  const date = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  return `# ${id}\n\n日期：${date}\n来源：test\n标签：事实\n为什么记：事务测试条目\n\n${body}\n`;
}
function indexLine(id, one = `条目 ${id}`) {
  const date = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  return `- ${date} ${id} | ${one} | 事实 | 事务测试`;
}
function fixture(ids = ['20260101-001', '20260101-002']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-txn-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.md'), '# INDEX\n\n## 条目索引\n\n' + ids.map((id) => indexLine(id)).join('\n') + '\n', 'utf8');
  for (const id of ids) fs.writeFileSync(path.join(root, 'entries', `${id}.md`), entryText(id), 'utf8');
  return root;
}

function runMcpOnce(root, args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MEMORY_ROOT: root, MEMORY_AGENT_ID: '', MEMORY_ACCESS_PROFILE: '', ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let outBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { outBuf += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')); }, 20000);
    child.on('close', () => {
      clearTimeout(timer);
      const out = outBuf.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      resolve(out.find((x) => x.id === 2));
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_add', arguments: args } }) + '\n');
    child.stdin.end();
  });
}

test('多进程并发 memory_add：写锁内分配 ID，不产生冲突 ID/重复索引行，verify 健康', async () => {
  const root = fixture(['20260101-001']);
  const jobs = [];
  for (let i = 0; i < 4; i += 1) {
    jobs.push(runMcpOnce(root, {
      title: `并发新增-${i}`, body: `并发正文 ${i}`, type: '事实', source: '2026-12-16 并发测试', why: '验证多进程并发新增不会冲突',
    }));
  }
  const results = await Promise.all(jobs);
  const ids = [];
  for (const r of results) {
    assert.ok(r, '每个进程都应收到响应');
    assert.equal(r.error, undefined, JSON.stringify(r));
    const parsed = JSON.parse(r.result.content[0].text);
    assert.equal(parsed.ok, true);
    ids.push(parsed.id);
  }
  assert.equal(new Set(ids).size, 4, `ID 冲突：${ids.join(', ')}`);
  for (const id of ids) assert.ok(fs.existsSync(path.join(root, 'entries', `${id}.md`)), `缺少条目 ${id}`);
  const index = fs.readFileSync(path.join(root, 'index.md'), 'utf8');
  const parsedIndex = parseIndex(index);
  assert.equal(parsedIndex.items.length, 5, '原 1 条 + 并发 4 条，索引行数要正确');
  for (const id of ids) assert.equal(parsedIndex.items.filter((item) => item.id === id).length, 1);
  const report = verify(root);
  assert.equal(report.summary.healthy, true, JSON.stringify(report.summary));
});

test('memory_add 标题重复在锁内检查：并发同标题只有一个成功', async () => {
  const root = fixture(['20260101-001']);
  const args = { title: '同标题并发', body: '正文', type: '事实', source: '2026-12-16 并发测试', why: '验证重复标题检查在锁内' };
  const results = await Promise.all([runMcpOnce(root, args), runMcpOnce(root, args)]);
  const ok = results.filter((r) => !r.error && r.result && JSON.parse(r.result.content[0].text).ok === true);
  const rejected = results.filter((r) => r.error?.code === -32602);
  assert.equal(ok.length, 1, `应当恰好成功 1 个：${JSON.stringify(results)}`);
  assert.equal(rejected.length, 1, '另一个应明确返回重复标题错误');
  const index = parseIndex(fs.readFileSync(path.join(root, 'index.md'), 'utf8'));
  assert.equal(index.items.filter((item) => item.oneLine === '同标题并发').length, 1);
});

test('supersede 前置校验：新条目不存在/归档目标已存在/索引行缺失都拒绝且库不变', () => {
  const root = fixture(['20260101-001', '20260101-002']);
  const beforeIndex = fs.readFileSync(path.join(root, 'index.md'), 'utf8');
  assert.throws(() => supersedeMemoryEntry({ rootDir: root, id: '20260101-001', by: '20260101-999' }), /找不到取代它的新条目/);
  assert.throws(() => supersedeMemoryEntry({ rootDir: root, id: '20260101-001', by: '20260101-001' }), /不能相同/);
  fs.mkdirSync(path.join(root, 'archive', '2026'), { recursive: true });
  fs.writeFileSync(path.join(root, 'archive', '2026', '20260101-001-superseded-by-20260101-002.md'), 'occupied');
  assert.throws(() => supersedeMemoryEntry({ rootDir: root, id: '20260101-001', by: '20260101-002' }), /归档目标已存在/);
  fs.rmSync(path.join(root, 'archive', '2026'), { recursive: true, force: true });
  const root2 = fixture(['20260101-001', '20260101-002']);
  fs.writeFileSync(path.join(root2, 'index.md'), '# INDEX\n\n## 条目索引\n\n- 2026-01-01 20260101-001 | 条目 001 | 事实 | x\n', 'utf8');
  assert.throws(() => supersedeMemoryEntry({ rootDir: root2, id: '20260101-002', by: '20260101-001' }), /索引中找不到旧条目/);
  assert.equal(fs.readFileSync(path.join(root, 'index.md'), 'utf8'), beforeIndex);
});

test('supersede 崩溃恢复：afterArchive 回滚、afterIndex/afterUnlink 完成事务且 verify 健康', () => {
  // 1) 写归档后崩溃 → 回滚
  const r1 = fixture();
  assert.throws(() => supersedeMemoryEntry({ rootDir: r1, id: '20260101-001', by: '20260101-002', hooks: { simulateCrashAt: 'afterArchive' } }), /模拟崩溃/);
  assert.ok(fs.existsSync(path.join(r1, 'entries', '20260101-001.md')), '旧条目还在');
  assert.ok(fs.existsSync(path.join(r1, 'archive', '2026', '20260101-001-superseded-by-20260101-002.md')), '崩溃点：归档已写、索引未改');
  const rec1 = recoverSupersedeTransactions(r1);
  assert.equal(rec1.rolledBack.length, 1);
  assert.ok(!fs.existsSync(path.join(r1, 'archive', '2026', '20260101-001-superseded-by-20260101-002.md')));
  assert.equal(verify(r1).summary.healthy, true);

  // 2) 索引更新后崩溃 → 恢复完成删除旧条目，不出现「索引 superseded 但旧条目还在」或「索引指向不存在文件」
  const r2 = fixture();
  assert.throws(() => supersedeMemoryEntry({ rootDir: r2, id: '20260101-001', by: '20260101-002', hooks: { simulateCrashAt: 'afterIndex' } }), /模拟崩溃/);
  assert.ok(fs.existsSync(path.join(r2, 'entries', '20260101-001.md')), '崩溃后旧条目还在（未完成删除）');
  const rec2 = recoverSupersedeTransactions(r2);
  assert.equal(rec2.recovered.length, 1);
  assert.ok(!fs.existsSync(path.join(r2, 'entries', '20260101-001.md')));
  assert.ok(fs.existsSync(path.join(r2, 'archive', '2026', '20260101-001-superseded-by-20260101-002.md')));
  assert.match(fs.readFileSync(path.join(r2, 'index.md'), 'utf8'), /superseded→20260101-002/);
  assert.equal(verify(r2).summary.healthy, true);

  // 3) 删除后崩溃 → 恢复只补记 committed，幂等不重复删除/报错
  const r3 = fixture();
  assert.throws(() => supersedeMemoryEntry({ rootDir: r3, id: '20260101-001', by: '20260101-002', hooks: { simulateCrashAt: 'afterUnlink' } }), /模拟崩溃/);
  const rec3 = recoverSupersedeTransactions(r3);
  assert.equal(rec3.recovered.length, 1);
  const again = recoverSupersedeTransactions(r3);
  assert.equal(again.recovered.length, 0);
  assert.equal(verify(r3).summary.healthy, true);
  // selfcheck 集成：不再有未完成事务
  const sc = selfcheck({ root: r3 });
  assert.equal(sc.supersede.recovered.length, 0);
  assert.notEqual(sc.status, 'BROKEN');
});

test('supersede 正常路径：归档 + 索引标记 + 删除旧条目 + verify 健康', () => {
  const root = fixture();
  const out = supersedeMemoryEntry({ rootDir: root, id: '20260101-001', by: '20260101-002', reason: '测试' });
  assert.match(out.txnId, /^sup-/);
  const archive = path.join(root, ...out.archive.split('/'));
  assert.ok(fs.existsSync(archive));
  assert.ok(!fs.existsSync(path.join(root, 'entries', '20260101-001.md')));
  assert.match(fs.readFileSync(path.join(root, 'index.md'), 'utf8'), /（superseded→20260101-002）/);
  assert.equal(verify(root).summary.healthy, true);
  // 再取代同一 id 失败（旧条目已不在），不静默操作
  assert.throws(() => supersedeMemoryEntry({ rootDir: root, id: '20260101-001', by: '20260101-002' }), /找不到条目/);
});
