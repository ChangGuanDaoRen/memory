// supersede-lock.test.mjs — memory_supersede 是否走引擎锁（.engine/writer.lock）的行为测试
//
// 全部在系统临时目录里建靶库，绝不碰真实记忆库。
// 设置 PI_MEMORY_EXT 指向外部 memory 扩展时运行；未设置则跳过。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { acquireLock, withWriterLock, readLock, enginePaths } from '../src/writer.mjs';
import { writeMemoryEntry } from '../src/write-entry.mjs';
import { verify } from '../src/verify.mjs';

const testExt = (name, fn) => test(name, { skip: HAS_EXT ? false : '设置 PI_MEMORY_EXT 后运行' }, fn);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const EXT = process.env.PI_MEMORY_EXT || '';
const HAS_EXT = Boolean(EXT) && fs.existsSync(EXT);

// ---------------------------------------------------------------- 靶库

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-supersede-'));
const ENTRIES = path.join(ROOT, 'entries');
const ARCHIVE = path.join(ROOT, 'archive');

function entryText(id, body = '测试正文内容') {
  const date = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  return [
    `# ${id}`,
    '',
    `日期：${date}`,
    '来源：supersede-lock 测试',
    '标签：事实',
    '类型：事实',
    '为什么记：测试 memory_supersede 走引擎锁',
    '',
    body,
    '',
  ].join('\n');
}

function indexLine(id, one = `测试条目 ${id}`) {
  const date = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  return `- ${date} ${id} | ${one} | 事实 | 测试用`;
}

function addEntry(id, one, body) {
  fs.writeFileSync(path.join(ENTRIES, `${id}.md`), entryText(id, body), 'utf8');
  let idx = fs.readFileSync(path.join(ROOT, 'index.md'), 'utf8');
  idx = idx.replace('\n## 条目索引\n\n', `\n## 条目索引\n\n${indexLine(id, one)}\n`);
  fs.writeFileSync(path.join(ROOT, 'index.md'), idx, 'utf8');
}

const IDS = ['20260101-001', '20260101-002', '20260101-003', '20260101-004', '20260101-005'];
fs.mkdirSync(ENTRIES, { recursive: true });
fs.mkdirSync(path.join(ARCHIVE, '2026'), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'index.md'),
  '# INDEX\n\n## 条目索引\n\n' + IDS.map((id) => indexLine(id)).join('\n') + '\n',
  'utf8',
);
for (const id of IDS) fs.writeFileSync(path.join(ENTRIES, `${id}.md`), entryText(id), 'utf8');

// 扩展的 ROOT 在模块加载时定死：必须先设好环境变量再 import
process.env.PI_MEMORY_ROOT = ROOT;
process.env.PI_MEMORY_ENGINE = path.join(SRC, 'write-entry.mjs');
process.env.PI_MEMORY_AUTO = '0';

const ext = HAS_EXT ? await import(pathToFileURL(EXT).href) : null;
const tools = {};
if (ext) {
  ext.default({
    registerTool: (t) => {
      tools[t.name] = t;
    },
    registerCommand: () => {},
    on: () => {},
  });
}

function runSupersede(id, by) {
  return tools.memory_supersede.execute('t', { id, by, reason: '测试' });
}
function textOf(res) {
  return res?.content?.[0]?.text ?? '';
}

// ---------------------------------------------------------------- 断言工具

function lockDirExists() {
  return fs.existsSync(enginePaths(ROOT).lockDir);
}

// ---------------------------------------------------------------- 测试

testExt('01 supersede 用 .engine/writer.lock：旧 index.md.lock 存在也照常工作', async () => {
  // 旧实现会因为这把锁重试 5×100ms 后报「写入锁超时」；新实现根本不看它
  const legacy = path.join(ROOT, 'index.md.lock');
  fs.writeFileSync(legacy, JSON.stringify({ pid: 999999, token: 'legacy' }), 'utf8');

  const out = textOf(await runSupersede('20260101-001', '20260101-003'));
  assert.match(out, /已取代 20260101-001 → 20260101-003/, `实际输出：${out}`);
  assert.ok(!/旧写入路径/.test(out), '不应再自称走旧写入路径');
  assert.ok(fs.existsSync(path.join(ROOT, '.engine')), '应创建 .engine（引擎锁所在目录）');
  assert.equal(lockDirExists(), false, '操作结束后 .engine/writer.lock 必须已释放');
  assert.equal(fs.existsSync(legacy), true, '旧锁文件不该被新代码动（它已经没人用了）');
  fs.unlinkSync(legacy);
});

testExt('02 引擎锁被占用时：supersede 与 writeMemoryEntry 都不会同时进', async () => {
  const held = acquireLock(ROOT, { reason: 'test-hold', autoHeartbeat: false });
  try {
    const err = (() => {
      try {
        writeMemoryEntry({
          rootDir: ROOT,
          entry: { content: entryText('20260101-006', '并发测试'), id: '20260101-006', oneLine: '并发测试', type: '事实', why: '测试' },
          gitCommit: false,
        });
        return null;
      } catch (e) {
        return e;
      }
    })();
    assert.ok(err, 'writeMemoryEntry 在锁被占用时必须失败而不是硬写');
    assert.equal(err.code, 'LOCK_BUSY', `期望 LOCK_BUSY，实际 ${err?.code}/${err?.message}`);

    const out = textOf(await runSupersede('20260101-002', '20260101-003'));
    assert.match(out, /^错误：/, `supersede 也应明确失败，实际：${out}`);
    assert.match(out, /锁/);
  } finally {
    held.release();
  }
  assert.equal(lockDirExists(), false);
  assert.ok(fs.existsSync(path.join(ENTRIES, '20260101-002.md')), '失败的 supersede 不应动到条目');
});

testExt('03 supersede 中途失败也会释放锁（不死锁）', async () => {
  // 让 archive/2025 是个文件而不是目录 → mkdirSync 失败，失败点在拿到锁之后
  fs.writeFileSync(path.join(ARCHIVE, '2025'), 'not a dir', 'utf8');
  // 给这条用一个 2025 年的 id，归档目标落在 archive/2025/
  fs.writeFileSync(path.join(ENTRIES, '20250101-001.md'), entryText('20250101-001'), 'utf8');
  fs.writeFileSync(
    path.join(ROOT, 'index.md'),
    fs.readFileSync(path.join(ROOT, 'index.md'), 'utf8') + indexLine('20250101-001') + '\n',
    'utf8',
  );

  const out = textOf(await runSupersede('20250101-001', '20260101-003'));
  assert.match(out, /^错误：/, `期望失败，实际：${out}`);
  assert.equal(lockDirExists(), false, '失败后锁必须已释放');

  const seen = withWriterLock({ rootDir: ROOT, autoHeartbeat: false }, () => readLock(ROOT).present);
  assert.equal(seen, true, '锁释放后能立刻再拿到（没死锁）');
  assert.equal(lockDirExists(), false);
  fs.unlinkSync(path.join(ARCHIVE, '2025'));
});

testExt('04 supersede 后旧条目在 archive/ 且文件名带 -superseded-by-<新id>', async () => {
  const out = textOf(await runSupersede('20260101-003', '20260101-004'));
  assert.match(out, /已取代 20260101-003 → 20260101-004/, `实际输出：${out}`);

  const target = path.join(ARCHIVE, '2026', '20260101-003-superseded-by-20260101-004.md');
  assert.ok(fs.existsSync(target), `归档文件应存在：${target}`);
  assert.ok(!fs.existsSync(path.join(ENTRIES, '20260101-003.md')), '原条目文件应已移走');
  assert.match(fs.readFileSync(target, 'utf8'), /# 20260101-003/, '归档内容应是原文');
});

testExt('05 supersede 后索引：旧条目标 superseded，新条目仍在', async () => {
  const out = textOf(await runSupersede('20260101-004', '20260101-005'));
  assert.match(out, /已取代 20260101-004 → 20260101-005/, `实际输出：${out}`);

  const idx = fs.readFileSync(path.join(ROOT, 'index.md'), 'utf8');
  const rows = idx.split(String.fromCharCode(10));
  const oldLine = rows.find((l) => l.startsWith('- ') && l.includes(' 20260101-004 ')) || '';
  assert.match(oldLine, /（superseded→20260101-005）/, `旧行标记不对：${oldLine}`);
  assert.match(idx, /20260101-005 \|/, '新条目索引行必须还在');
  // 旧行只出现一次（没有重复追加）
  assert.equal(rows.filter((l) => l.startsWith('- ') && l.includes(' 20260101-004 ')).length, 1);
});

testExt('06 并发：一个进程跑 add、这边跑 supersede，跑完 verify 健康', async () => {
  const child = spawn(
    process.execPath,
    [path.join(HERE, 'helpers', 'add-child.mjs'), ROOT, '3'],
    { env: { ...process.env, PI_MEMORY_ROOT: ROOT, PI_MEMORY_ENGINE: path.join(SRC, 'write-entry.mjs'), PI_MEMORY_EXT: EXT }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let childOut = '';
  child.stdout.on('data', (d) => { childOut += String(d); });
  child.stderr.on('data', (d) => { childOut += String(d); });

  // 和子进程抢同一把锁：可能成功，也可能明确失败；都不许写坏索引
  const out = textOf(await runSupersede('20260101-005', '20260101-003'));

  await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`子进程退出码 ${code}：${childOut}`))));
  });

  const report = verify(ROOT);
  assert.equal(report.summary.healthy, true, `verify 不健康：${JSON.stringify(report.summary)}\n${JSON.stringify({ indexOnly: report.indexOnly, diskOnly: report.diskOnly, missingFields: report.missingFields })}`);
  assert.equal(lockDirExists(), false, '并发结束后不允许残留锁');
  assert.ok(/^(已取代|错误：)/.test(out), `supersede 结果应是成功或明确失败：${out}`);
});

testExt('07 withWriterLock：同步抛错 / Promise 拒绝都会释放锁', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-wlock-'));
  assert.throws(() => withWriterLock({ rootDir: root, autoHeartbeat: false }, () => {
    throw new Error('sync boom');
  }), /sync boom/);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false, '同步抛错后锁必须释放');

  await assert.rejects(
    withWriterLock({ rootDir: root, autoHeartbeat: false }, async () => {
      throw new Error('async boom');
    }),
    /async boom/,
  );
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false, 'Promise 拒绝后锁必须释放');

  const v = await withWriterLock({ rootDir: root, autoHeartbeat: false }, async () => 42);
  assert.equal(v, 42);
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false, '正常返回后锁必须释放');
});

testExt('08 withWriterLock 被占用时明确抛 LOCK_BUSY，且不覆盖别人的锁', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-wlock2-'));
  const held = acquireLock(root, { reason: 'outer', autoHeartbeat: false });
  try {
    assert.throws(
      () => withWriterLock({ rootDir: root, autoHeartbeat: false }, () => 'never'),
      (e) => e.code === 'LOCK_BUSY',
    );
    assert.equal(readLock(root).present, true, '内层失败不能删掉外层持有的锁');
  } finally {
    held.release();
  }
  assert.equal(fs.existsSync(enginePaths(root).lockDir), false);
});
