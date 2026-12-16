// lifecycle.test.mjs — 时间衰减与未提炼提示的零依赖测试：node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  freshnessOf,
  halfLifeOf,
  parseDateMs,
  entryDateOf,
  localDateKey,
  needsConsolidation,
  HALF_LIFE_BY_TYPE,
  DEFAULT_HALF_LIFE_DAYS,
} from '../src/lifecycle.mjs';
import { buildIndex, search } from '../src/retrieve.mjs';
import { getContext } from '../src/context.mjs';

/** 一个固定的“现在”：UTC 午夜，方便把年龄算成整天数 */
const NOW = Date.UTC(2026, 10, 30); // 2026-11-30T00:00:00Z
const MS_PER_DAY = 86400000;

/** 往过去推 n 天的 YYYY-MM-DD（UTC） */
function daysAgoKey(n, base = NOW) {
  return new Date(base - n * MS_PER_DAY).toISOString().slice(0, 10);
}

/** 临时目录里造一个最小记忆库（只写临时区，绝不碰真实库） */
function makeFixture({ indexLines = [], entries }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-lifecycle-test-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.md'), indexLines.join('\n') + '\n', 'utf8');
  for (const [rel, text] of Object.entries(entries)) {
    fs.writeFileSync(path.join(root, 'entries', rel), text, 'utf8');
  }
  return root;
}

/** 一条带日期与类型的条目文本 */
function entryText(id, { date, type = '事实', title = '金属腐蚀', body = '金属在潮湿环境里会腐蚀。' }) {
  return `# ${id}\n\n日期：${date}\n标签：${type}\n标题：${title}\n\n${body}\n`;
}

// 1) 事实类 24 天 → freshness ≈ 0.5
test('1 事实类 24 天 freshness ≈ 0.5', () => {
  const r = freshnessOf({ entry: { type: '事实', date: daysAgoKey(24) }, now: NOW });
  assert.equal(r.half_life_days, 24);
  assert.equal(r.age_days, 24);
  assert.equal(r.freshness_source, 'date');
  assert.ok(Math.abs(r.freshness - 0.5) < 0.001, `应为 0.5，实际 ${r.freshness}`);
  // 保留 3 位小数
  assert.equal(r.freshness, Number(r.freshness.toFixed(3)));
});

// 2) 禁止类任何天数 → freshness === 1
test('2 禁止类任何天数 freshness 恒为 1', () => {
  assert.equal(halfLifeOf('禁止'), Infinity);
  for (const days of [0, 1, 365, 3650]) {
    const r = freshnessOf({ entry: { type: '禁止', date: daysAgoKey(days) }, now: NOW });
    assert.equal(r.freshness, 1, `禁止类 ${days} 天应仍为 1，实际 ${r.freshness}`);
    assert.equal(r.age_days, days); // 年龄照样算，只是不参与衰减
  }
});

// 3) 决策类 45 天 → ≈ 0.5
test('3 决策类 45 天 freshness ≈ 0.5', () => {
  const r = freshnessOf({ entry: { type: '决策', date: daysAgoKey(45) }, now: NOW });
  assert.equal(r.half_life_days, HALF_LIFE_BY_TYPE['决策']);
  assert.ok(Math.abs(r.freshness - 0.5) < 0.001, `应为 0.5，实际 ${r.freshness}`);
});

// 3b) 偏好 120 天、未知类型 60 天、未来日期按 0 天
test('3b 偏好 120 天 / 未知 60 天 / 未来日期按 0 天', () => {
  const p = freshnessOf({ entry: { type: '偏好', date: daysAgoKey(120) }, now: NOW });
  assert.ok(Math.abs(p.freshness - 0.5) < 0.001, `偏好 120 天应 0.5，实际 ${p.freshness}`);

  const u = freshnessOf({ entry: { type: '未分类', date: daysAgoKey(60) }, now: NOW });
  assert.equal(u.half_life_days, DEFAULT_HALF_LIFE_DAYS);
  assert.ok(Math.abs(u.freshness - 0.5) < 0.001);

  const future = freshnessOf({ entry: { type: '事实', date: daysAgoKey(-10) }, now: NOW });
  assert.equal(future.age_days, 0, '未来日期应按 0 天算');
  assert.equal(future.freshness, 1);
});

// 4) 日期算不出来 → 用文件 mtime，freshness_source === 'mtime'
test('4 日期算不出来时用 mtime，freshness_source 为 mtime', () => {
  const root = makeFixture({
    indexLines: [`- 2026-11-30 20261130-900 | 金属腐蚀的老笔记 | 事实 | 免得重做`],
    entries: {
      '20261130-900.md': '# 20261130-900\n\n日期：不详\n标签：事实\n标题：金属腐蚀\n\n金属在潮湿环境里会腐蚀。\n',
    },
  });
  const file = path.join(root, 'entries', '20261130-900.md');

  const parsed = entryDateOf({ date: '不详', file });
  assert.equal(parsed.source, 'mtime');

  const r = freshnessOf({ entry: { type: '事实', date: '不详', file }, now: Date.now() });
  assert.equal(r.freshness_source, 'mtime');
  assert.ok(r.age_days !== null && r.age_days >= 0, `应按 mtime 算出年龄，实际 ${r.age_days}`);
  assert.ok(r.freshness > 0.99, `刚写的文件应几乎不衰减，实际 ${r.freshness}`);

  // 通过 getContext 也要能读到这个来源
  const ctx = getContext({ rootDir: root, task: '金属腐蚀', budget: 2000, now: Date.now() });
  const m = ctx.memories.find((x) => x.id === '20261130-900');
  assert.ok(m, '应有命中');
  assert.equal(m.state.freshness_source, 'mtime');
});

// 5) 旧条目排序靠后但仍在结果里（衰减不过滤）
test('5 旧条目排序靠后但仍在结果里', () => {
  const oldDate = daysAgoKey(120);
  const newDate = daysAgoKey(0);
  const root = makeFixture({
    entries: {
      '20260101-901.md': entryText('20260101-901', { date: oldDate }),
      '20261130-902.md': entryText('20261130-902', { date: newDate }),
    },
  });
  const index = buildIndex({ rootDir: root, now: NOW });
  const res = search({ index, query: '金属腐蚀', topK: 10 });
  assert.equal(res.length, 2, `旧条目不能因新鲜度低被过滤，实际 ${res.length} 条`);
  const old = res.find((r) => r.id === '20260101-901');
  const fresh = res.find((r) => r.id === '20261130-902');
  assert.ok(old && fresh, '两条都应返回');
  assert.equal(old.freshness, 0.031);
  assert.equal(fresh.freshness, 1);
  assert.ok(fresh.score > old.score, `新条目应排前：${fresh.score} vs ${old.score}`);
  // 保底系数：旧条目拿到的分数不低于原 BM25 的 70%
  assert.ok(old.score >= old.bm25_score * 0.7 - 1e-9);
  assert.ok(old.score < old.bm25_score);
  assert.equal(res[0].id, '20261130-902');
});

// 6) state.freshness 在 0~1 之间
test('6 state.freshness 落在 0~1 之间', () => {
  const root = makeFixture({
    indexLines: [
      `- ${daysAgoKey(0)} 20261130-903 | 金属腐蚀的新结论 | 事实 | 免得重做`,
      `- ${daysAgoKey(200)} 20260101-904 | 金属腐蚀的旧结论 | 事实 | 免得重做`,
    ],
    entries: {
      '20261130-903.md': entryText('20261130-903', { date: daysAgoKey(0) }),
      '20260101-904.md': entryText('20260101-904', { date: daysAgoKey(200) }),
    },
  });
  const ctx = getContext({ rootDir: root, task: '金属腐蚀', budget: 4000, now: NOW });
  assert.ok(ctx.memories.length >= 2, `两条都应在结果里，实际 ${ctx.memories.length}`);
  for (const m of ctx.memories) {
    assert.equal(typeof m.state.freshness, 'number');
    assert.ok(m.state.freshness >= 0 && m.state.freshness <= 1, `越界：${m.id} ${m.state.freshness}`);
    assert.equal(typeof m.state.age_days, 'number');
    assert.ok(['date', 'mtime', 'none'].includes(m.state.freshness_source));
  }
});

// 7) index 最新日期是昨天 → warnings 含 unconsolidated
test('7 index 最新日期是昨天 → warnings 含 unconsolidated', () => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const nowMs = now.getTime();
  const today = localDateKey(nowMs);
  const yesterday = localDateKey(nowMs - MS_PER_DAY);

  const root = makeFixture({
    indexLines: [`- ${yesterday} 20261129-905 | 金属腐蚀的昨天笔记 | 事实 | 免得重做`],
    entries: {
      '20261129-905.md': entryText('20261129-905', { date: yesterday }),
    },
  });
  assert.equal(needsConsolidation({ index: { items: [{ date: yesterday }] }, now: nowMs }), true);
  const ctx = getContext({ rootDir: root, task: '金属腐蚀', budget: 2000, now: nowMs });
  assert.ok(ctx.warnings.includes('unconsolidated'), `应含 unconsolidated：${JSON.stringify(ctx.warnings)}`);
  assert.ok(!ctx.warnings.includes('topic_absent'), '昨天刚写过，不该说库里没这个话题');
  assert.notEqual(yesterday, today);
});

// 8) index 最新日期是今天 → 不含 unconsolidated
test('8 index 最新日期是今天 → 不含 unconsolidated', () => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const nowMs = now.getTime();
  const today = localDateKey(nowMs);

  const root = makeFixture({
    indexLines: [`- ${today} 20261130-906 | 金属腐蚀的今天笔记 | 事实 | 免得重做`],
    entries: {
      '20261130-906.md': entryText('20261130-906', { date: today }),
    },
  });
  assert.equal(needsConsolidation({ index: { items: [{ date: today }] }, now: nowMs }), false);
  const ctx = getContext({ rootDir: root, task: '金属腐蚀', budget: 2000, now: nowMs });
  assert.ok(!ctx.warnings.includes('unconsolidated'), `不应含 unconsolidated：${JSON.stringify(ctx.warnings)}`);
});

// 9) 日期解析：多种写法都认，非法日期不认
test('9 日期解析认多种写法，非法日期返回 null', () => {
  const base = Date.UTC(2026, 10, 30);
  assert.equal(parseDateMs('2026-11-30'), base);
  assert.equal(parseDateMs('2026/11/30'), base);
  assert.equal(parseDateMs('2026.11.30'), base);
  assert.equal(parseDateMs('2026年11月30日'), base);
  assert.equal(parseDateMs('2026-11-14（邀请提出）／2026-11-15（确认）'), Date.UTC(2026, 10, 14));
  assert.equal(parseDateMs('不详'), null);
  assert.equal(parseDateMs('2026-02-31'), null);
  assert.equal(parseDateMs(null), null);
});

// 10) 空库 / 无 index 时不报 unconsolidated（空库不该说「没提炼」）
test('10 空 index 不报 unconsolidated', () => {
  assert.equal(needsConsolidation({ index: { items: [] }, now: NOW }), false);
  assert.equal(needsConsolidation({ index: null, now: NOW }), false);
});
