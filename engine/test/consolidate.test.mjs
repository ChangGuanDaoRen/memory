// consolidate.test.mjs — 每日提炼：提示词组装 + 模型输出硬校验（node:test）
// 不调模型、不写库：事件与目录都是手写的假数据；所有测试都只读临时目录。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ACTIONS, MEMORY_FIELDS, SCHEMA_VERSION, PROMPT_PATH,
  buildDailyPrompt, parseDailyResult, loadCatalog, renderCatalog, stripFences,
} from '../src/consolidate.mjs';
import { sha256 } from '../src/writer.mjs';

// ---------------------------------------------------------------- 假数据

const H006 = sha256('entry-006-v1');
const H010 = sha256('entry-010-v1');

const CATALOG = {
  items: [
    { id: '20261130-006', date: '2026-11-30', type: '决策', hash: H006, oneLine: '示例报告不算误差范围（推翻旧口径）' },
    { id: '20261130-010', date: '2026-11-30', type: '事实', hash: H010, oneLine: '示例库已迁移' },
  ],
  types: ['事实', '决策', '偏好', '禁止'],
};

const ev = (id, ts, role, kind, content) => ({ event_id: id, ts, role, kind, content });

const E_CREATE = ev('evt_d1_1_aaaaaa', '2026-12-01T09:00:00.000Z', 'user', 'user_message',
  '以后所有示例报告都先算误差范围，2026-12-01 起执行。');
const E_NOISE = ev('evt_d1_2_bbbbbb', '2026-12-01T09:05:00.000Z', 'user', 'user_message',
  '今天天气怎么样？');
const E_NOISE_REPLY = ev('evt_d1_3_cccccc', '2026-12-01T09:05:10.000Z', 'assistant', 'assistant_final',
  '今天晴，气温 12 度。');
const E_CONFLICT = ev('evt_d1_4_dddddd', '2026-12-01T10:00:00.000Z', 'user', 'user_message',
  '示例报告还是加上误差范围吧，11-30 那个决定作废。');
const EVENTS = [E_CREATE, E_NOISE, E_NOISE_REPLY, E_CONFLICT];

const body2000 = '字'.repeat(2000);
const body2001 = '字'.repeat(2001);

const mem = (over = {}) => ({
  标题: '示例报告一律先算误差范围',
  正文: '2026-12-01 用户明确要求：以后所有示例报告都先算误差范围，当天起执行。',
  类型: '决策',
  来源: '2026-12-01 用户原话（事件 evt_d1_1_aaaaaa）',
  为什么记: '下次写示例报告前先按这条加误差范围，避免再被用户纠正',
  ...over,
});

const base = (over = {}) => ({
  schema_version: SCHEMA_VERSION,
  date: '2026-12-01',
  actions: [],
  daily_summary: {
    personal_changes: [], project_updates: [], important_decisions: [],
    new_experiences: [], pending_items: [],
  },
  statistics: { created: 0, updated: 0, no_change: 0, archive_candidates: 0, needs_review: 0 },
  ...over,
});

const createAction = (over = {}) => ({
  action: 'CREATE', target_id: null, expected_hash: null,
  memory: mem(), evidence_event_ids: [E_CREATE.event_id], reason: '用户明确改规则并要求长期执行',
  ...over,
});

const one = (action, extra = {}) => {
  const s = base({ actions: [action], ...extra });
  const k = { CREATE: 'created', UPDATE: 'updated', NO_CHANGE: 'no_change', ARCHIVE_CANDIDATE: 'archive_candidates', NEEDS_REVIEW: 'needs_review' }[action.action];
  if (k) s.statistics[k] = 1;
  return s;
};

const ctx = () => ({ events: EVENTS, existingCatalog: CATALOG, date: '2026-12-01' });

const codes = (r) => r.errors.map((e) => e.code);
const has = (r, code) => codes(r).includes(code);

function parse(obj, c = ctx()) {
  return parseDailyResult(JSON.stringify(obj), c);
}

// ---------------------------------------------------------------- 提示词

test('buildDailyPrompt：日期/事件/目录/类型四块占位全部替换，目录只给摘要不给正文', () => {
  const out = buildDailyPrompt({ date: '2026-12-01', events: EVENTS, existingCatalog: CATALOG });

  assert.ok(out.prompt.length > 1500, `提示词太短：${out.prompt.length}`);
  assert.ok(!out.prompt.includes('{{'), '模板占位符没替换干净');
  assert.ok(out.prompt.includes('2026-12-01'));
  for (const e of EVENTS) assert.ok(out.prompt.includes(`[${e.event_id}]`), `缺事件 ${e.event_id}`);
  assert.ok(out.prompt.includes(`[${E_NOISE.event_id}]`) && out.prompt.includes('今天天气怎么样'));
  // 目录：id + 一句话 + 类型 + hash 前缀都在
  assert.ok(out.prompt.includes('20261130-006'));
  assert.ok(out.prompt.includes('示例报告不算误差范围'));
  assert.ok(out.prompt.includes(H006.slice(0, 12)), '目录行没有 hash 前缀，UPDATE 就无法核对');
  // 类型集合逐字出现
  for (const t of CATALOG.types) assert.ok(out.prompt.includes(t));
  // 五字段硬规则与五条铁律都在
  for (const f of MEMORY_FIELDS) assert.ok(out.prompt.includes(f), `提示词缺字段名 ${f}`);
  assert.ok(out.prompt.includes('不许自动覆盖'));
  assert.deepEqual(out.meta.eventIds, EVENTS.map((e) => e.event_id));
  assert.equal(out.meta.catalogCount, 2);
  assert.deepEqual(out.meta.types, CATALOG.types);
  assert.ok(out.meta.approxTokens > 0);
});

test('buildDailyPrompt：坏入参直接抛错（不生成半成品提示词）', () => {
  assert.throws(() => buildDailyPrompt({ date: '2026/12/01', events: [] }), /YYYY-MM-DD/);
  assert.throws(() => buildDailyPrompt({ date: '2026-12-01', events: 'x' }), /数组/);
  assert.throws(() => buildDailyPrompt({ date: '2026-12-01', events: [{ ts: 'x' }] }), /event_id/);
});

test('renderCatalog / stripFences：空目录占位、围栏剥壳不改内容', () => {
  assert.equal(renderCatalog({ items: [], types: [] }), '（记忆库为空）');
  assert.equal(stripFences('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripFences('```\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripFences('  {"a":1}  '), '{"a":1}');
  // 围栏外夹带解释文字：原样返回，交给 JSON 解析去失败，不做"尽力而为"的抽取
  assert.equal(stripFences('这是结果：\n```json\n{"a":1}\n```'), '这是结果：\n```json\n{"a":1}\n```');
});

// ---------------------------------------------------------------- 通过路径

test('1. 合法 CREATE 的 JSON 通过，且字段原样返回（不补、不改写）', () => {
  const raw = JSON.stringify(one(createAction()));
  const r = parseDailyResult(raw, ctx());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.data.actions[0].action, 'CREATE');
  assert.deepEqual(Object.keys(r.data.actions[0].memory).sort(), [...MEMORY_FIELDS].sort());
  assert.equal(r.data.actions[0].memory['正文'], mem()['正文']);
  assert.equal(r.data.actions[0].target_id, null);
});

test('2. 带 markdown 围栏的 JSON 也能通过（模型最常见的包装）', () => {
  const raw = '```json\n' + JSON.stringify(one(createAction()), null, 2) + '\n```';
  const r = parseDailyResult(raw, ctx());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.data.actions[0].action, 'CREATE');
  // 围栏里外加解释文字则不通过
  const wrapped = '好的，结果如下：\n```json\n' + JSON.stringify(one(createAction())) + '\n```\n以上。';
  assert.equal(parseDailyResult(wrapped, ctx()).ok, false);
});

// ---------------------------------------------------------------- 拒绝路径

test('3. 五字段多一个 → 拒绝（MEMORY_FIELD_COUNT + MEMORY_FIELD_EXTRA）', () => {
  const a = createAction({ memory: { ...mem(), 备注: '顺手加的' } });
  const r = parse(one(a));
  assert.equal(r.ok, false);
  assert.equal(r.data, null);
  assert.ok(has(r, 'MEMORY_FIELD_COUNT'));
  assert.ok(has(r, 'MEMORY_FIELD_EXTRA'));
  assert.ok(r.errors.some((e) => e.message.includes('备注')));
});

test('4. 五字段少一个 → 拒绝（MEMORY_FIELD_COUNT + MEMORY_FIELD_MISSING）', () => {
  const m = mem();
  delete m['为什么记'];
  const r = parse(one(createAction({ memory: m })));
  assert.equal(r.ok, false);
  assert.ok(has(r, 'MEMORY_FIELD_COUNT'));
  assert.ok(has(r, 'MEMORY_FIELD_MISSING'));
  assert.ok(r.errors.some((e) => e.message.includes('为什么记')));
});

test('5. action 是非法值 → 拒绝（BAD_ACTION_VALUE）', () => {
  const r = parse(one(createAction({ action: 'MERGE' })));
  assert.equal(r.ok, false);
  assert.ok(has(r, 'BAD_ACTION_VALUE'));
  assert.deepEqual(codes(r), ['BAD_ACTION_VALUE']);
});

test('6. UPDATE 但 target_id 不存在 → 拒绝（UPDATE_UNKNOWN_TARGET）', () => {
  const a = createAction({
    action: 'UPDATE', target_id: '20261130-999', expected_hash: H006.slice(0, 12),
  });
  const r = parse(one(a));
  assert.equal(r.ok, false);
  assert.ok(has(r, 'UNKNOWN_TARGET'));
  assert.ok(has(r, 'UPDATE_UNKNOWN_TARGET'));
});

test('6b. UPDATE hash 与目录不符 → 拒绝（HASH_MISMATCH，防覆盖别人刚改的条目）', () => {
  const a = createAction({ action: 'UPDATE', target_id: '20261130-006', expected_hash: 'deadbeefdead' });
  const r = parse(one(a));
  assert.equal(r.ok, false);
  assert.ok(has(r, 'HASH_MISMATCH'));

  const good = createAction({ action: 'UPDATE', target_id: '20261130-006', expected_hash: H006.slice(0, 12) });
  assert.equal(parse(one(good)).ok, true);
});

test('7. evidence_event_ids 里有编造的 id → 拒绝（UNKNOWN_EVIDENCE）', () => {
  const a = createAction({ evidence_event_ids: [E_CREATE.event_id, 'evt_d1_9_ffffff'] });
  const r = parse(one(a));
  assert.equal(r.ok, false);
  assert.ok(has(r, 'UNKNOWN_EVIDENCE'));
  assert.ok(r.errors.some((e) => e.message.includes('evt_d1_9_ffffff')));
});

test('8. 类型不在现有集合 → 拒绝（BAD_TYPE）', () => {
  for (const t of ['观点', '事实 ', '偏好/事实']) {
    const r = parse(one(createAction({ memory: mem({ 类型: t }) })));
    assert.equal(r.ok, false, `类型 ${JSON.stringify(t)} 不该通过`);
    assert.ok(has(r, 'BAD_TYPE'));
  }
});

test('9. 正文超 2000 字符 → 拒绝；正好 2000 → 通过（边界）', () => {
  const over = parse(one(createAction({ memory: mem({ 正文: body2001 }) })));
  assert.equal(over.ok, false);
  assert.ok(has(over, 'BODY_TOO_LONG'));

  const edge = parse(one(createAction({ memory: mem({ 正文: body2000 }) })));
  assert.equal(edge.ok, true, JSON.stringify(edge.errors));
  assert.equal(Array.from(edge.data.actions[0].memory['正文']).length, 2000);
});

test('10. 空正文 / 纯空白正文 → 拒绝（EMPTY_BODY），且标题空也被拒', () => {
  for (const b of ['', '   ', '\n\t ']) {
    const r = parse(one(createAction({ memory: mem({ 正文: b }) })));
    assert.equal(r.ok, false);
    assert.ok(has(r, 'EMPTY_BODY'));
  }
  const noTitle = parse(one(createAction({ memory: mem({ 标题: '  ' }) })));
  assert.equal(noTitle.ok, false);
  assert.ok(has(noTitle, 'EMPTY_FIELD'));
});

// ---------------------------------------------------------------- 其它护栏

test('11. CREATE 带 target_id / expected_hash → 拒绝（不许冒充更新）', () => {
  const r = parse(one(createAction({ target_id: '20261130-006', expected_hash: H006.slice(0, 12) })));
  assert.equal(r.ok, false);
  assert.ok(has(r, 'CREATE_HAS_TARGET'));
  assert.ok(has(r, 'CREATE_HAS_HASH'));
});

test('12. 编造/残缺的证据结构 → 拒绝：缺 evidence、非数组、空串 id', () => {
  const missing = createAction();
  delete missing.evidence_event_ids;
  assert.ok(has(parse(one(missing)), 'NO_EVIDENCE'));

  assert.ok(has(parse(one(createAction({ evidence_event_ids: [] }))), 'NO_EVIDENCE'));
  assert.ok(has(parse(one(createAction({ evidence_event_ids: 'evt_d1_1_aaaaaa' }))), 'BAD_EVIDENCE'));
  assert.ok(has(parse(one(createAction({ evidence_event_ids: [''] }))), 'BAD_EVIDENCE'));
});

test('13. 顶层字段坏 / 非 JSON / 缺上下文 → 结构化拒绝，不抛异常', () => {
  assert.equal(parseDailyResult('', ctx()).ok, false);
  assert.ok(has(parseDailyResult('不是 JSON', ctx()), 'INVALID_JSON'));

  const badSchema = parse(one(createAction()), (() => { const c = ctx(); return c; })());
  assert.equal(badSchema.ok, true);
  const wrongVersion = parseDailyResult(JSON.stringify(base({ schema_version: 'v2', actions: [createAction()] })), ctx());
  assert.ok(has(wrongVersion, 'BAD_SCHEMA_VERSION'));

  const badDate = parseDailyResult(JSON.stringify(one(createAction(), { date: '2026/12/01' })), ctx());
  assert.ok(has(badDate, 'BAD_DATE'));

  const mismatch = parseDailyResult(JSON.stringify(one(createAction(), { date: '2026-12-02' })), ctx());
  assert.ok(has(mismatch, 'DATE_MISMATCH'));

  const noSummary = base({ actions: [createAction()] });
  delete noSummary.daily_summary;
  assert.ok(has(parse(noSummary), 'BAD_DAILY_SUMMARY'));

  const noStats = base({ actions: [createAction()] });
  delete noStats.statistics;
  assert.ok(has(parse(noStats), 'BAD_STATISTICS'));

  const noCtx = parseDailyResult(JSON.stringify(one(createAction())), { existingCatalog: CATALOG });
  assert.ok(has(noCtx, 'MISSING_CONTEXT'));
});

test('14. statistics 与 actions 不符 → 只报警告，仍可读（数字由程序自己数）', () => {
  const obj = one(createAction());
  obj.statistics.created = 7;
  obj.statistics.no_change = 3;
  const r = parse(obj);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.warnings.map((w) => w.code), ['STATS_MISMATCH', 'STATS_MISMATCH']);
});

// ---------------------------------------------------------------- 干跑：三组假事件

test('15. 干跑三场景：该记的 CREATE、随口问天气 NO_CHANGE、与 20261130-006 冲突 NEEDS_REVIEW', () => {
  const { prompt, meta } = buildDailyPrompt({ date: '2026-12-01', events: EVENTS, existingCatalog: CATALOG });
  assert.equal(meta.eventCount, 4);
  assert.ok(!prompt.includes('{{'));
  assert.ok(prompt.includes('不许自动覆盖') && prompt.includes('NEEDS_REVIEW'));

  const c = ctx();

  // 场景 1：用户明确说「以后都这样做」→ 该记
  const r1 = parseDailyResult(JSON.stringify(one(createAction())), c);
  assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  assert.equal(r1.data.actions[0].action, 'CREATE');
  assert.equal(r1.data.statistics.created, 1);

  // 场景 2：随口问天气 → 不记（NO_CHANGE），不许拿 AI 的天气回答当用户事实
  const r2 = parseDailyResult(JSON.stringify(one({
    action: 'NO_CHANGE', target_id: null, expected_hash: null, memory: null,
    evidence_event_ids: [E_NOISE.event_id], reason: '一次性问答，无长期价值，且天气结论来自 AI 回复',
  })), c);
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  assert.equal(r2.data.actions[0].action, 'NO_CHANGE');

  // 场景 3：与现有 20261130-006（决策：不算误差范围）冲突 → NEEDS_REVIEW，指回已有条目
  const r3 = parseDailyResult(JSON.stringify(one({
    action: 'NEEDS_REVIEW',
    target_id: '20261130-006',
    expected_hash: H006.slice(0, 12),
    memory: mem({
      标题: '示例报告恢复计算误差范围（待确认）',
      正文: '2026-12-01 用户改口：示例报告仍要加误差范围，11-30「不算」的决定作废。',
      类型: '决策',
      来源: '2026-12-01 用户原话（事件 evt_d1_4_dddddd）',
      为什么记: '下次写示例报告前必须先确认这条是否已生效，避免照旧口径写错',
    }),
    evidence_event_ids: [E_CONFLICT.event_id],
    reason: '与 20261130-006「不算误差范围」直接矛盾，需用户裁决，不自动覆盖',
  })), c);
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  assert.equal(r3.data.actions[0].action, 'NEEDS_REVIEW');
  assert.equal(r3.data.actions[0].target_id, '20261130-006');
  assert.equal(r3.data.statistics.needs_review, 1);

  // 三种情况互不混淆
  const got = [r1, r2, r3].map((r) => r.data.actions[0].action);
  assert.deepEqual(got, ['CREATE', 'NO_CHANGE', 'NEEDS_REVIEW']);
  assert.ok(ACTIONS.includes('CREATE') && ACTIONS.length === 5);
});

// ---------------------------------------------------------------- 临时库只读

test('16. 临时库：loadCatalog 只读，类型集合与在册条目可被识别，提示词可组装', () => {
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-consolidate-'));
  fs.mkdirSync(path.join(ROOT, 'entries'), { recursive: true });
  const id1 = '20261130-001';
  const id2 = '20261130-002';
  fs.writeFileSync(path.join(ROOT, 'index.md'), [
    '# INDEX',
    '',
    '## 条目索引',
    '',
    `- 2026-11-30 ${id1} | 示例事实 | 事实 | 示例用途`,
    `- 2026-11-30 ${id2} | 示例决策 | 决策 | 示例用途`,
    '',
  ].join('\n'), 'utf8');
  for (const [id, type, title] of [[id1, '事实', '示例事实'], [id2, '决策', '示例决策']]) {
    fs.writeFileSync(path.join(ROOT, 'entries', `${id}.md`), [
      `# ${id}`,
      '',
      '日期：2026-11-30',
      `标签：${type}`,
      '为什么记：示例用途',
      `标题：${title}`,
      '',
      `这是${title}的正文。`,
      '',
    ].join('\n'), 'utf8');
  }

  const idxBefore = sha256(fs.readFileSync(path.join(ROOT, 'index.md')));
  const filesBefore = fs.readdirSync(path.join(ROOT, 'entries')).sort();
  const catalog = loadCatalog(ROOT);
  const usable = (it) => Boolean(it?.id) && Boolean(it?.type) && /^[0-9a-f]{64}$/.test(String(it?.hash ?? ''));
  const target = catalog.items.find((it) => it.type === '决策' && usable(it)) ?? catalog.items.find(usable);
  assert.ok(target, '临时库里挑不出一条可用的在册条目');

  const out = buildDailyPrompt({ date: '2026-12-01', events: EVENTS, existingCatalog: catalog });
  const hit = parseDailyResult(JSON.stringify(one({
    action: 'NEEDS_REVIEW', target_id: target.id, expected_hash: target.hash.slice(0, 12),
    memory: mem({ 类型: target.type }), evidence_event_ids: [E_CONFLICT.event_id], reason: '与既有决定矛盾',
  })), { events: EVENTS, existingCatalog: catalog, date: '2026-12-01' });

  const idxAfter = sha256(fs.readFileSync(path.join(ROOT, 'index.md')));
  const filesAfter = fs.readdirSync(path.join(ROOT, 'entries')).sort();

  assert.ok(catalog.items.length >= 2);
  assert.ok(catalog.types.includes('事实'));
  assert.ok(catalog.types.includes('决策'));
  assert.equal(catalog.byId.get(target.id).type, target.type);
  assert.match(catalog.byId.get(target.id).hash, /^[0-9a-f]{64}$/);
  assert.equal(hit.ok, true, JSON.stringify(hit.errors));
  assert.equal(hit.data.actions[0].target_id, target.id);
  assert.ok(out.prompt.includes(target.id));
  assert.ok(!out.prompt.includes('{{'));
  assert.ok(out.meta.approxTokens > 0);

  assert.equal(idxAfter, idxBefore, 'index.md 被改动了');
  assert.deepEqual(filesAfter, filesBefore, 'entries/ 文件列表被改动了');
  fs.rmSync(ROOT, { recursive: true, force: true });
});
