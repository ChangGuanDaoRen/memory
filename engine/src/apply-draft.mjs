// apply-draft.mjs — 把每日提炼草稿应用到记忆库（默认 dry-run）
//
// 用法：
//   node src/apply-draft.mjs <草稿文件>                 # 默认只打印，不写库
//   node src/apply-draft.mjs <草稿文件> --dry-run        # 同上（显式）
//   node src/apply-draft.mjs <草稿文件> --apply          # 真写
//   node src/apply-draft.mjs <草稿文件> --apply --only 20261130-011,20261130-006
//
// 规则：
//   CREATE  → writeMemoryEntry（条目 + 索引成对写，索引失败回滚条目）
//   UPDATE  → expectedHash 链式事务（条目 → 索引，索引失败回滚条目）
//   NEEDS_REVIEW / ARCHIVE_CANDIDATE / NO_CHANGE → 只打印，绝不动库
//   真写前跑 selfcheck，状态不是 OK 就拒绝
//
// 测试钩子（只在测试里用）：
//   MEMORY_ENGINE_FAIL=index-write  模拟索引写入失败，验证回滚

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseEntry, parseIndex } from './parse.mjs';
import { writeMemoryEntry, renderIndexLine } from './write-entry.mjs';
import { sha256, writeFile, acquireLock, WriterError, readMaybe } from './writer.mjs';
import { selfcheck } from './selfcheck.mjs';
import { commitIfRepo } from './vcs.mjs';

export const DEFAULT_ROOT = process.env.MEMORY_ROOT?.trim() || path.join(os.homedir(), 'memory-data');
export const REPORT_ONLY = new Set(['NEEDS_REVIEW', 'ARCHIVE_CANDIDATE', 'NO_CHANGE']);
export const MIN_HASH_PREFIX = 12;

export class DraftError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DraftError';
    this.code = code;
    this.details = details;
  }
}

const nz = (v) => (v === undefined || v === null ? null : (String(v).trim() || null));
const short = (h) => (h ? String(h).slice(0, 12) : 'null');

// ---------------------------------------------------------------- 读草稿

export function loadDraft(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new DraftError('DRAFT_UNREADABLE', `读不了草稿文件：${file}（${err.code ?? err.name}）`);
  }
  let d;
  try {
    d = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new DraftError('BAD_DRAFT', `草稿不是合法 JSON：${file}（${err.message}）`);
  }
  if (!d || typeof d !== 'object' || Array.isArray(d)) {
    throw new DraftError('BAD_DRAFT', `草稿顶层必须是对象：${file}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d.date ?? ''))) {
    throw new DraftError('BAD_DRAFT', `草稿缺少合法 date（YYYY-MM-DD）：${file}`);
  }
  if (d.validation && d.validation.ok === false) {
    throw new DraftError('DRAFT_REJECTED',
      `草稿没过校验（${d.validation.error_count ?? d.validation.errors?.length ?? '?'} 处错误），拒绝应用：${file}`,
      { errors: d.validation.errors ?? [] });
  }
  if (!Array.isArray(d.actions)) {
    throw new DraftError('BAD_DRAFT', `草稿缺少 actions 数组：${file}`);
  }
  return d;
}

// ---------------------------------------------------------------- 渲染条目

const EXTRA_ORDER = ['日期', '标签', '层', '归属', '重要度', '状态', '替代', '备注'];

function oneLine(v, field) {
  const s = String(v ?? '').replace(/\r?\n/g, ' ').trim();
  if (!s) throw new DraftError('BAD_MEMORY', `memory.${field} 不能为空`);
  return s;
}

function buildEntryText({ id, date, memory, extras = null, body = null }) {
  const ex = extras ?? {};
  const lines = [`# ${id}`, '', `日期：${nz(ex['日期']) ?? date}`];
  for (const k of EXTRA_ORDER) {
    if (k === '日期') continue;
    const v = nz(ex[k]);
    if (v) lines.push(`${k}：${v.replace(/\r?\n/g, ' ')}`);
  }
  lines.push(`标题：${oneLine(memory?.['标题'], '标题')}`);
  lines.push(`类型：${oneLine(memory?.['类型'], '类型')}`);
  lines.push(`来源：${oneLine(memory?.['来源'], '来源')}`);
  lines.push(`为什么记：${oneLine(memory?.['为什么记'], '为什么记')}`);
  lines.push('');
  lines.push(String(body ?? memory?.['正文'] ?? '').trim());
  lines.push('');
  return lines.join('\n');
}

function nextId(usedIds, date) {
  const day = date.replace(/-/g, '');
  let max = 0;
  for (const id of usedIds) {
    const m = /^(\d{8})-(\d{3})$/.exec(String(id));
    if (m && m[1] === day) max = Math.max(max, Number(m[2]));
  }
  const n = max + 1;
  if (n > 999) throw new DraftError('ID_EXHAUSTED', `${date} 的流水号已用尽（>999）`);
  return `${day}-${String(n).padStart(3, '0')}`;
}

// ---------------------------------------------------------------- 计划

/**
 * 先把整份草稿算成「待执行计划」，不写任何文件。
 * @returns {{plan:object[], skipped:object[], warnings:string[]}}
 */
export function planDraft(draft, { rootDir = DEFAULT_ROOT, only = null } = {}) {
  const used = new Set();
  const warnings = [];
  // 已有 id 集合（索引 + 磁盘）
  for (const a of draft.actions) if (nz(a.target_id)) used.add(a.target_id);
  const indexText = readMaybe(path.join(path.resolve(rootDir), 'index.md'))?.toString('utf8') ?? '';
  for (const it of parseIndex(indexText).items) used.add(it.id);

  const onlySet = only ? new Set(only.map((s) => String(s).trim()).filter(Boolean)) : null;
  const plan = [];
  const skipped = { reportOnly: 0, notSelected: 0, unknownAction: 0 };

  for (const [i, a] of draft.actions.entries()) {
    const idx = i + 1;
    const action = String(a.action ?? '').trim();
    if (!['CREATE', 'UPDATE', ...REPORT_ONLY].includes(action)) {
      skipped.unknownAction += 1;
      warnings.push(`#${idx} action=${JSON.stringify(a.action)} 不认识，跳过`);
      continue;
    }

    let targetId = nz(a.target_id);
    let newId = null;
    if (action === 'CREATE') {
      newId = nextId(used, draft.date);
      used.add(newId);
    }
    if (action === 'UPDATE') {
      if (!targetId) throw new DraftError('BAD_DRAFT', `#${idx} UPDATE 缺少 target_id`);
      const hit = parseIndex(indexText).items.find((it) => it.id === targetId);
      if (!hit) throw new DraftError('UNKNOWN_TARGET', `#${idx} UPDATE 的 target_id ${targetId} 不在索引里`);
    }

    const selectable = [String(idx), `#${idx}`, targetId, newId].filter(Boolean);
    const selected = !onlySet || selectable.some((s) => onlySet.has(s));
    if (!selected) { skipped.notSelected += 1; continue; }
    if (REPORT_ONLY.has(action)) { skipped.reportOnly += 1; }

    plan.push({
      idx,
      action,
      id: action === 'CREATE' ? newId : targetId,
      targetId,
      expectedHash: nz(a.expected_hash),
      memory: a.memory ?? null,
      reason: a.reason ?? null,
      summary: a.summary ?? null,
      reportOnly: REPORT_ONLY.has(action),
    });
  }
  return { plan, skipped, warnings };
}

// ---------------------------------------------------------------- 应用

function relEntryOf(id) {
  return `entries/${id}.md`;
}

function failHook(name) {
  return process.env.MEMORY_ENGINE_FAIL === name;
}

/** CREATE：条目 + 索引成对写；索引失败则把刚写的条目删掉 */
export function applyCreate(rootDir, item) {
  const id = item.id;
  const text = buildEntryText({ id, date: item.date ?? null, memory: item.memory });
  const hooks = {};
  if (failHook('index-write')) {
    hooks.indexWrite = () => { throw new WriterError('SIMULATED_INDEX_FAILURE', '模拟索引写入失败（MEMORY_ENGINE_FAIL=index-write）'); };
  }
  const res = writeMemoryEntry({
    rootDir, entry: { content: text, id }, reason: 'apply-draft:create', hooks,
    gitCommit: false, // 由本函数在回滚判定后统一提交，避免回滚了还留 commit
  });
  if (res.indexStatus !== 'committed') {
    // 回滚：条目刚由我们创建，hash 对得上才删
    const abs = path.join(path.resolve(rootDir), res.entryPath);
    let rolledBack = false;
    try {
      if (fs.existsSync(abs) && sha256(fs.readFileSync(abs)) === res.entryHash) {
        fs.unlinkSync(abs);
        rolledBack = true;
      }
    } catch { /* 回滚失败下面会报 */ }
    return {
      ok: false, id, entryPath: res.entryPath, entryHash: res.entryHash, indexHash: res.indexHash,
      error: res.error ?? { code: 'INDEX_FAILED', message: '索引未写成' }, rolledBack,
      vcs: { ok: true, committed: false, reason: 'rolled-back' },
    };
  }
  const vcs = commitIfRepo({ rootDir, message: `feat: add ${id}`, paths: [res.entryPath, 'index.md'] });
  return { ok: true, id, entryPath: res.entryPath, entryHash: res.entryHash, indexHash: res.indexHash, indexStatus: res.indexStatus, vcs };
}

/**
 * UPDATE：带 expectedHash 的链式事务。
 * 1) 校验 expected_hash 是当前条目 hash 的前缀（≥12 位）
 * 2) 锁内写条目（expectedHash=当前完整 hash）
 * 3) 写索引行（expectedHash=当前索引 hash）
 * 4) 步骤 3 失败 → 用旧内容把条目写回去，索引保持原样
 */
export function applyUpdate(rootDir, item) {
  const root = path.resolve(rootDir);
  const id = item.targetId;
  const rel = relEntryOf(id);
  const abs = path.join(root, rel);
  const beforeBuf = readMaybe(abs);
  if (beforeBuf === null) throw new WriterError('NOT_FOUND', `条目文件不存在：${rel}`);
  const beforeHash = sha256(beforeBuf);
  const prefix = item.expectedHash;
  if (!prefix || !/^[0-9a-f]{12,64}$/i.test(prefix)) {
    throw new DraftError('BAD_HASH', `UPDATE ${id} 的 expected_hash 不合法：${JSON.stringify(prefix)}`);
  }
  if (!beforeHash.toLowerCase().startsWith(prefix.toLowerCase())) {
    throw new DraftError('HASH_MISMATCH',
      `UPDATE ${id} 的 expected_hash ${short(prefix)}… 与当前条目 hash ${short(beforeHash)}… 不符，拒绝覆盖`,
      { id, expected: prefix, current: beforeHash });
  }

  const beforeText = beforeBuf.toString('utf8');
  const parsed = parseEntry(beforeText, { file: abs, relPath: rel });
  const newText = buildEntryText({ id, date: parsed.date ?? item.date ?? null, memory: item.memory, extras: parsed.extras, body: item.memory?.['正文'] });
  const afterHash = sha256(Buffer.from(newText, 'utf8'));

  const indexAbs = path.join(root, 'index.md');
  const indexBuf = readMaybe(indexAbs);
  const indexBefore = indexBuf === null ? '' : indexBuf.toString('utf8');
  const indexHashBefore = indexBuf === null ? null : sha256(indexBuf);
  const bodyText = indexBefore.replace(/^\uFEFF/, '');
  const lineNo = parseIndex(bodyText).items.find((it) => it.id === id)?.lineNo ?? null;
  if (lineNo === null) throw new DraftError('UNKNOWN_TARGET', `UPDATE ${id} 在 index.md 里找不到对应行`);
  const newLine = renderIndexLine(parseEntry(newText, { file: abs, relPath: rel }), { id });
  const lines = bodyText.split(/\r?\n/);
  lines[lineNo - 1] = newLine; // lineNo 是 1-based
  const nextIndex = lines.join('\n');
  const indexAfterHash = sha256(Buffer.from(nextIndex, 'utf8'));

  const lock = acquireLock(root, { reason: 'apply-draft:update' });
  let entryWritten = false;
  let entryAfter = null;
  let result = null;
  try {
    const r1 = writeFile({
      root, target: rel, content: newText, expectedHash: beforeHash, op: 'update',
      reason: 'apply-draft:update-entry', lockHandle: lock,
    });
    entryWritten = true;
    entryAfter = r1.afterHash;

    if (failHook('index-write')) {
      throw new WriterError('SIMULATED_INDEX_FAILURE', '模拟索引写入失败（MEMORY_ENGINE_FAIL=index-write）');
    }
    writeFile({
      root, target: 'index.md', content: nextIndex, expectedHash: indexHashBefore, op: 'update',
      reason: 'apply-draft:update-index', lockHandle: lock,
    });
    result = { ok: true, id, entryHashBefore: beforeHash, entryHashAfter: entryAfter, indexHashBefore, indexHashAfter: indexAfterHash };
    return result;
  } catch (err) {
    if (!entryWritten) throw err; // 条目都没改：原样上抛，库未变
    // 回滚条目
    let rolledBack = false;
    try {
      writeFile({
        root, target: rel, content: beforeText, expectedHash: entryAfter, op: 'update',
        reason: 'apply-draft:rollback-entry', lockHandle: lock,
      });
      rolledBack = true;
    } catch { /* rollback 失败由返回值的 rolledBack=false 暴露 */ }
    result = {
      ok: false, id, entryHashBefore: beforeHash, entryHashAfter: entryAfter, indexHashBefore, indexHashAfter: indexHashBefore,
      error: { code: err.code ?? 'ERROR', message: err.message }, rolledBack,
    };
    return result;
  } finally {
    try { lock.release(); } catch { /* ignore */ }
    // 锁已释放再提交；git 出错不影响写入结果
    if (result?.ok) {
      result.vcs = commitIfRepo({ rootDir: root, message: `feat: update ${id}`, paths: [rel, 'index.md'] });
    } else if (result) {
      result.vcs = { ok: true, committed: false, reason: 'rolled-back' };
    }
  }
}

function vcsNote(r) {
  const v = r?.vcs;
  if (!v) return '';
  if (v.committed) return `；已提交 ${String(v.hash).slice(0, 7)}`;
  const why = v.reason === 'git-error' ? 'git 出错（已忽略）' : v.reason;
  return `；未提交（${why}）`;
}

// ---------------------------------------------------------------- 主流程

export function applyDraft({
  draftFile,
  rootDir = DEFAULT_ROOT,
  apply = false,
  only = null,
  log = console.log,
  selfcheckFn = selfcheck,
} = {}) {
  const root = path.resolve(rootDir);
  log(`模式         ${apply ? 'APPLY（会真写）' : 'DRY-RUN（不写任何文件）'}`);
  log(`根目录       ${root}`);
  log(`草稿         ${draftFile}`);

  const draft = loadDraft(draftFile);
  log(`草稿日期     ${draft.date}；校验 ${draft.validation?.ok ? 'OK' : '未标记'}；动作 ${draft.actions.length} 条`);

  const { plan, skipped, warnings } = planDraft(draft, { rootDir: root, only });
  for (const w of warnings) log(`  警告 ${w}`);
  log(`选中         ${plan.length} 条（只读动作 ${skipped.reportOnly} / 未选中 ${skipped.notSelected} / 未知 ${skipped.unknownAction}）`);

  // 先跑 selfcheck（只在真要写时；没有可写动作 / dry-run 连引擎都不碰）
  const writable = plan.filter((p) => !p.reportOnly);
  if (apply && writable.length) {
    const sc = selfcheckFn({ root });
    log(`selfcheck    ${sc.status}${sc.reasons?.length ? `（${sc.reasons.join('；')}）` : ''}`);
    if (sc.status !== 'OK') {
      throw new DraftError('SELFCHECK_NOT_OK', `selfcheck 状态 ${sc.status}，拒绝写入（先修好完整性再 apply）`, { status: sc.status, reasons: sc.reasons });
    }
  }

  const results = [];
  for (const item of plan) {
    if (item.reportOnly) {
      log(`  [${item.action}] ${item.id ?? '（无 target）'} — 只打印，不动库：${item.summary ?? item.reason ?? ''}`);
      results.push({ ...item, status: 'report-only' });
      continue;
    }

    // 「将要写什么」——无论 dry-run 与否都打印
    const head = item.action === 'CREATE'
      ? `将要 CREATE ${item.id}（${item.memory?.['类型'] ?? '?'}）${item.memory?.['标题'] ?? ''}`
      : `将要 UPDATE ${item.id}（expected_hash ${short(item.expectedHash)}…）${item.memory?.['标题'] ?? ''}`;
    log(`  ${head}`);

    if (!apply) {
      results.push({ ...item, status: 'dry-run' });
      continue;
    }

    try {
      if (item.action === 'CREATE') {
        const r = applyCreate(root, { ...item, date: draft.date });
        if (r.ok) log(`    hash 从 null 变 ${short(r.entryHash)}（条目 ${r.entryPath}）；索引 → ${short(r.indexHash)}${vcsNote(r)}`);
        else log(`    失败：${r.error.code} ${r.error.message}；回滚条目=${r.rolledBack ? '是' : '否'}`);
        results.push({ ...item, status: r.ok ? 'written' : 'failed', result: r });
      } else {
        const r = applyUpdate(root, { ...item, date: draft.date });
        if (r.ok) log(`    条目 hash ${short(r.entryHashBefore)} → ${short(r.entryHashAfter)}；索引 hash ${short(r.indexHashBefore)} → ${short(r.indexHashAfter)}${vcsNote(r)}`);
        else log(`    失败：${r.error.code} ${r.error.message}；回滚条目=${r.rolledBack ? '是' : '否'}`);
        results.push({ ...item, status: r.ok ? 'written' : 'failed', result: r });
      }
    } catch (err) {
      log(`    失败：${err.code ?? 'ERROR'} ${err.message}`);
      results.push({ ...item, status: 'failed', error: { code: err.code ?? 'ERROR', message: err.message } });
    }
  }

  const written = results.filter((r) => r.status === 'written').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  log(`结果         写入 ${written} / 失败 ${failed} / 只打印 ${results.filter((r) => r.status === 'report-only').length} / 干跑 ${results.filter((r) => r.status === 'dry-run').length}`);
  return { ok: failed === 0, applied: apply, results, draft, plan };
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const o = { apply: false, only: null, rootDir: DEFAULT_ROOT, file: null };
  const only = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.apply = false;
    else if (a === '--only') only.push(...String(argv[++i] ?? '').split(','));
    else if (a.startsWith('--only=')) only.push(...a.slice(7).split(','));
    else if (a === '--root') o.rootDir = argv[++i];
    else if (a.startsWith('--root=')) o.rootDir = a.slice(7);
    else if (a === '--help' || a === '-h') o.help = true;
    else if (!a.startsWith('-') && !o.file) o.file = a;
  }
  o.only = only.map((s) => s.trim()).filter(Boolean);
  if (!o.only.length) o.only = null;
  return o;
}

export function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (a.help || !a.file) {
    console.log('用法：node src/apply-draft.mjs <草稿文件> [--dry-run | --apply] [--only id1,id2] [--root DIR]');
    return a.help ? 0 : 1;
  }
  try {
    const r = applyDraft({ ...a, draftFile: a.file });
    return r.ok ? 0 : 3;
  } catch (err) {
    console.error(`应用失败：[${err.code ?? 'ERROR'}] ${err.message}`);
    if (err.details?.errors?.length) {
      for (const e of err.details.errors.slice(0, 20)) console.error(`  ! ${e.code} @${e.path || '-'} ${e.message}`);
    }
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
