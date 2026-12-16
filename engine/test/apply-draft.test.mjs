// apply-draft.test.mjs — 草稿应用器：8 条硬规则（node:test）
// 全部在系统临时目录的副本里跑，绝不碰真实记忆库。
// 不调模型：草稿都是手写的假草稿。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sha256 } from '../src/writer.mjs';
import { loadCatalog } from '../src/consolidate.mjs';
import { applyDraft, DraftError } from '../src/apply-draft.mjs';

const DRILL_BASE = path.join(os.tmpdir(), 'memdrill');
const ID_A = '20261130-006';
const ID_B = '20261130-010';

// ---------------------------------------------------------------- 靶库副本

function entryText(id, { title = '测试条目', body = '正文内容', type = '事实', date = '2026-11-30' } = {}) {
  return [
    `# ${id}`,
    '',
    `日期：${date}`,
    `标题：${title}`,
    `类型：${type}`,
    '来源：[测试 2026-11-30]',
    '为什么记：apply-draft 测试用',
    '',
    body,
    '',
  ].join('\n');
}

function indexLine(id, one, date = '2026-11-30', type = '事实') {
  return `- ${date} ${id} | ${one} | ${type} | apply-draft 测试用`;
}

/** 在系统临时目录下建一份副本库 */
function makeCopy({ broken = false } = {}) {
  fs.mkdirSync(DRILL_BASE, { recursive: true });
  const root = fs.mkdtempSync(path.join(DRILL_BASE, 'memdrill-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'entries', `${ID_A}.md`), entryText(ID_A, { title: '示例报告不算误差范围', type: '决策' }), 'utf8');
  fs.writeFileSync(path.join(root, 'entries', `${ID_B}.md`), entryText(ID_B, { title: '示例库已迁移' }), 'utf8');
  const lines = [
    `# INDEX`,
    '',
    indexLine(ID_A, '示例报告不算误差范围', '2026-11-30', '决策'),
    indexLine(ID_B, '示例库已迁移'),
    // broken：索引里有、磁盘没有 → verify/selfcheck BROKEN
    ...(broken ? [indexLine('20261130-099', '幽灵条目')] : []),
    '',
  ];
  fs.writeFileSync(path.join(root, 'index.md'), lines.join('\n'), 'utf8');
  return root;
}

const readText = (p) => fs.readFileSync(p, 'utf8');
const indexText = (root) => readText(path.join(root, 'index.md'));
const entryPath = (root, id) => path.join(root, 'entries', `${id}.md`);
const hashOf = (p) => sha256(fs.readFileSync(p));

/** 整个目录的文件名 + 内容 hash 快照（用来证明「没改任何文件」） */
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.engine') continue; // 引擎状态（锁/事务/自检记录）不算「库」
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) { out[`${path.relative(root, p)}/`] = 'dir'; walk(p); }
      else out[path.relative(root, p).split(path.sep).join('/')] = sha256(fs.readFileSync(p));
    }
  };
  walk(root);
  return out;
}

const quiet = () => {};

// ---------------------------------------------------------------- 假草稿

function action(o) {
  return { target_id: null, expected_hash: null, memory: null, evidence_event_ids: [], reason: '测试用', ...o };
}

function mem(o = {}) {
  return {
    标题: '新条目标题',
    正文: '这是新条目的正文，足以通过校验。',
    类型: '事实',
    来源: '[2026-11-30] 测试事件 evt_test_1',
    为什么记: '将来 apply-draft 测试会用到',
    ...o,
  };
}

function writeDraftFile(root, draft, name = 'draft.json') {
  const f = path.join(root, name);
  fs.writeFileSync(f, JSON.stringify(draft, null, 2), 'utf8');
  return f;
}

function draft({ actions, date = '2026-11-30', ok = true }) {
  return {
    kind: 'daily-consolidation-draft',
    schema_version: 'daily-draft/1.0',
    created_at: '2026-11-30T12:00:00.000Z',
    date,
    engine: { provider: 'fake', model: 'fake' },
    validation: { ok, error_count: ok ? 0 : 1, errors: ok ? [] : [{ code: 'X', path: '', message: '假错误' }], warnings: [] },
    counts: {},
    actions,
    daily_summary: null,
    statistics_declared: null,
    raw: '{"fake":true}',
  };
}

// ---------------------------------------------------------------- 1 dry-run

test('1) dry-run 不改任何文件', () => {
  const root = makeCopy();
  const file = writeDraftFile(root, draft({
    actions: [
      action({ action: 'CREATE', memory: mem() }),
      action({ action: 'UPDATE', target_id: ID_A, expected_hash: hashOf(entryPath(root, ID_A)), memory: mem({ 标题: '改过的标题' }) }),
    ],
  }));

  const before = snapshot(root);
  const r = applyDraft({ draftFile: file, rootDir: root, apply: false, log: quiet });

  assert.equal(r.applied, false);
  assert.equal(r.results.filter((x) => x.status === 'dry-run').length, 2);
  assert.deepEqual(snapshot(root), before, 'dry-run 动过文件');
  assert.ok(!fs.existsSync(path.join(root, '.engine')), 'dry-run 连 .engine 都不该建');
});

// ---------------------------------------------------------------- 2 CREATE

test('2) CREATE 在 --apply 下真写：条目与索引都在', () => {
  const root = makeCopy();
  const file = writeDraftFile(root, draft({
    actions: [action({ action: 'CREATE', memory: mem({ 标题: '零依赖模型调用层' }) })],
  }));

  const r = applyDraft({ draftFile: file, rootDir: root, apply: true, log: quiet });
  assert.equal(r.ok, true);
  const written = r.results.filter((x) => x.status === 'written');
  assert.equal(written.length, 1);

  const id = written[0].id;
  assert.match(id, /^20261130-\d{3}$/);
  assert.ok(fs.existsSync(entryPath(root, id)), '条目文件不在');
  const text = readText(entryPath(root, id));
  assert.match(text, /标题：零依赖模型调用层/);
  assert.ok(indexText(root).includes(id), '索引里没有新 id');
  assert.ok(loadCatalog(root).byId.has(id), 'loadCatalog 读不到新条目');
});

// ---------------------------------------------------------------- 3 UPDATE hash 不符

test('3) UPDATE 的 expectedHash 不符时拒绝，库不变', () => {
  const root = makeCopy();
  const file = writeDraftFile(root, draft({
    actions: [action({
      action: 'UPDATE', target_id: ID_A,
      expected_hash: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
      memory: mem({ 标题: '不该被写进去' }),
    })],
  }));
  const before = snapshot(root);

  const r = applyDraft({ draftFile: file, rootDir: root, apply: true, log: quiet });
  assert.equal(r.ok, false);
  assert.equal(r.results[0].status, 'failed');
  assert.match(r.results[0].error.message, /不符/);
  assert.deepEqual(snapshot(root), before, 'hash 不符却改了文件');
});

// ---------------------------------------------------------------- 4 NEEDS_REVIEW

test('4) NEEDS_REVIEW 无论 dry-run 与否都不动库', () => {
  for (const apply of [false, true]) {
    const root = makeCopy();
    const file = writeDraftFile(root, draft({
      actions: [action({
        action: 'NEEDS_REVIEW', target_id: ID_A,
        expected_hash: null,
        memory: mem({ 标题: '和新说法冲突的提案' }),
        reason: '和现有记忆矛盾',
      })],
    }), `draft-${apply}.json`);
    const before = snapshot(root);

    const r = applyDraft({ draftFile: file, rootDir: root, apply, log: quiet });
    assert.equal(r.ok, true);
    assert.equal(r.results[0].status, 'report-only');
    assert.deepEqual(snapshot(root), before, `apply=${apply} 时 NEEDS_REVIEW 动过库`);
  }
});

// ---------------------------------------------------------------- 5 --only

test('5) --only 只应用指定 id', () => {
  const root = makeCopy();
  const file = writeDraftFile(root, draft({
    actions: [
      action({ action: 'CREATE', memory: mem({ 标题: '第一个新条目' }) }),
      action({ action: 'CREATE', memory: mem({ 标题: '第二个新条目' }) }),
    ],
  }));

  // 先 dry-run 拿分配到的 id
  const preview = applyDraft({ draftFile: file, rootDir: root, apply: false, log: quiet });
  const ids = preview.results.filter((x) => x.status === 'dry-run').map((x) => x.id);
  assert.equal(ids.length, 2);

  const before = snapshot(root);
  const r = applyDraft({ draftFile: file, rootDir: root, apply: true, only: [ids[1]], log: quiet });
  assert.equal(r.ok, true);
  assert.equal(r.results.filter((x) => x.status === 'written').length, 1);
  assert.ok(fs.existsSync(entryPath(root, ids[1])), '被选中的条目没写');
  assert.ok(!fs.existsSync(entryPath(root, ids[0])), '没被选中的条目居然写了');
  assert.deepEqual(snapshot(root).index, before.index, '索引不该只加未选中的行');
  assert.equal(snapshot(root)[`entries/${ids[0]}.md`], undefined);
});

// ---------------------------------------------------------------- 6 selfcheck 不 OK

test('6) selfcheck 不 OK 时拒绝写', () => {
  const root = makeCopy({ broken: true });
  const file = writeDraftFile(root, draft({
    actions: [action({ action: 'CREATE', memory: mem({ 标题: '不该写进去' }) })],
  }));
  const before = snapshot(root);

  assert.throws(
    () => applyDraft({ draftFile: file, rootDir: root, apply: true, log: quiet }),
    (err) => err instanceof DraftError && err.code === 'SELFCHECK_NOT_OK',
  );
  const after = snapshot(root);
  assert.equal(after['entries/20261130-001.md'], undefined);
  assert.equal(after.index, before.index, 'selfcheck 不 OK 却动了索引');
});

// ---------------------------------------------------------------- 7 写失败不留半成品

test('7) 写失败时不留半成品（条目不在、索引不变）', () => {
  const root = makeCopy();
  const file = writeDraftFile(root, draft({
    actions: [action({ action: 'CREATE', memory: mem({ 标题: '索引会失败' }) })],
  }));

  const before = snapshot(root);
  process.env.MEMORY_ENGINE_FAIL = 'index-write';
  let r;
  try {
    r = applyDraft({ draftFile: file, rootDir: root, apply: true, log: quiet });
  } finally {
    delete process.env.MEMORY_ENGINE_FAIL;
  }

  assert.equal(r.ok, false);
  const failed = r.results[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result.rolledBack, true, '条目没有回滚');
  assert.equal(snapshot(root).index, before.index, '索引变了');
  const entries = fs.readdirSync(path.join(root, 'entries')).sort();
  assert.deepEqual(entries, [`${ID_A}.md`, `${ID_B}.md`], '留下了半成品条目');
});

// ---------------------------------------------------------------- 8 草稿损坏

test('8) 草稿文件损坏时给明确错误', () => {
  const root = makeCopy();
  const bad = path.join(root, 'bad.json');
  fs.writeFileSync(bad, '{ 这不是 JSON', 'utf8');

  assert.throws(
    () => applyDraft({ draftFile: bad, rootDir: root, apply: false, log: quiet }),
    (err) => err instanceof DraftError && err.code === 'BAD_DRAFT' && /合法 JSON/.test(err.message),
  );

  // 校验没过（validation.ok=false）的草稿也必须拒收
  const rejected = writeDraftFile(root, draft({
    ok: false,
    actions: [action({ action: 'CREATE', memory: mem() })],
  }), 'rejected.json');
  assert.throws(
    () => applyDraft({ draftFile: rejected, rootDir: root, apply: false, log: quiet }),
    (err) => err instanceof DraftError && err.code === 'DRAFT_REJECTED',
  );

  // 文件不存在
  assert.throws(
    () => applyDraft({ draftFile: path.join(root, 'nope.json'), rootDir: root, apply: false, log: quiet }),
    (err) => err instanceof DraftError && err.code === 'DRAFT_UNREADABLE',
  );
});

// ---------------------------------------------------------------- 9 UPDATE 成功

test('9) UPDATE 走 expectedHash 链式事务：条目与索引都变，hash 前后可对', () => {
  const root = makeCopy();
  const beforeHash = hashOf(entryPath(root, ID_A));
  const file = writeDraftFile(root, draft({
    actions: [action({
      action: 'UPDATE', target_id: ID_A,
      expected_hash: beforeHash.slice(0, 12), // 草稿里带的是 12 位前缀
      memory: mem({ 标题: '新口径：所有报告都算误差范围', 类型: '决策', 正文: '2026-11-30 改口：以后一律算。' }),
    })],
  }), 'update.json');

  const r = applyDraft({ draftFile: file, rootDir: root, apply: true, log: quiet });
  assert.equal(r.ok, true, JSON.stringify(r.results[0]));
  const w = r.results[0];
  assert.equal(w.status, 'written');
  assert.notEqual(w.result.entryHashAfter, beforeHash);

  const text = readText(entryPath(root, ID_A));
  assert.match(text, /新口径：所有报告都算误差范围/);
  assert.match(text, /以后一律算/);
  assert.equal(hashOf(entryPath(root, ID_A)), w.result.entryHashAfter, '磁盘 hash 与返回值不一致');
  assert.match(indexText(root), new RegExp(`${ID_A} \\| 新口径：所有报告都算误差范围`), '索引行没更新');
  // 另一条条目不能被动
  assert.match(readText(entryPath(root, ID_B)), /示例库已迁移/);
});
