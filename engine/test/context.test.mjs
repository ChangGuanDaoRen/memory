// context.test.mjs — get_context 的零依赖测试：node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getContext, estimateTokens, SCHEMA_VERSION, topicTermsOf } from '../src/context.mjs';
import { buildIndex, search } from '../src/retrieve.mjs';
import { loadAll } from '../src/parse.mjs';

/** 临时目录里造一个最小记忆库（只写临时区，绝不碰真实库） */
function makeFixture({ indexLines = [], entries }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-context-test-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.md'), indexLines.join('\n') + '\n', 'utf8');
  for (const [rel, text] of Object.entries(entries)) {
    fs.writeFileSync(path.join(root, 'entries', rel), text, 'utf8');
  }
  return root;
}

/** 两个关于腐蚀的示例条目，正文短，用来测低分与预算 */
function corrosionFixture() {
  return makeFixture({
    indexLines: [
      '- 2026-01-01 20260101-001 | 海水里孔蚀的观察 | 事实 | 免得重复做实验',
      '- 2026-01-01 20260101-002 | 缝隙腐蚀的条件 | 事实 | 免得重复做实验',
    ],
    entries: {
      '20260101-001.md':
        '# 20260101-001\n\n日期：2026-01-01\n标签：事实\n为什么记：免得重复做实验\n标题：海水里孔蚀的观察\n\n海水里金属的表面会先出现小孔，随后扩展。\n',
      '20260101-002.md':
        '# 20260101-002\n\n日期：2026-01-01\n标签：事实\n为什么记：免得重复做实验\n标题：缝隙腐蚀的条件\n\n缝隙里氧浓度低，腐蚀会更快。\n',
    },
  });
}

/** 通用示例库：不依赖任何外部数据，覆盖预算、范围与主题词测试 */
function sampleCorpus() {
  const pad = '这一段是用于测试预算装箱的补充说明文字，内容保持通用。';
  const entries = [
    ['20260101-001', '海水里孔蚀的观察', '事实', '免得重复做实验', `海水里金属的表面会先出现小孔，随后扩展成孔蚀。${pad}${pad}`],
    ['20260101-002', '缝隙腐蚀的条件', '事实', '免得重复做实验', `缝隙里氧浓度低，腐蚀会更快。${pad}${pad}`],
    ['20260101-003', '金属腐蚀的防护', '事实', '选择防护方案时参考', `金属腐蚀可以通过涂层与阴极保护减缓，常见于潮湿环境。${pad}${pad}`],
    ['20260101-004', '实验数据记录规范', '事实', '整理记录时参考', `实验记录要写明日期、条件与原始读数，便于复核。${pad}${pad}`],
    ['20260101-005', '报告写作偏好', '偏好', '写报告时保持风格一致', `报告先给结论，再给依据与边界。${pad}${pad}`],
    ['20260101-006', '项目进度安排', '决策', '安排后续工作时参考', `项目分为调研、实现、验证三个阶段，每阶段留出检查时间。${pad}${pad}`],
    ['20260101-007', '术语使用约定', '事实', '避免文档术语混乱', `同一文档里术语保持一致，首次出现时给出定义。${pad}${pad}`],
    ['20260101-008', '工具配置备忘', '事实', '配置环境时参考', `工具配置放在本地配置文件，不写进代码仓库。${pad}${pad}`],
  ];
  return makeFixture({
    indexLines: entries.map(([id, title, type, why]) => `- 2026-01-01 ${id} | ${title} | ${type} | ${why}`),
    entries: Object.fromEntries(entries.map(([id, title, type, why, body]) => [
      `${id}.md`,
      `# ${id}\n\n日期：2026-01-01\n标签：${type}\n为什么记：${why}\n标题：${title}\n\n${body}\n`,
    ])),
  });
}

const SAMPLE_ROOT = sampleCorpus();
const REAL_TASK = '准备一份关于金属腐蚀的汇报';

// 1) 返回结构逐字段符合 schema
test('1 返回结构逐字段符合 schema', () => {
  const r = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 3000 });
  assert.deepEqual(
    Object.keys(r).sort(),
    ['context_summary', 'memories', 'omitted', 'request', 'schema_version', 'warnings'],
  );
  assert.equal(r.schema_version, SCHEMA_VERSION);
  assert.equal(r.schema_version, 'memory-context/1.0');

  assert.deepEqual(Object.keys(r.request).sort(), ['budget', 'generated_at', 'task', 'used_tokens']);
  assert.equal(r.request.task, REAL_TASK);
  assert.equal(r.request.budget, 3000);
  assert.ok(Number.isInteger(r.request.used_tokens));
  assert.ok(!Number.isNaN(Date.parse(r.request.generated_at)), 'generated_at 应是 ISO 时间');

  assert.equal(typeof r.context_summary, 'string');
  assert.ok(Array.isArray(r.warnings));
  assert.deepEqual(Object.keys(r.omitted).sort(), ['count', 'reason']);
  assert.ok(Number.isInteger(r.omitted.count));

  assert.ok(r.memories.length > 0, '示例查询应有结果');
  for (const m of r.memories) {
    assert.deepEqual(
      Object.keys(m).sort(),
      ['body', 'id', 'retrieval', 'source', 'state', 'title', 'type', 'why_remember'],
    );
    for (const k of ['idf_coverage', 'matched_by', 'matched_terms', 'score', 'topic_terms_hit']) {
      assert.ok(k in m.retrieval, `retrieval 缺少必需键 ${k}`);
    }
    assert.deepEqual(
      Object.keys(m.state).sort(),
      ['age_days', 'confidence', 'freshness', 'freshness_source', 'importance', 'last_confirmed_at', 'status'],
    );
    assert.ok(m.state.freshness >= 0 && m.state.freshness <= 1, `freshness 越界：${m.state.freshness}`);
    assert.ok(m.state.age_days === null || m.state.age_days >= 0, `age_days 非法：${m.state.age_days}`);
    assert.ok(['date', 'mtime', 'none'].includes(m.state.freshness_source));
    assert.equal(typeof m.retrieval.score, 'number');
    assert.equal(typeof m.retrieval.idf_coverage, 'number');
    assert.ok(Array.isArray(m.retrieval.matched_terms));
    assert.deepEqual(m.retrieval.matched_by, ['keyword']);
  }
});

// 2) 正文与磁盘文件逐字相同（不摘要、不改写、不截断）
test('2 正文与磁盘原文逐字相同', () => {
  const r = getContext({ rootDir: SAMPLE_ROOT, task: '金属腐蚀', budget: 3000 });
  assert.ok(r.memories.length > 0, '应有结果');
  const m = r.memories[0];
  const file = path.join(SAMPLE_ROOT, 'entries', `${m.id}.md`);
  assert.ok(fs.existsSync(file), `应能找到 ${m.id}.md`);
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(typeof m.body, 'string');
  assert.ok(m.body.length > 0, '正文不应为空');
  assert.ok(raw.includes(m.body), '正文应是磁盘文件的连续原文片段');
  assert.ok(raw.trimEnd().endsWith(m.body), '正文应原样到文件末尾，未被截断');
});

// 3) 预算很小时 omitted.count > 0
test('3 小预算时 omitted.count > 0', () => {
  const r = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 60 });
  assert.ok(r.omitted.count > 0, `omitted.count 应大于 0，实际 ${r.omitted.count}`);
  assert.equal(r.omitted.reason, 'budget');
});

// 4) 预算够大时条数增加
test('4 预算变大后返回条数增加', () => {
  const small = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 300 });
  const big = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 12000 });
  assert.ok(big.memories.length > small.memories.length,
    `大预算条数应更多：small=${small.memories.length} big=${big.memories.length}`);
  assert.ok(big.omitted.count < small.omitted.count);
});

// 5) 空查询 / 无命中 → no_match
test('5 空查询 warnings 含 no_match', () => {
  for (const task of ['', '   ', '，。！？']) {
    const r = getContext({ rootDir: SAMPLE_ROOT, task, budget: 2000 });
    assert.equal(r.memories.length, 0);
    assert.ok(r.warnings.includes('no_match'), `应含 no_match：${JSON.stringify(task)}`);
    assert.equal(r.omitted.count, 0);
  }
});

// 6) 低分时 warnings 含 low_confidence
test('6 低分时 warnings 含 low_confidence', () => {
  const root = corrosionFixture();
  const r = getContext({ rootDir: root, task: '腐蚀', budget: 3000 });
  assert.ok(r.memories.length > 0, '应有命中');
  assert.ok(r.memories[0].retrieval.score < 8, `top1 分数应低于 8，实际 ${r.memories[0].retrieval.score}`);
  assert.ok(r.warnings.includes('low_confidence'), `应含 low_confidence：${JSON.stringify(r.warnings)}`);
});

// 7) state.confidence 是 null，不是 0 / false
test('7 state 无依据字段一律 null', () => {
  const r = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 8000 });
  assert.ok(r.memories.length > 0);
  for (const m of r.memories) {
    assert.equal(m.state.confidence, null);
    assert.equal(m.state.last_confirmed_at, null);
    assert.ok(m.state.importance === null || typeof m.state.importance === 'number');
    assert.ok(m.state.status === null || typeof m.state.status === 'string');
    assert.notEqual(m.state.confidence, 0);
    assert.notEqual(m.state.confidence, false);
  }
});

// 8) 至少返回 1 条（除非完全无命中）
test('8 有命中时至少返回 1 条', () => {
  for (const budget of [0, 1, 10, 200, 3000]) {
    const r = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget });
    assert.ok(r.memories.length >= 1, `budget=${budget} 时应至少 1 条`);
    for (const m of r.memories) assert.equal(typeof m.id, 'string');
  }
});

// 9) used_tokens 不超过 budget
test('9 used_tokens 不超过 budget', () => {
  for (const budget of [0, 50, 500, 2000, 3000, 20000]) {
    const r = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget });
    assert.ok(r.request.used_tokens <= budget,
      `budget=${budget} 时 used_tokens=${r.request.used_tokens} 越界`);
  }
});

// 10) 覆盖率太低 → weak_coverage（不硬过滤，只报警）
test('10 覆盖率低时 warnings 含 weak_coverage', () => {
  const r = getContext({ rootDir: SAMPLE_ROOT, task: '孔蚀术语约定系统设计实验记录项目进度报告写作防护方法', budget: 2000 });
  assert.ok(r.memories.length > 0, '不硬过滤，仍应有结果');
  assert.ok(r.memories[0].retrieval.idf_coverage < 0.25,
    `top1 idf_coverage 应低于 0.25，实际 ${r.memories[0].retrieval.idf_coverage}`);
  assert.ok(r.warnings.includes('weak_coverage'), `应含 weak_coverage：${JSON.stringify(r.warnings)}`);
});

// 11) 预算装不下 top1 → budget_too_small，仍给标题与 why
test('11 预算装不下 top1 时给标题与 why', () => {
  const r = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 5 });
  assert.ok(r.warnings.includes('budget_too_small'), `应含 budget_too_small：${JSON.stringify(r.warnings)}`);
  assert.equal(r.memories.length, 1);
  const m = r.memories[0];
  assert.equal(typeof m.title, 'string');
  assert.ok(m.title.length > 0);
  assert.equal(typeof m.why_remember, 'string');
  assert.equal(m.body, null, '装不下时正文不截断，直接 null');
  assert.ok(r.omitted.count > 0);
});

// 12) scope / minScore 生效
test('12 scope 与 minScore 能收窄结果', () => {
  const byType = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 20000, scope: '事实' });
  assert.ok(byType.memories.length > 0);
  for (const m of byType.memories) assert.equal(m.type, '事实');

  const strict = getContext({ rootDir: SAMPLE_ROOT, task: REAL_TASK, budget: 20000, minScore: 1e6 });
  assert.equal(strict.memories.length, 0);
  assert.ok(strict.warnings.includes('no_match'));
});

// 13) token 估算：中文按字、非中文按 1/4，再乘 1.1
test('13 estimateTokens 按保守口径估算', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('记忆库'), Math.ceil(3 * 1.1));
  assert.equal(estimateTokens('abcd'), Math.ceil((4 / 4) * 1.1));
  assert.equal(estimateTokens('中文ab'), Math.ceil((2 + 2 / 4) * 1.1));
});

// 14) 标题退化（title === id）时，索引里用 index.md 一句话当标题参与打分
test('14 标题退化时 title_source 回退到 index', () => {
  const root = makeFixture({
    indexLines: ['- 2026-01-01 20260101-001 | 海水里孔蚀的观察 | 事实 | 免得重复做实验'],
    entries: {
      '20260101-001.md':
        '# 20260101-001\n\n日期：2026-01-01\n标签：事实\n为什么记：免得重复做实验\n\n海水里金属的表面会先出现小孔，随后扩展。\n',
    },
  });
  const index = buildIndex({ rootDir: root });
  const r = search({ index, query: '孔蚀', topK: 5 }).find((x) => x.id === '20260101-001');
  assert.ok(r, '应有命中');
  assert.equal(r.title_source, 'index');
  assert.equal(r.title, '海水里孔蚀的观察');
  const entry = loadAll(root).entries.find((e) => e.id === '20260101-001');
  assert.equal(entry.title, '20260101-001');
});

// 15) 标题字段有值时不退化，title_source 为 field
test('15 标题有值时 title_source 为 field', () => {
  const root = corrosionFixture();
  const index = buildIndex({ rootDir: root });
  const r = search({ index, query: '孔蚀', topK: 5 }).find((x) => x.id === '20260101-001');
  assert.ok(r, '应有命中');
  assert.equal(r.title_source, 'field');
  assert.equal(r.title, '海水里孔蚀的观察');
});

// 16) 查询全是虚字 → 过滤后没有主题词 → topic_miss
test('16 查询全是虚字时 topic_miss', () => {
  const r = getContext({ rootDir: SAMPLE_ROOT, task: '的了是我你', budget: 3000 });
  assert.ok(r.memories.length > 0, '不硬过滤，仍应有命中');
  assert.ok(r.warnings.includes('topic_miss'), `应含 topic_miss：${JSON.stringify(r.warnings)}`);
});

// 17) 虚字二元组（到什 / 我的）不作为主题词
test('17 虚字二元组不进 topic_terms_hit', () => {
  const task = '我的示例任务要做到什么程度';
  const index = buildIndex({ rootDir: SAMPLE_ROOT });
  const tts = topicTermsOf(index, task);
  assert.ok(!tts.includes('到什'), `到什 不应成为主题词：${tts.join(' ')}`);
  assert.ok(!tts.includes('我的'), `我的 不应成为主题词：${tts.join(' ')}`);
  const r = getContext({ rootDir: SAMPLE_ROOT, task, budget: 3000 });
  for (const m of r.memories) {
    assert.ok(!m.retrieval.topic_terms_hit.includes('到什'));
    assert.ok(!m.retrieval.topic_terms_hit.includes('我的'));
  }
});

// 18) 所有主题词 df=0 → topic_absent（库里没这个话题）
test('18 主题词全部 df=0 时 topic_absent', () => {
  const root = corrosionFixture();
  const r = getContext({ rootDir: root, task: '甲乙丙丁', budget: 3000 });
  assert.ok(r.warnings.includes('topic_absent'), `应含 topic_absent：${JSON.stringify(r.warnings)}`);
  assert.equal(r.memories.length, 0);
  assert.ok(r.warnings.includes('no_match'));
});

// 19) 有主题词但 top1 一个都没命中 → 只有 topic_miss，没有 topic_absent
test('19 top1 不命中主题词时只有 topic_miss', () => {
  const many = (w, n) => w.repeat(n);
  const root = makeFixture({
    indexLines: [
      '- 2026-02-01 20260201-001 | 甲乙 | 事实 | 测试',
      '- 2026-02-01 20260201-002 | 乙丙 | 事实 | 测试',
      '- 2026-02-01 20260201-003 | 甲乙 | 事实 | 测试',
    ],
    entries: {
      '20260201-001.md':
        `# 20260201-001\n\n日期：2026-02-01\n标签：事实\n为什么记：${many('甲乙', 6)}\n标题：${many('甲乙', 10)}\n类型：${many('甲乙', 3)}\n来源：${many('甲乙', 3)}\n\n${many('甲乙', 30)}\n`,
      '20260201-002.md':
        '# 20260201-002\n\n日期：2026-02-01\n标签：事实\n类型：乙丙丙丁丁戊\n为什么记：测试\n\n无关正文\n',
      '20260201-003.md': '# 20260201-003\n\n日期：2026-02-01\n标签：事实\n为什么记：测试\n\n甲乙\n',
    },
  });
  const r = getContext({ rootDir: root, task: '甲乙、乙丙、丙丁、丁戊', budget: 3000 });
  assert.ok(r.memories.length > 0, '不硬过滤，仍应有结果');
  const top1 = r.memories[0];
  assert.equal(top1.id, '20260201-001');
  assert.deepEqual(top1.retrieval.topic_terms_hit, [], 'top1 不应命中主题词');
  assert.ok(r.warnings.includes('topic_miss'), `应含 topic_miss：${JSON.stringify(r.warnings)}`);
  assert.ok(!r.warnings.includes('topic_absent'), `不应含 topic_absent：${JSON.stringify(r.warnings)}`);
});

// 20) 停用词（程度 / 什么 / 情况）不出现在 topic_terms_hit 里
test('20 停用词不进主题词', () => {
  const index = buildIndex({ rootDir: SAMPLE_ROOT });
  const task = '孔蚀到什么程度什么情况';
  const tts = topicTermsOf(index, task);
  for (const w of ['程度', '什么', '情况', '到什', '么程', '么情']) {
    assert.ok(!tts.includes(w), `${w} 不应成为主题词：${tts.join(' ')}`);
  }
  assert.ok(tts.includes('孔蚀'), `孔蚀 应是主题词：${tts.join(' ')}`);
  const r = getContext({ rootDir: SAMPLE_ROOT, task, budget: 3000 });
  assert.ok(r.memories.length > 0);
  for (const m of r.memories) {
    for (const w of ['程度', '什么', '情况']) {
      assert.ok(!m.retrieval.topic_terms_hit.includes(w), `${m.id} 的 topic_terms_hit 不应含 ${w}`);
    }
  }
});

// 21) 单字不参与主题词
test('21 单字不进主题词列表', () => {
  const index = buildIndex({ rootDir: SAMPLE_ROOT });
  for (const task of ['金属腐蚀', '孔蚀', '示例主题', '我的示例任务要做到什么程度']) {
    const tts = topicTermsOf(index, task);
    for (const t of tts) {
      assert.ok(!/^[\u4e00-\u9fa5]$/.test(t), `单字 ${t} 不应出现在主题词里（${task}）：${tts.join(' ')}`);
    }
  }
});

// 22) topK 只截检索候选，不改变排序；预算仍是最终闸门
test('22 topK 截候选，预算仍是最终闸门', () => {
  const task = '金属腐蚀';
  const full = getContext({ rootDir: SAMPLE_ROOT, task, budget: 20000 });
  assert.ok(full.memories.length >= 2);
  const capped = getContext({ rootDir: SAMPLE_ROOT, task, budget: 20000, topK: 2 });
  assert.ok(capped.memories.length <= 2);
  const head = capped.memories.map((m) => m.id);
  assert.deepEqual(head, full.memories.slice(0, head.length).map((m) => m.id));
  const dflt = getContext({ rootDir: SAMPLE_ROOT, task, budget: 20000, topK: 0 });
  assert.deepEqual(dflt.memories.map((m) => m.id), full.memories.map((m) => m.id));
});
