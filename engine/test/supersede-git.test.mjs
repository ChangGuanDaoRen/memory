// supersede-git.test.mjs — memory_supersede 的提交只含「归档 + 被删旧条目 + index」
//
// 全部在系统临时目录里建靶库；设置 PI_MEMORY_EXT 指向外部 memory 扩展时运行。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'src');
const EXT = process.env.PI_MEMORY_EXT || '';
const HAS_EXT = Boolean(EXT) && fs.existsSync(EXT);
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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-supersede-git-'));
const ENTRIES = path.join(ROOT, 'entries');
const IDS = ['20260101-001', '20260101-002'];

function entryText(id) {
  const date = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  return [
    `# ${id}`,
    '',
    `日期：${date}`,
    '来源：supersede-git 测试',
    '标签：事实',
    '类型：事实',
    '为什么记：验证 supersede 的提交范围',
    '',
    '测试正文',
    '',
  ].join('\n');
}

function indexLine(id) {
  const date = `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
  return `- ${date} ${id} | 测试条目 ${id} | 事实 | 测试`;
}

fs.mkdirSync(ENTRIES, { recursive: true });
fs.mkdirSync(path.join(ROOT, 'archive', '2026'), { recursive: true });
fs.writeFileSync(
  path.join(ROOT, 'index.md'),
  '# INDEX\n\n## 条目索引\n\n' + IDS.map(indexLine).join('\n') + '\n',
  'utf8',
);
for (const id of IDS) fs.writeFileSync(path.join(ENTRIES, `${id}.md`), entryText(id), 'utf8');

if (GIT_OK) {
  fs.writeFileSync(path.join(ROOT, '.gitignore'), '.engine/\n', 'utf8');
  execFileSync(GIT, ['init'], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  execFileSync(GIT, ['add', '--', '.'], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
  execFileSync(GIT, [...IDENT, 'commit', '-m', 'seed'], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
}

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

function gitOut(args) {
  return execFileSync(GIT, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
}

test('supersede 提交：D 旧条目 + A 归档 + M index，不含其它路径', { skip: !GIT_OK ? '需要 git' : (!HAS_EXT ? '设置 PI_MEMORY_EXT 后运行' : false) }, async () => {
  const before = gitOut(['log', '--pretty=%s']).split('\n').filter(Boolean).length;

  const res = await tools.memory_supersede.execute('t', { id: '20260101-001', by: '20260101-002', reason: '测试' });
  const out = res?.content?.[0]?.text ?? '';
  assert.match(out, /已取代 20260101-001 → 20260101-002/, `实际输出：${out}`);
  assert.match(out, /提交：/, `应报告提交，实际输出：${out}`);

  const after = gitOut(['log', '--pretty=%s']).split('\n').filter(Boolean).length;
  assert.equal(after, before + 1, '应当只多一个 commit');

  const rows = gitOut(['show', '--name-status', '--pretty=format:', 'HEAD'])
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  // git 可能把「删旧 + 加新」折成一行 R100，两种写法都算对
  const flat = rows.join('\n');
  assert.match(flat, /archive\/2026\/20260101-001-superseded-by-20260101-002\.md/, '归档文件必须在提交里');
  assert.match(flat, /entries\/20260101-001\.md/, '旧条目的删除必须在提交里（否则下次又成脏文件）');
  assert.match(flat, /\bindex\.md\b/, 'index.md 必须在提交里');
  assert.equal(rows.length <= 2, true, `提交里不许有额外路径：${JSON.stringify(rows)}`);

  // 用提交树直接验证：旧条目已从库里消失，归档已入库
  assert.throws(
    () => gitOut(['cat-file', '-e', 'HEAD:entries/20260101-001.md']),
    /Command failed|exit/i,
    'HEAD 里不应再有旧条目',
  );
  gitOut(['cat-file', '-e', 'HEAD:archive/2026/20260101-001-superseded-by-20260101-002.md']);

  assert.equal(gitOut(['status', '--porcelain']).trim(), '', '提交后工作区应当干净');
});
