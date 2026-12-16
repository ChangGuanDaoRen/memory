// retrieve.test.mjs — 零依赖测试：node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { terms } from '../src/tokenize.mjs';
import { buildIndex, search } from '../src/retrieve.mjs';

/** 临时目录里造一个最小记忆库（只写临时区，绝不碰真实库） */
function makeFixture({ indexLines = [], entries }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-retrieve-test-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.md'), indexLines.join('\n') + '\n', 'utf8');
  for (const [rel, text] of Object.entries(entries)) {
    fs.writeFileSync(path.join(root, 'entries', rel), text, 'utf8');
  }
  return root;
}

const CORPUS = makeFixture({
  indexLines: [
    '- 2026-01-01 20260101-001 | 金属腐蚀的观察 | 事实 | 示例用途',
    '- 2026-01-01 20260101-002 | 腐蚀防护方法 | 事实 | 示例用途',
    '- 2026-01-01 20260101-003 | 缝隙腐蚀条件 | 事实 | 示例用途',
    '- 2026-01-01 20260101-004 | 系统设计记录 | 事实 | 示例用途',
    '- 2026-01-01 20260101-005 | 实验记录规范 | 事实 | 示例用途',
    '- 2026-01-01 20260101-006 | 术语约定 | 事实 | 示例用途',
  ],
  entries: {
    '20260101-001.md': '# 20260101-001\n\n日期：2026-01-01\n标题：金属腐蚀的观察\n\n金属在潮湿环境中会出现表面腐蚀，需要记录观察结果。\n',
    '20260101-002.md': '# 20260101-002\n\n日期：2026-01-01\n标题：腐蚀防护方法\n\n金属腐蚀可以通过涂层与阴极保护减缓，常见于海洋环境。\n',
    '20260101-003.md': '# 20260101-003\n\n日期：2026-01-01\n标题：缝隙腐蚀条件\n\n缝隙里氧浓度低，腐蚀会更快，设计时需留出排水间隙。\n',
    '20260101-004.md': '# 20260101-004\n\n日期：2026-01-01\n标题：系统设计记录\n\n系统设计分为数据、接口与验证三个部分，接口要保持稳定。\n',
    '20260101-005.md': '# 20260101-005\n\n日期：2026-01-01\n标题：实验记录规范\n\n实验记录要写明日期、条件与原始读数，便于复核。\n',
    '20260101-006.md': '# 20260101-006\n\n日期：2026-01-01\n标题：术语约定\n\n同一文档里术语保持一致，首次出现时给出定义。\n',
  },
});

// 1) 分词：中文出二元组
test('1 terms 含二元组', () => {
  const ts = terms('金属腐蚀');
  assert.ok(ts.includes('金属'));
  assert.ok(ts.includes('腐蚀'));
});

// 2) 示例库上能查到东西
test('2 search(金属腐蚀) top3 非空', () => {
  const index = buildIndex({ rootDir: CORPUS });
  const res = search({ index, query: '金属腐蚀', topK: 3 });
  assert.ok(res.length > 0);
  assert.ok(res.length <= 3);
  for (const r of res) assert.ok(r.score > 0);
});

// 3a) 乱码查询照样返回结果（不硬过滤），但 top1 的 idfCoverage 低于真查询
test('3a 低覆盖查询 top1 idfCoverage 低于真查询', () => {
  const index = buildIndex({ rootDir: CORPUS });
  const top1Cov = (q) => {
    const res = search({ index, query: q, topK: 5 });
    return res.length === 0 ? 0 : res[0].idfCoverage;
  };
  const junk = top1Cov('金属与术语');
  const real = top1Cov('金属腐蚀');
  assert.ok(junk > 0, `乱码查询仍应有结果（不过滤），实际 top1 coverage=${junk}`);
  assert.ok(real > junk, `真查询 top1 应高于乱码：real=${real.toFixed(4)} junk=${junk.toFixed(4)}`);
});

// 3b) idfCoverage 是比例，必须落在 0~1 之间
test('3b idfCoverage 落在 0~1 之间', () => {
  const index = buildIndex({ rootDir: CORPUS });
  for (const q of ['金属腐蚀', '系统怎么设计', '完全不存在的乱码xyzqqq', '我的示例任务要做到什么程度']) {
    for (const r of search({ index, query: q, topK: 50 })) {
      assert.ok(Number.isFinite(r.idfCoverage), `idfCoverage 应为数字：${q} / ${r.id}`);
      assert.ok(r.idfCoverage >= 0 && r.idfCoverage <= 1, `idfCoverage 越界：${q} / ${r.id} = ${r.idfCoverage}`);
    }
  }
});

// 3c) minCoverage: 0 与不传该参数等价（默认就是不过滤）
test('3c minCoverage: 0 与不传参数返回条数一致', () => {
  const index = buildIndex({ rootDir: CORPUS });
  for (const q of ['金属腐蚀', '我的示例任务要做到什么程度', '完全不存在的乱码xyzqqq']) {
    const a = search({ index, query: q, topK: 1000 });
    const b = search({ index, query: q, topK: 1000, minCoverage: 0 });
    assert.equal(b.length, a.length, `条数应一致：${q}`);
    assert.deepEqual(b.map((r) => r.id), a.map((r) => r.id), `顺序应一致：${q}`);
  }
});

// 4) 标题命中 > 正文命中（同等情形）
test('4 标题权重高于正文权重', () => {
  const root = makeFixture({
    entries: {
      '20260101-001.md': '# 20260101-001\n\n日期：2026-01-01\n标题：金属腐蚀\n\n这一段正文故意不写关键词，只写别的内容。\n',
      '20260101-002.md': '# 20260101-002\n\n日期：2026-01-01\n标题：关于别的东西\n\n这一段正文里写了金属腐蚀这几个字，题目没有。\n',
    },
  });
  const index = buildIndex({ rootDir: root });
  const res = search({ index, query: '金属腐蚀', topK: 10 });
  const a = res.find((r) => r.id === '20260101-001');
  const b = res.find((r) => r.id === '20260101-002');
  assert.ok(a && b, '两条都应命中');
  assert.ok(a.score > b.score, `标题命中 ${a.score} 应大于正文命中 ${b.score}`);
});

// 5) snippet 含命中词
test('5 snippet 含命中词', () => {
  const root = makeFixture({
    entries: {
      '20260102-001.md': '# 20260102-001\n\n日期：2026-01-02\n标题：材料笔记\n\n在潮湿环境里，金属腐蚀往往从表面开始，随后扩展成缝隙腐蚀。\n',
    },
  });
  const index = buildIndex({ rootDir: root });
  const [r] = search({ index, query: '金属腐蚀', topK: 5 });
  assert.ok(r, '应有命中');
  assert.ok(r.snippet.length > 0, 'snippet 不应为空');
  const ts = terms('金属腐蚀').filter((t) => r.snippet.includes(t));
  assert.ok(ts.length > 0, `snippet 应含命中词，实际：${r.snippet}`);
});

// 6) topK 生效
test('6 topK 生效', () => {
  const index = buildIndex({ rootDir: CORPUS });
  const all = search({ index, query: '金属腐蚀', topK: 100 });
  assert.ok(all.length >= 2);
  const two = search({ index, query: '金属腐蚀', topK: 2 });
  assert.equal(two.length, Math.min(2, all.length));
  assert.deepEqual(two.map((r) => r.id), all.slice(0, 2).map((r) => r.id));
});

// 7) 查询里重复词不影响排序
test('7 查询重复词只算一次', () => {
  const index = buildIndex({ rootDir: CORPUS });
  const once = search({ index, query: '金属腐蚀', topK: 10 });
  const thrice = search({ index, query: '金属腐蚀 金属腐蚀 金属腐蚀', topK: 10 });
  assert.deepEqual(thrice.map((r) => r.id), once.map((r) => r.id));
  for (let i = 0; i < once.length; i++) {
    assert.ok(Math.abs(thrice[i].score - once[i].score) < 1e-9);
  }
});

// 8) 空查询返回 []
test('8 空查询返回空数组', () => {
  const index = buildIndex({ rootDir: CORPUS });
  for (const q of ['', '   ', '，。！？']) {
    assert.deepEqual(search({ index, query: q }), []);
  }
});

// ===== 以下 4 条为 coverage（查询覆盖率）补充测试 =====

// 9) coverage 在 0~1 之间
test('9 coverage 落在 0~1 之间', () => {
  const index = buildIndex({ rootDir: CORPUS });
  for (const q of ['金属腐蚀', '系统怎么设计', '完全不存在的乱码xyzqqq']) {
    for (const r of search({ index, query: q, topK: 50 })) {
      assert.ok(Number.isFinite(r.coverage), `coverage 应为数字：${q} / ${r.id}`);
      assert.ok(r.coverage >= 0 && r.coverage <= 1, `coverage 越界：${q} / ${r.id} = ${r.coverage}`);
    }
  }
});

// 10) 查询词全部命中时 coverage 接近 1
test('10 全命中的查询 coverage 接近 1', () => {
  const root = makeFixture({
    entries: {
      '20260103-001.md': '# 20260103-001\n\n日期：2026-01-03\n标题：材料笔记\n\n金属腐蚀在潮湿环境里很常见。\n',
    },
  });
  const index = buildIndex({ rootDir: root });
  const [r] = search({ index, query: '金属腐蚀', topK: 5 });
  assert.ok(r, '应有命中');
  assert.ok(Math.abs(r.coverage - 1) < 1e-9, `全命中 coverage 应等于 1，实际 ${r.coverage}`);
});

// 11) 乱码查询的 coverage 明显低于真查询（用实测最大值比较）
test('11 乱码查询 coverage 低于真查询', () => {
  const index = buildIndex({ rootDir: CORPUS });
  const maxCov = (q) => {
    const all = search({ index, query: q, topK: 1000 });
    return all.length === 0 ? 0 : Math.max(...all.map((r) => r.coverage));
  };
  const real = maxCov('金属腐蚀');
  const junk = maxCov('完全不存在的乱码xyzqqq');
  const none = maxCov('示例冷门主题与另一个概念的关系');
  assert.ok(real > junk, `真查询 coverage 应高于乱码：real=${real} junk=${junk}`);
  assert.ok(real - junk > 0.2, `差距应明显：real=${real} junk=${junk}`);
  assert.ok(junk < 1, `乱码不应全命中：${junk}`);
  assert.ok(none < real, `真词无答案 coverage 应低于真查询：none=${none} real=${real}`);
});

// 12) matchedTerms 是查询词的子集，不含文档独有的词
test('12 matchedTerms 只含查询词', () => {
  const index = buildIndex({ rootDir: CORPUS });
  for (const q of ['金属腐蚀', '系统怎么设计', '完全不存在的乱码xyzqqq']) {
    const qSet = new Set(terms(q));
    for (const r of search({ index, query: q, topK: 30 })) {
      assert.ok(Array.isArray(r.matchedTerms), 'matchedTerms 应为数组');
      assert.ok(r.matchedTerms.length <= 10, `最多 10 个，实际 ${r.matchedTerms.length}`);
      for (const t of r.matchedTerms) {
        assert.ok(qSet.has(t), `matchedTerms 含查询之外的词：${t}（查询 ${q}）`);
      }
    }
  }
});
