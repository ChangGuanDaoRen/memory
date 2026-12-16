// vcs.test.mjs — 写入成功后的可选 git 提交
// 全部在系统临时目录建靶库；git 只在靶库里操作，绝不碰真实记忆库。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { commitIfRepo, gitEnabled, isRepoRoot } from '../src/vcs.mjs';
import { writeMemoryEntry } from '../src/write-entry.mjs';

const GIT = process.env.GIT_BIN || 'git';
const IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@localhost'];

function hasGit() {
  try {
    execFileSync(GIT, ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}
const GIT_OK = hasGit();

// ---------------------------------------------------------------- 靶库

const ID = '20260101-001';

function entryText(id = ID) {
  return [
    `# ${id}`,
    '',
    '日期：2026-01-01',
    '来源：[vcs 测试 2026-01-01]',
    '标签：事实',
    '类型：事实',
    '为什么记：验证自动提交',
    '',
    '正文内容',
    '',
  ].join('\n');
}

function indexPath(root) {
  return path.join(root, 'index.md');
}

/** 一个最小的记忆库：index.md + entries/ */
function makeLib({ git = false, name = 'mem-vcs-' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(
    indexPath(root),
    ['# 记忆索引', '', '## 条目索引', ''].join('\n'),
    'utf8',
  );
  if (git) {
    // 与生产库一致：运行时的 .engine/ 不进版本库（否则写一次就多一堆 untracked）
    fs.writeFileSync(path.join(root, '.gitignore'), '.engine/\n', 'utf8');
    execFileSync(GIT, ['init'], { cwd: root, stdio: 'ignore', windowsHide: true });
    execFileSync(GIT, ['add', '--', '.gitignore'], { cwd: root, stdio: 'ignore', windowsHide: true });
    execFileSync(GIT, [...IDENT, 'commit', '-m', 'init'], { cwd: root, stdio: 'ignore', windowsHide: true });
  }
  return root;
}

function logLines(root) {
  try {
    return execFileSync(GIT, ['log', '--pretty=%s'], { cwd: root, encoding: 'utf8', windowsHide: true })
      .split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function porcelain(root) {
  return execFileSync(GIT, ['status', '--porcelain'], { cwd: root, encoding: 'utf8', windowsHide: true });
}

function cleanup(root) {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- 1 无 .git

test('1 副本没有 .git：不抛错、不创建仓库、不提交', () => {
  const root = makeLib();
  try {
    assert.equal(isRepoRoot(root), false);

    // 直接调用：不抛错
    const direct = commitIfRepo({ rootDir: root, message: 'feat: add ' + ID, gitPath: GIT });
    assert.equal(direct.ok, true);
    assert.equal(direct.committed, false);
    assert.equal(direct.reason, 'no-repo');
    assert.equal(fs.existsSync(path.join(root, '.git')), false, '不许创建仓库');

    // 走写入路径：写入照常成功
    const res = writeMemoryEntry({ rootDir: root, entry: { content: entryText(), id: ID }, gitPath: GIT });
    assert.equal(res.ok, true);
    assert.equal(res.indexStatus, 'committed');
    assert.equal(res.vcs.reason, 'no-repo');
    assert.equal(res.vcs.committed, false);
    assert.equal(fs.existsSync(path.join(root, '.git')), false);
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 2 有 .git

test('2 副本有 .git：写入后产生一个 commit', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    const before = logLines(root).length;
    const res = writeMemoryEntry({ rootDir: root, entry: { content: entryText(), id: ID }, gitPath: GIT });

    assert.equal(res.ok, true);
    assert.equal(res.vcs.committed, true);
    assert.match(res.vcs.hash, /^[0-9a-f]{40}$/);

    const after = logLines(root);
    assert.equal(after.length, before + 1, '应当只多一个 commit');
    assert.equal(porcelain(root).trim(), '', '提交后工作区应当干净');
    assert.equal(fs.existsSync(path.join(root, 'entries', `${ID}.md`)), true);
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 3 git 失败

test('3 git 命令失败：写入仍成功，只是没有 commit', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    const before = logLines(root).length;
    const logs = [];
    // 用不存在的 git 路径模拟 git 不可用
    const res = writeMemoryEntry({
      rootDir: root,
      entry: { content: entryText(), id: ID },
      gitPath: path.join(root, 'no-such-dir', 'git-not-here'),
      gitLog: (m) => logs.push(m),
    });

    assert.equal(res.ok, true, '写入必须仍然成功');
    assert.equal(res.indexStatus, 'committed');
    assert.equal(res.vcs.ok, false);
    assert.equal(res.vcs.reason, 'git-error');
    assert.equal(res.vcs.committed, false);
    assert.ok(logs.some((l) => l.includes('自动提交失败')), 'git 出错要留下日志');

    // 文件真的写进去了，但没有新 commit
    assert.equal(fs.existsSync(path.join(root, 'entries', `${ID}.md`)), true);
    assert.equal(logLines(root).length, before, '不许产生 commit');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 4 MEMORY_GIT=0

test('4 MEMORY_GIT=0：不 commit（但文件照常写）', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    const before = logLines(root).length;

    // 环境变量注入
    const res = writeMemoryEntry({
      rootDir: root,
      entry: { content: entryText(), id: ID },
      gitEnv: { MEMORY_GIT: '0' },
      gitPath: GIT,
    });
    assert.equal(res.ok, true);
    assert.equal(res.vcs.committed, false);
    assert.equal(res.vcs.reason, 'disabled');
    assert.equal(logLines(root).length, before);
    assert.equal(fs.existsSync(path.join(root, 'entries', `${ID}.md`)), true);

    // 开关本身
    assert.equal(gitEnabled({ MEMORY_GIT: '0' }), false);
    assert.equal(gitEnabled({ MEMORY_GIT: 'off' }), false);
    assert.equal(gitEnabled({}), true);
    assert.equal(gitEnabled({ MEMORY_GIT: '1' }), true);

    // 直接调用也认这个开关
    const direct = commitIfRepo({ rootDir: root, message: 'x', env: { MEMORY_GIT: '0' }, gitPath: GIT });
    assert.equal(direct.reason, 'disabled');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 5 message

test('5 commit message 里含条目 id', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    const id = '20260101-002';
    writeMemoryEntry({ rootDir: root, entry: { content: entryText(id), id }, gitPath: GIT });
    const top = logLines(root)[0];
    assert.equal(top, `feat: add ${id}`);
    assert.ok(top.includes(id));

    // 无改动时不再产生 commit（不重复刷历史）
    const before = logLines(root).length;
    const again = commitIfRepo({ rootDir: root, message: 'feat: add ' + id, gitPath: GIT });
    assert.equal(again.committed, false);
    assert.equal(again.reason, 'no-changes');
    assert.equal(logLines(root).length, before);
  } finally {
    cleanup(root);
  }
});

test('6 不许 push：仓库没有 remote，也不会创建', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    writeMemoryEntry({ rootDir: root, entry: { content: entryText(), id: ID }, gitPath: GIT });
    const remotes = execFileSync(GIT, ['remote'], { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
    assert.equal(remotes, '', '不应有 remote');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 7 只提交数据路径

test('7 工作区另有未提交代码文件：数据提交只含条目与 index', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    // 诱饵：未提交的引擎代码改动
    fs.mkdirSync(path.join(root, 'engine', 'src'), { recursive: true });
    const decoy = path.join(root, 'engine', 'src', 'code.mjs');
    fs.writeFileSync(decoy, '// 诱饵：未提交的代码改动\n', 'utf8');

    const res = writeMemoryEntry({ rootDir: root, entry: { content: entryText(), id: ID }, gitPath: GIT });
    assert.equal(res.ok, true);
    assert.equal(res.vcs.committed, true);

    const names = execFileSync(GIT, ['show', '--name-only', '--pretty=format:', 'HEAD'], {
      cwd: root, encoding: 'utf8', windowsHide: true,
    }).split('\n').map((s) => s.trim()).filter(Boolean).sort();
    assert.deepEqual(names, [`entries/${ID}.md`, 'index.md'].sort(), '提交里只许有条目与 index');
    assert.equal(names.includes('engine/src/code.mjs'), false, '诱饵不许被卷进提交');

    const dirty = execFileSync(GIT, ['status', '--porcelain', '--untracked-files=all'], {
      cwd: root, encoding: 'utf8', windowsHide: true,
    });
    assert.match(dirty, /engine\/src\/code\.mjs/, '诱饵应当仍是未提交状态');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 8 不产生空提交

test('8 路径上没有改动：不产生空提交', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    writeMemoryEntry({ rootDir: root, entry: { content: entryText(), id: ID }, gitPath: GIT });
    const before = logLines(root).length;

    const again = commitIfRepo({
      rootDir: root, message: `feat: add ${ID}`, paths: [`entries/${ID}.md`, 'index.md'], gitPath: GIT,
    });
    assert.equal(again.ok, true);
    assert.equal(again.committed, false);
    assert.equal(again.reason, 'no-changes');
    assert.equal(logLines(root).length, before, '不许凭空多一个 commit');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 9 不存在的路径

test('9 paths 里有不存在的文件：不报错，只提交存在的那些', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    // 先把手头的干净状态提交掉
    commitIfRepo({ rootDir: root, message: 'seed', paths: ['index.md'], gitPath: GIT });
    fs.appendFileSync(path.join(root, 'index.md'), '- 2026-01-01 20260101-009 | 附加行 | 事实 | 测试\n', 'utf8');

    const r = commitIfRepo({
      rootDir: root,
      message: 'feat: add 20260101-009',
      paths: ['entries/20260101-009.md', 'index.md', 'entries/根本没有这个文件.md'],
      gitPath: GIT,
    });
    assert.equal(r.ok, true, '不存在的路径不能让它失败');
    assert.equal(r.committed, true);

    const names = execFileSync(GIT, ['show', '--name-only', '--pretty=format:', 'HEAD'], {
      cwd: root, encoding: 'utf8', windowsHide: true,
    }).split('\n').map((s) => s.trim()).filter(Boolean);
    assert.deepEqual(names.sort(), ['index.md'], '只许提交真实存在且有改动的 index.md');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 10 git 失败

test('10 git 命令失败：写入仍成功，vcs.ok === false', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    const before = logLines(root).length;
    const logs = [];
    const res = writeMemoryEntry({
      rootDir: root,
      entry: { content: entryText(), id: ID },
      gitPath: path.join(root, 'no-such-dir', 'git-not-here'),
      gitLog: (m) => logs.push(m),
    });
    assert.equal(res.ok, true);
    assert.equal(res.indexStatus, 'committed');
    assert.equal(res.vcs.ok, false);
    assert.equal(res.vcs.committed, false);
    assert.equal(res.vcs.reason, 'git-error');
    assert.ok(logs.some((l) => l.includes('自动提交失败')));
    assert.equal(logLines(root).length, before);
    assert.equal(fs.existsSync(path.join(root, 'entries', `${ID}.md`)), true);
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 11 MEMORY_GIT=0

test('11 MEMORY_GIT=0：带 paths 也完全不碰 git', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    const before = logLines(root).length;
    const res = writeMemoryEntry({
      rootDir: root,
      entry: { content: entryText(), id: ID },
      gitEnv: { MEMORY_GIT: '0' },
      gitPath: GIT,
    });
    assert.equal(res.ok, true);
    assert.equal(res.vcs.committed, false);
    assert.equal(res.vcs.reason, 'disabled');

    const direct = commitIfRepo({
      rootDir: root, message: 'x', paths: [`entries/${ID}.md`, 'index.md'],
      env: { MEMORY_GIT: '0' }, gitPath: GIT,
    });
    assert.equal(direct.reason, 'disabled');
    assert.equal(logLines(root).length, before, '禁用时不许产生 commit');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- 12 已跟踪文件被删

test('12 已跟踪文件被删除：paths 点名它时能提交为删除', { skip: !GIT_OK }, () => {
  const root = makeLib({ git: true });
  try {
    fs.writeFileSync(path.join(root, 'entries', 'old.md'), 'old\n', 'utf8');
    fs.appendFileSync(path.join(root, 'index.md'), '- old\n', 'utf8');
    const seed = commitIfRepo({ rootDir: root, message: 'seed', paths: ['entries/old.md', 'index.md'], gitPath: GIT });
    assert.equal(seed.committed, true);

    fs.unlinkSync(path.join(root, 'entries', 'old.md')); // 模拟 supersede 把原文移进 archive/
    const r = commitIfRepo({
      rootDir: root, message: 'chore: supersede old',
      paths: ['entries/old.md', 'archive/2026/old-superseded-by-new.md', 'index.md'],
      gitPath: GIT,
    });
    assert.equal(r.ok, true);
    assert.equal(r.committed, true);

    const names = execFileSync(GIT, ['show', '--name-status', '--pretty=format:', 'HEAD'], {
      cwd: root, encoding: 'utf8', windowsHide: true,
    }).split('\n').map((s) => s.trim()).filter(Boolean);
    assert.deepEqual(names, ['D\tentries/old.md'], '删除也要进提交，未跟踪的 archive 路径不报错');
  } finally {
    cleanup(root);
  }
});
