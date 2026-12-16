// write-entry.mjs — 条目 + 索引的成对写入（零依赖）
//
// 解决「有文件、索引里没有」：一次拿锁，两步原子写；索引失败不删条目，
// 而是记一条 pending，交给 selfcheck 补。
//
// 返回：
//   两步都成功 → { ok:true, indexStatus:'committed', entryHash, indexHash, ... }
//   索引失败   → { ok:true, indexStatus:'pending',   entryHash, indexHash:null, ... }
//
// 不提供删除 / 归档：本模块只做 create（条目已存在 → CONFLICT）。

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_ROOT, enginePaths, ensureEngine, acquireLock, writeFile, hashOfFile,
  appendJsonl, readMaybe, sha256, iso, WriterError, randHex,
} from './writer.mjs';
import { parseEntry, parseIndex } from './parse.mjs';
import { commitIfRepo } from './vcs.mjs';

export const ID_RE = /^\d{8}-\d{3}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------- 索引渲染

function sanitize(v) {
  return String(v ?? '').replace(/\s+/g, ' ').replace(/\|/g, '／').trim();
}

function dateFromId(id) {
  return `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`;
}

/**
 * 生成索引行：`- 日期 id | 一句话 | 类型 | 为什么记`
 * 字段优先级：显式覆盖 > 条目文件解析值 > 空串。
 */
export function renderIndexLine(parsed, overrides = {}) {
  const id = overrides.id ?? parsed?.id;
  if (!id || !ID_RE.test(id)) throw new WriterError('BAD_ARGS', `条目 id 不合法：${id}`);
  const idDate = dateFromId(id);
  const rawDate = overrides.date ?? parsed?.date ?? idDate;
  const dateHead = (/^\d{4}-\d{2}-\d{2}/.exec(String(rawDate)) || [null])[0];
  const date = dateHead && DATE_RE.test(dateHead) ? dateHead : idDate;
  const oneLine = sanitize(overrides.oneLine ?? overrides.summary ?? parsed?.title ?? parsed?.body ?? id) || id;
  const type = sanitize(overrides.type ?? parsed?.type);
  const why = sanitize(overrides.why ?? parsed?.why);
  return `- ${date} ${id} | ${oneLine} | ${type} | ${why}`;
}

/** 索引里是否已有该 id 的行 */
export function indexHasId(indexText, id) {
  return parseIndex(indexText).items.some((it) => it.id === id);
}

/**
 * 把一行插到「条目索引」区第一条之前（与库内约定一致）；
 * 没有该标题时插到第一条 `- ` 之前；完全没有条目行则追加到末尾。
 */
export function insertIndexLine(indexText, line) {
  const text = String(indexText ?? '');
  const headingIdx = text.indexOf('## 条目索引');
  let pos = -1;
  if (headingIdx >= 0) {
    const after = text.indexOf('\n- ', headingIdx);
    if (after >= 0) pos = after + 1;
  }
  if (pos < 0) {
    const first = text.indexOf('\n- ');
    if (first >= 0) pos = first + 1;
    else if (text.startsWith('- ')) pos = 0;
  }
  if (pos < 0) {
    const base = text === '' || text.endsWith('\n') ? text : text + '\n';
    return { text: base + line + '\n', inserted: true };
  }
  return { text: text.slice(0, pos) + line + '\n' + text.slice(pos), inserted: true };
}

// ---------------------------------------------------------------- 成对写入

/**
 * 写一条记忆：条目文件 + index.md，一次锁内完成。
 *
 * @param {object} o
 * @param {string} o.rootDir 记忆库根目录
 * @param {{content:string|Buffer, id?:string, target?:string, oneLine?:string, type?:string, why?:string, date?:string}} o.entry
 * @param {string|null} [o.expectedIndexHash] 写前索引 hash；不符则抛 CONFLICT 且条目也不写
 * @param {object} [o.hooks] { indexWrite({entryHash, indexPath, indexText, nextIndexText, lock}) } 抛错即模拟索引写失败
 * @param {Function} [o.now]
 * @param {string} [o.reason]
 * @param {boolean} [o.gitCommit] 写入成功后是否自动 git commit（默认 true；MEMORY_GIT=0 仍可整体关掉）
 * @param {string} [o.gitPath] git 可执行文件（测试注入）
 * @param {object} [o.gitEnv] 环境变量（测试注入 MEMORY_GIT=0）
 * @param {Function} [o.gitLog] 提交失败时的日志出口
 */
export function writeMemoryEntry(o = {}) {
  const {
    rootDir = DEFAULT_ROOT,
    entry,
    expectedIndexHash,
    hooks = {},
    now = Date.now,
    reason = 'write-entry',
    staleMs,
    heartbeatMs,
    gitCommit = true,
    gitPath,
    gitEnv,
    gitLog,
    lockHandle = null,
  } = o;

  if (!entry || typeof entry !== 'object') throw new WriterError('BAD_ARGS', 'writeMemoryEntry 缺少 entry');
  if (entry.content === undefined || entry.content === null) {
    throw new WriterError('BAD_ARGS', 'writeMemoryEntry 的 entry.content 不能为空');
  }

  const p = ensureEngine(rootDir);
  const text = Buffer.isBuffer(entry.content) ? entry.content.toString('utf8') : String(entry.content);
  const parsed = parseEntry(text);
  const id = entry.id ?? parsed.id ?? (entry.target ? path.basename(entry.target, '.md') : null);
  if (!id || !ID_RE.test(id)) {
    throw new WriterError('BAD_ARGS', `条目 id 不合法（应为 YYYYMMDD-NNN）：${id}`, { id });
  }
  const relEntry = (entry.target ?? `entries/${id}.md`).split(path.sep).join('/');
  const indexPath = path.join(p.root, 'index.md');

  // 7-a 前置冲突检查：在锁外先比一次，不符就什么都不做
  const indexBeforeBuf = readMaybe(indexPath);
  const indexHashBefore = indexBeforeBuf === null ? null : sha256(indexBeforeBuf);
  if (expectedIndexHash !== undefined && expectedIndexHash !== indexHashBefore) {
    throw new WriterError('CONFLICT', `索引 hash 不符：期望 ${String(expectedIndexHash).slice(0, 12)}… 实际 ${String(indexHashBefore ?? 'null').slice(0, 12)}…`, {
      target: 'index.md',
      expectedIndexHash,
      currentIndexHash: indexHashBefore,
      entryNotWritten: true,
    });
  }

  const ownsLock = lockHandle == null;
  const lock = lockHandle ?? acquireLock(p.root, { reason, now, staleMs, heartbeatMs, autoHeartbeat: false });

  let entryHash = null;
  let entryWritten = false;
  let pendingLine = null; // 索引行先算好，失败时带进 pending 记录，补记时不必再猜
  let result = null; // 返回值在 finally 里补 git 字段（此时锁已释放）
  const warnings = [];

  try {
    // 1) 条目文件（create-only；已存在抛 CONFLICT）
    const entryRes = writeFile({
      root: p.root,
      target: relEntry,
      content: text,
      expectedHash: null,
      op: 'create',
      reason: `${reason}:entry`,
      lockHandle: lock,
      now,
    });
    entryWritten = true;
    entryHash = entryRes.afterHash;
    warnings.push(...entryRes.warnings);

    const line = renderIndexLine({ ...parsed, id }, entry);
    pendingLine = line;

    // 2) 索引：锁内读最新内容，基于最新 hash 做写入
    const indexBuf = readMaybe(indexPath);
    const indexText = indexBuf === null ? '' : indexBuf.toString('utf8');
    const indexHashNow = indexBuf === null ? null : sha256(indexBuf);

    if (indexHasId(indexText, id)) {
      warnings.push(`索引里已有 id ${id}，未重复插入`);
      result = {
        ok: true, entryId: id, entryPath: relEntry, entryHash,
        indexHash: indexHashNow, indexStatus: 'committed', indexLine: null, warnings,
      };
      return result;
    }

    const ins = insertIndexLine(indexText, line);
    if (typeof hooks.indexWrite === 'function') {
      hooks.indexWrite({ entryHash, indexPath, indexText, nextIndexText: ins.text, lock });
    }
    const idxRes = writeFile({
      root: p.root,
      target: 'index.md',
      content: ins.text,
      expectedHash: indexHashNow,
      op: 'update',
      reason: `${reason}:index`,
      lockHandle: lock,
      now,
    });
    warnings.push(...idxRes.warnings);

    result = {
      ok: true, entryId: id, entryPath: relEntry, entryHash,
      indexHash: idxRes.afterHash, indexStatus: 'committed', indexLine: line, warnings,
    };
    return result;
  } catch (err) {
    if (!entryWritten) throw err; // 条目都没写进去：原样上抛

    // 3) 索引失败：条目保留，记 pending 待 selfcheck 补
    const rec = {
      at: iso(now()),
      entryId: id,
      entryPath: relEntry,
      entryHash,
      reason: err.message,
      indexLine: pendingLine,
    };
    let recorded = true;
    try {
      appendJsonl(path.join(p.engineDir, 'pending-index.jsonl'), rec);
    } catch (logErr) {
      recorded = false;
      warnings.push(`pending-index.jsonl 追加失败：${logErr.message}`);
    }
    result = {
      ok: true,
      entryId: id,
      entryPath: relEntry,
      entryHash,
      indexHash: null,
      indexStatus: 'pending',
      pendingRecorded: recorded,
      error: { code: err.code ?? 'ERROR', message: err.message },
      warnings,
    };
    return result;
  } finally {
    // 调用方已持有锁（多文件事务）时不擅自释放；只有自己拿的锁才在这里释放。
    if (ownsLock) lock.release();
    if (result) {
      attachGitCommit(result, { root: p.root, id, enable: gitCommit, gitPath, env: gitEnv, log: gitLog });
    }
  }
}

/** 写入成功后补一次可选提交；结果挂在 res.vcs 上，失败只进 warnings */
function attachGitCommit(res, { root, id, verb = 'feat: add', enable, gitPath, env, log }) {
  if (!enable) {
    res.vcs = { ok: true, committed: false, reason: 'disabled-by-caller' };
    return res;
  }
  const message = `${verb} ${id}`;
  // 只提交本次写入的数据路径：条目 + index.md，绝不扫工作区
  const paths = [res.entryPath, 'index.md'].filter(Boolean);
  const r = commitIfRepo({ rootDir: root, message, paths, gitPath, env, log });
  res.vcs = r;
  if (r.ok === false) res.warnings.push(`自动提交失败（不影响写入）：${r.error?.message ?? 'git 出错'}`);
  return res;
}

/** 索引当前 hash（供调用方做 expectedIndexHash） */
export function indexHashOf(rootDir = DEFAULT_ROOT) {
  return hashOfFile(rootDir, 'index.md');
}

export { randHex };
