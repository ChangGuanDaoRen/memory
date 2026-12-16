// selfcheck.mjs — 启动自检 / 崩溃恢复 / 垃圾清理（零依赖）
//
// 用法：node src/selfcheck.mjs [--root <记忆库目录>] [--json]
// 顺序：
//   1 锁：在不在 / 是否遗留（遗留则记录后回收；活动锁则不抢，标 DEGRADED）
//   2 WAL：pending 事务按目标文件 hash 判定 → 补记 committed / 标 aborted（可重放）/ 隔离 quarantine
//   3 清理：陈年 .tmp-*（>24h）、versions 保留期（每组 10 个且 ≤30 天）
//   4 补记：pending-index.jsonl → 索引补行（resolved）或标 orphan（不动索引）
//   5 跑 verify.mjs 核心检查（五字段、索引与文件对应等）
//   6 落详情 JSON，输出一行结论：OK / DEGRADED / BROKEN
//
// 规则：被隔离的文件一律不自动覆盖；隔离后状态必为 BROKEN。
// 清理只删「确定没用的」：>24h 的临时文件；versions 的旧版本先记账再删。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ROOT, ENGINE_DIR, enginePaths, ensureEngine, acquireLock, readLock,
  listTxns, writeTxn, hashOfFile, iso, sha256, writeFile,
  writeJsonAtomic, appendJsonl, randHex, STALE_LOCK_MS,
} from './writer.mjs';
import { renderIndexLine, insertIndexLine, indexHasId } from './write-entry.mjs';
import { parseEntry } from './parse.mjs';
import { recoverSupersedeTransactions } from './supersede.mjs';
import { verify } from './verify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const DAY_MS = 86_400_000;
const TMP_MAX_AGE_MS = DAY_MS;          // 24 小时
const VERSIONS_KEEP_PER_TARGET = 10;    // 每组保留最近 10 个
const VERSIONS_MAX_AGE_MS = 30 * DAY_MS; // 且不超过 30 天

function tsFile(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function relOf(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function eventLog(rootDir, record) {
  try {
    appendJsonl(path.join(enginePaths(rootDir).logDir, 'selfcheck-events.jsonl'), record);
  } catch { /* 日志失败不影响自检结论 */ }
}

/** 原子重写一个 JSONL 文件（避免半截文件） */
function writeJsonlAtomic(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `${path.basename(file)}.tmp-${process.pid}-${randHex(4)}`);
  fs.writeFileSync(tmp, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- 隔离

/** 隔离：把目标文件挪到 .engine/quarantine/<txnId>/<相对路径> */
function quarantineTarget(rootDir, txn) {
  const p = enginePaths(rootDir);
  const dest = path.join(p.quarantineDir, txn.txnId, ...String(txn.target).split('/'));
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const srcAbs = path.resolve(p.root, txn.target);
  let moved = false;
  if (fs.existsSync(srcAbs)) {
    try {
      fs.renameSync(srcAbs, dest);
      moved = true;
    } catch {
      // 跨卷等情况：copy + unlink
      fs.copyFileSync(srcAbs, dest);
      fs.unlinkSync(srcAbs);
      moved = true;
    }
  }

  const manifest = {
    txnId: txn.txnId,
    quarantinedAt: iso(),
    originalTarget: txn.target,
    originalAbs: srcAbs,
    moved,
    beforeHash: txn.beforeHash,
    afterHash: txn.afterHash,
    observedHash: moved ? sha256(fs.readFileSync(dest)) : null,
    note: '目标内容与 beforeHash / afterHash 都不一致，已隔离，禁止自动覆盖',
  };
  writeJsonAtomic(path.join(p.quarantineDir, txn.txnId, 'quarantine.json'), manifest);
  return { dest, moved, manifest };
}

/**
 * 按 hash 判定一个 pending 事务。
 * @returns {{action:'committed'|'aborted'|'quarantined', observedHash, quarantine?}}
 */
function resolvePending(rootDir, txn) {
  const observed = hashOfFile(rootDir, txn.target);

  if (txn.afterHash != null && observed === txn.afterHash) {
    writeTxn(rootDir, { ...txn, state: 'committed', committedAt: iso(), recoveredBy: 'selfcheck' });
    return { action: 'committed', observedHash: observed };
  }
  if (observed === (txn.beforeHash ?? null)) {
    writeTxn(rootDir, {
      ...txn,
      state: 'aborted',
      abortedAt: iso(),
      recoveredBy: 'selfcheck',
      replayable: true,
      note: '目标仍是写入前内容，事务未生效；payload 可用于重放',
    });
    return { action: 'aborted', observedHash: observed };
  }

  const q = quarantineTarget(rootDir, txn);
  writeTxn(rootDir, {
    ...txn,
    state: 'quarantined',
    quarantinedAt: iso(),
    recoveredBy: 'selfcheck',
    quarantinePath: relOf(enginePaths(rootDir).engineDir, q.dest),
    observedHash: q.manifest.observedHash,
    note: q.manifest.note,
  });
  return { action: 'quarantined', observedHash: observed, quarantine: q.dest };
}

// ---------------------------------------------------------------- A 临时文件

function collectDirs(dir, out, depth = 0) {
  if (depth > 8) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of ents) {
    if (ent.isDirectory()) {
      const sub = path.join(dir, ent.name);
      out.add(sub);
      collectDirs(sub, out, depth + 1);
    }
  }
}

/**
 * 删 >24h 的 `.tmp-*`；24h 内的保留（可能正在写）。
 * 扫描范围：<root> 本身、<root>/.engine/**、<root>/entries/**。
 */
export function cleanupTmpFiles(rootDir, opts = {}) {
  const nowMs = (opts.now ?? Date.now)();
  const maxAgeMs = opts.maxAgeMs ?? TMP_MAX_AGE_MS;
  const p = enginePaths(rootDir);
  const out = { scanned: 0, deleted: [], kept: [] };

  const entriesDir = path.join(p.root, 'entries');
  const dirs = new Set([p.root, p.engineDir, entriesDir]);
  collectDirs(p.engineDir, dirs);
  collectDirs(entriesDir, dirs);

  for (const dir of dirs) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith('.tmp-')) continue;
      const abs = path.join(dir, name);
      let st;
      try { st = fs.statSync(abs); } catch { continue; }
      if (!st.isFile()) continue;
      out.scanned++;
      const ageMs = nowMs - st.mtimeMs;
      if (ageMs > maxAgeMs) {
        try {
          fs.rmSync(abs, { force: true });
          out.deleted.push({ path: relOf(p.root, abs), ageMs });
        } catch (err) {
          out.kept.push({ path: relOf(p.root, abs), ageMs, error: err.message });
        }
      } else {
        out.kept.push({ path: relOf(p.root, abs), ageMs });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- B versions

/**
 * versions 保留期：按目标文件分组，每组留最近 N 个，且删 >30 天的。
 * 删除前把清单写进 .engine/quarantine/purged-<时间戳>.json。
 */
export function purgeVersions(rootDir, opts = {}) {
  const nowMs = (opts.now ?? Date.now)();
  const keepPerTarget = opts.keepPerTarget ?? VERSIONS_KEEP_PER_TARGET;
  const maxAgeMs = opts.maxAgeMs ?? VERSIONS_MAX_AGE_MS;
  const p = enginePaths(rootDir);
  const out = { groups: 0, deleted: [], kept: 0, manifestPath: null };
  if (!fs.existsSync(p.versionsDir)) return out;

  const txnById = new Map(listTxns(p.root).map((t) => [t.txnId, t]));
  const groups = new Map();
  for (const name of fs.readdirSync(p.versionsDir)) {
    if (!name.endsWith('.before')) continue;
    const txnId = name.replace(/\.before$/, '');
    const txn = txnById.get(txnId);
    const key = txn?.target ?? '__unknown__';
    const abs = path.join(p.versionsDir, name);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ name, abs, mtimeMs: st.mtimeMs, bytes: st.size, target: txn?.target ?? null });
  }

  out.groups = groups.size;
  for (const arr of groups.values()) {
    arr.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
    arr.forEach((f, idx) => {
      const tooOld = nowMs - f.mtimeMs > maxAgeMs;
      const overLimit = idx >= keepPerTarget;
      if (!tooOld && !overLimit) { out.kept++; return; }
      const reason = tooOld ? 'age' : 'keep-limit';
      try {
        fs.rmSync(f.abs, { force: true });
        out.deleted.push({ file: f.name, target: f.target, mtime: iso(f.mtimeMs), bytes: f.bytes, reason });
      } catch {
        out.kept++;
      }
    });
  }

  if (out.deleted.length) {
    const manifestPath = path.join(p.quarantineDir, `purged-${tsFile(nowMs)}-${randHex(3)}.json`);
    writeJsonAtomic(manifestPath, {
      at: iso(nowMs),
      keepPerTarget,
      maxAgeDays: Math.round(maxAgeMs / DAY_MS),
      deleted: out.deleted,
      kept: out.kept,
    });
    out.manifestPath = manifestPath;
  }
  return out;
}

// ---------------------------------------------------------------- C pending 索引

/**
 * 处理 .engine/pending-index.jsonl：
 *   文件在且 entryHash 对 → 索引补行，记 resolved
 *   文件不在 / hash 不符 → 标 orphan，不动索引
 * 已解决的行归档到 pending-index.resolved.jsonl；主文件只留未解决。
 */
export function repairPendingIndex(rootDir, opts = {}) {
  const nowMs = (opts.now ?? Date.now)();
  const lock = opts.lock ?? null;
  const p = enginePaths(rootDir);
  const mainFile = path.join(p.engineDir, 'pending-index.jsonl');
  const resolvedFile = path.join(p.engineDir, 'pending-index.resolved.jsonl');
  const out = {
    processed: 0, resolved: [], orphans: [], errors: [],
    unresolvedCount: 0, skipped: false, mainFile, resolvedFile,
  };
  if (!fs.existsSync(mainFile)) return out;
  if (!lock) {
    out.skipped = true;
    out.unresolvedCount = fs.readFileSync(mainFile, 'utf8').split('\n').filter((l) => l.trim()).length;
    return out;
  }

  const indexPath = path.join(p.root, 'index.md');
  const lines = fs.readFileSync(mainFile, 'utf8').split('\n').filter((l) => l.trim() !== '');
  const unresolvedLines = [];
  const toResolve = [];

  const keepOrphan = (rec, reason) => {
    out.orphans.push({ entryId: rec.entryId, entryPath: rec.entryPath, reason });
    unresolvedLines.push(JSON.stringify({
      ...rec,
      orphanAt: rec.orphanAt ?? iso(nowMs),
      orphanReason: reason,
    }));
  };

  for (const raw of lines) {
    let rec;
    try {
      rec = JSON.parse(raw);
    } catch (err) {
      out.errors.push({ reason: `JSON 解析失败：${err.message}`, raw });
      unresolvedLines.push(raw);
      continue;
    }
    out.processed++;

    const abs = path.resolve(p.root, rec.entryPath ?? '');
    const inside = !path.relative(p.root, abs).startsWith('..');
    if (!inside) { keepOrphan(rec, 'entryPath 越界'); continue; }

    let buf = null;
    try { buf = fs.readFileSync(abs); } catch { buf = null; }
    if (buf === null) { keepOrphan(rec, '条目文件不存在'); continue; }

    const actual = sha256(buf);
    if (rec.entryHash && actual !== rec.entryHash) {
      keepOrphan(rec, `条目 hash 不符：记录 ${String(rec.entryHash).slice(0, 12)}… 实际 ${actual.slice(0, 12)}…`);
      continue;
    }

    const parsed = parseEntry(buf.toString('utf8'), { file: abs, relPath: rec.entryPath });
    if (!parsed.id) { keepOrphan(rec, '条目无法解析出 id'); continue; }

    let idxBuf;
    try { idxBuf = fs.readFileSync(indexPath); } catch (err) {
      if (err.code === 'ENOENT') idxBuf = Buffer.alloc(0);
      else {
        out.errors.push({ entryId: rec.entryId, entryPath: rec.entryPath, reason: err.message });
        unresolvedLines.push(JSON.stringify({ ...rec, lastAttemptAt: iso(nowMs), lastError: err.message }));
        continue;
      }
    }
    const idxText = idxBuf.toString('utf8');

    if (indexHasId(idxText, parsed.id)) {
      toResolve.push({ ...rec, resolvedAt: iso(nowMs), action: 'already-present' });
      continue;
    }

    // 优先用登记时的索引行（保住一句话摘要）；缺失或不含该 id 则从条目文件重建
    const recordedLine = typeof rec.indexLine === 'string' ? rec.indexLine.trim() : '';
    const line = (recordedLine.startsWith('- ') && recordedLine.includes(` ${parsed.id} `))
      ? recordedLine
      : renderIndexLine(parsed, { id: parsed.id });
    const ins = insertIndexLine(idxText, line);
    try {
      writeFile({
        root: p.root,
        target: 'index.md',
        content: ins.text,
        expectedHash: sha256(idxBuf),
        op: 'update',
        reason: 'selfcheck:pending-index',
        lockHandle: lock,
        now: () => nowMs,
      });
      toResolve.push({ ...rec, resolvedAt: iso(nowMs), action: 'index-line-added', indexHash: sha256(ins.text) });
    } catch (err) {
      out.errors.push({ entryId: rec.entryId, entryPath: rec.entryPath, reason: err.message });
      unresolvedLines.push(JSON.stringify({ ...rec, lastAttemptAt: iso(nowMs), lastError: err.message }));
    }
  }

  for (const rec of toResolve) {
    try { appendJsonl(resolvedFile, rec); } catch { /* 归档失败下次重来 */ }
  }
  if (out.processed > 0) writeJsonlAtomic(mainFile, unresolvedLines);

  out.resolved = toResolve;
  out.unresolvedCount = unresolvedLines.length;
  return out;
}

// ---------------------------------------------------------------- 主流程

/**
 * 跑自检。
 * @param {{root?:string, now?:()=>number}} opts
 */
export function selfcheck(opts = {}) {
  const rootDir = path.resolve(opts.root ?? DEFAULT_ROOT);
  const now = opts.now ?? Date.now;
  if (!fs.existsSync(rootDir)) {
    throw new Error(`记忆库根目录不存在：${rootDir}`);
  }
  const p = ensureEngine(rootDir);
  const startedAt = iso(now());

  const result = {
    startedAt,
    root: rootDir,
    lock: { presentBefore: false, stale: false, owner: null, action: 'none', reclaimed: false },
    txn: { total: 0, pending: 0, committed: 0, aborted: 0, quarantined: 0, replayable: [], details: [] },
    supersede: { recovered: [], rolledBack: [], unrecoverable: [], errors: [] },
    cleanup: {
      tmp: { scanned: 0, deleted: [], kept: [] },
      versions: { groups: 0, deleted: [], kept: 0, manifestPath: null },
      pendingIndex: { processed: 0, resolved: [], orphans: [], errors: [], unresolvedCount: 0, skipped: false },
    },
    verify: null,
    status: 'OK',
    reasons: [],
    detailsPath: null,
  };

  // ---------- 1 锁 ----------
  const before = readLock(rootDir, { now: now() });
  result.lock.presentBefore = before.present;
  result.lock.owner = before.owner;
  result.lock.stale = before.stale;

  let handle = null;
  if (before.present) {
    eventLog(rootDir, {
      event: 'selfcheck-lock-found', at: startedAt,
      stale: before.stale, ageMs: before.ageMs, owner: before.owner,
    });
  }
  try {
    handle = acquireLock(rootDir, { reason: 'selfcheck', autoHeartbeat: false, now });
    result.lock.action = before.present ? (before.stale ? 'reclaimed-stale' : 'none') : 'none';
    result.lock.reclaimed = before.present && before.stale;
  } catch (err) {
    if (err.code !== 'LOCK_BUSY') throw err;
    result.lock.action = 'busy';
    result.status = 'DEGRADED';
    result.reasons.push(`另一个进程持有写锁（pid=${err.details?.owner?.pid ?? '?'}），本轮跳过事务恢复与清理`);
  }

  // ---------- 2 WAL ----------
  try {
    const txns = listTxns(rootDir);
    result.txn.total = txns.length;
    for (const t of txns) {
      if (t.state !== 'pending') continue;
      if (!handle) {
        result.txn.details.push({ txnId: t.txnId, target: t.target, action: 'skipped-lock-busy' });
        continue;
      }
      result.txn.pending++;
      try {
        const r = resolvePending(rootDir, t);
        result.txn.details.push({ txnId: t.txnId, target: t.target, action: r.action, observedHash: r.observedHash });
        eventLog(rootDir, {
          event: `txn-${r.action}`, at: iso(now()), txnId: t.txnId,
          target: t.target, observedHash: r.observedHash,
          quarantine: r.quarantine ? relOf(p.root, r.quarantine) : undefined,
        });
        if (r.action === 'committed') result.txn.committed++;
        else if (r.action === 'aborted') {
          result.txn.aborted++;
          result.txn.replayable.push(t.txnId);
        } else {
          result.txn.quarantined++;
          result.status = 'BROKEN';
          result.reasons.push(`事务 ${t.txnId} 目标 hash 与 before/after 都不符，已隔离：${t.target}（禁止自动覆盖）`);
        }
      } catch (err) {
        result.txn.details.push({ txnId: t.txnId, target: t.target, action: 'error', error: err.message });
        result.status = 'BROKEN';
        result.reasons.push(`事务 ${t.txnId} 恢复失败：${err.message}`);
      }
    }
    if (result.txn.aborted > 0 && result.status === 'OK') {
      result.status = 'DEGRADED';
      result.reasons.push(`${result.txn.aborted} 个事务已标记 aborted（可重放，库本身未被改动）`);
    }
  } catch (err) {
    result.status = 'BROKEN';
    result.reasons.push(`事务恢复过程异常：${err.message}`);
  }

  // ---------- 3 清理 & 补记（需要锁；抢不到就跳过） ----------
  if (handle) {
    try {
      const sup = recoverSupersedeTransactions(rootDir, { now });
      result.supersede = sup;
      if (sup.recovered.length) eventLog(rootDir, { event: 'supersede-recovered', at: iso(now()), txns: sup.recovered });
      if (sup.rolledBack.length) eventLog(rootDir, { event: 'supersede-rolled-back', at: iso(now()), txns: sup.rolledBack });
      if (sup.unrecoverable.length) {
        result.status = 'BROKEN';
        result.reasons.push(`${sup.unrecoverable.length} 个 supersede 事务状态无法自动判定（已标记 unrecoverable，等待人工核对）：${sup.unrecoverable.map((x) => x.txnId).join('、')}`);
      }
      for (const e of sup.errors) {
        if (result.status === 'OK') result.status = 'DEGRADED';
        result.reasons.push(`supersede 事务恢复出错：${e.txnId ?? e.file ?? '?'} → ${e.error}`);
      }
    } catch (err) {
      result.status = result.status === 'BROKEN' ? 'BROKEN' : 'DEGRADED';
      result.reasons.push(`supersede 事务恢复异常：${err.message}`);
    }
    try {
      result.cleanup.tmp = cleanupTmpFiles(rootDir, { now });
      if (result.cleanup.tmp.deleted.length) {
        eventLog(rootDir, { event: 'tmp-cleaned', at: iso(now()), deleted: result.cleanup.tmp.deleted });
      }

      result.cleanup.versions = purgeVersions(rootDir, { now });
      if (result.cleanup.versions.deleted.length) {
        eventLog(rootDir, {
          event: 'versions-purged', at: iso(now()),
          deleted: result.cleanup.versions.deleted.length,
          manifestPath: result.cleanup.versions.manifestPath,
        });
      }

      result.cleanup.pendingIndex = repairPendingIndex(rootDir, { now, lock: handle });
      const pi = result.cleanup.pendingIndex;
      if (pi.resolved.length) {
        eventLog(rootDir, { event: 'pending-index-resolved', at: iso(now()), resolved: pi.resolved });
      }
      for (const o of pi.orphans) {
        eventLog(rootDir, { event: 'pending-index-orphan', at: iso(now()), ...o });
        result.reasons.push(`索引补记孤儿：${o.entryId}（${o.entryPath}）${o.reason}，索引未改动`);
      }
      for (const e of pi.errors) {
        result.reasons.push(`索引补记失败：${e.entryId ?? '(未解析行)'} → ${e.reason}`);
      }
      if (pi.orphans.length || pi.errors.length || (pi.skipped && pi.unresolvedCount > 0)) {
        if (result.status === 'OK') result.status = 'DEGRADED';
      }
    } catch (err) {
      result.status = result.status === 'BROKEN' ? 'BROKEN' : 'DEGRADED';
      result.reasons.push(`清理/补记过程异常：${err.message}`);
    }
  }

  // 释放锁（verify 是只读，不需要锁）
  if (handle) {
    try { handle.release(); } catch (err) { result.reasons.push(`释放自检锁失败：${err.message}`); }
  }

  // ---------- 4 verify ----------
  try {
    const report = verify(rootDir);
    // 已知的 pending/orphan 条目会让 verify 报 diskOnly；它们已被登记，不算 BROKEN
    const pi = result.cleanup.pendingIndex;
    const trackedPaths = new Set(
      [...pi.orphans, ...pi.errors]
        .map((x) => x.entryPath)
        .filter(Boolean)
        .map((x) => String(x).split(path.sep).join('/')),
    );
    const accountedDiskOnly = report.diskOnly
      .filter((d) => trackedPaths.has(String(d.path).split(path.sep).join('/'))).length;
    const effectiveErrors = report.summary.errors - accountedDiskOnly;

    result.verify = {
      healthy: report.summary.healthy,
      errors: report.summary.errors,
      effectiveErrors,
      accountedDiskOnly,
      warnings: report.summary.warnings,
      counts: report.counts,
      indexOnly: report.indexOnly.length,
      diskOnly: report.diskOnly.length,
      missingFields: report.missingFields.length,
      duplicates: report.duplicates.index.length + report.duplicates.disk.length,
      filenameMismatch: report.filenameMismatch.length,
      malformedIndexLines: report.malformedIndexLines.length,
      indexSha256: report.hashes.index.sha256,
    };
    if (effectiveErrors > 0) {
      result.status = 'BROKEN';
      result.reasons.push(`完整性检查发现 ${effectiveErrors} 处错误`);
    } else if (accountedDiskOnly > 0) {
      result.reasons.push(`${accountedDiskOnly} 条「磁盘有、索引无」已登记为 pending 索引，按 DEGRADED 处理`);
    }
  } catch (err) {
    result.verify = { error: err.message };
    if (result.status !== 'BROKEN') result.status = 'DEGRADED';
    result.reasons.push(`完整性检查无法完成：${err.message}`);
  }

  // ---------- 5 落详情 ----------
  const detailsPath = path.join(p.selfcheckDir, `selfcheck-${tsFile(now())}.json`);
  result.detailsPath = detailsPath;
  try {
    writeJsonAtomic(detailsPath, result);
  } catch (err) {
    result.reasons.push(`详情写入失败：${err.message}`);
  }
  eventLog(rootDir, { event: 'selfcheck-done', at: iso(now()), status: result.status, detailsPath });
  return result;
}

export function formatSelfcheck(r, opts = {}) {
  const L = [];
  L.push(`记忆库自检  ${r.startedAt}`);
  L.push(`根目录：${r.root}`);
  L.push('');
  L.push(`1) 锁：${r.lock.presentBefore ? (r.lock.stale ? '存在遗留锁' : '存在活动锁') : '无'}` +
    `（处理：${r.lock.action}，owner=${r.lock.owner ? `pid ${r.lock.owner.pid} / ${r.lock.owner.reason ?? '-'}` : '-'}）`);
  L.push(`2) 事务：共 ${r.txn.total} 条，pending ${r.txn.pending} 条 → 补记 committed ${r.txn.committed} / aborted ${r.txn.aborted} / 隔离 ${r.txn.quarantined}`);
  for (const d of r.txn.details) {
    L.push(`     ${d.txnId} ${d.target ?? ''} → ${d.action}${d.error ? `（${d.error}）` : ''}`);
  }

  const c = r.cleanup ?? {};
  const tmp = c.tmp ?? { deleted: [], kept: [] };
  L.push(`3) 清理临时文件：删 ${tmp.deleted.length} 个（>24h），保留 ${tmp.kept.length} 个`);
  for (const d of tmp.deleted) L.push(`     ${d.path}`);
  const v = c.versions ?? { deleted: [], kept: 0, groups: 0 };
  L.push(`4) versions 保留：${v.groups} 组，删 ${v.deleted.length} 个，留 ${v.kept} 个` +
    (v.manifestPath ? `；账本 ${path.basename(v.manifestPath)}` : ''));
  const pi = c.pendingIndex ?? { processed: 0, resolved: [], orphans: [], errors: [] };
  const sup = r.supersede ?? { recovered: [], rolledBack: [], unrecoverable: [], errors: [] };
  L.push(`4b) supersede 事务：恢复完成 ${sup.recovered.length} / 回滚 ${sup.rolledBack.length} / 无法判定 ${sup.unrecoverable.length} / 错误 ${sup.errors.length}`);
  L.push(`5) 索引补记：pending ${pi.processed} 条 → 补上 ${pi.resolved.length} / 孤儿 ${pi.orphans.length} / 失败 ${pi.errors.length}` +
    (pi.skipped ? '（锁被占用，已跳过）' : ''));
  for (const x of pi.orphans) L.push(`     孤儿 ${x.entryId}（${x.entryPath}）：${x.reason}`);
  for (const x of pi.errors) L.push(`     失败 ${x.entryId ?? '(未解析行)'}：${x.reason}`);

  if (r.verify?.error) L.push(`6) 完整性检查：无法完成（${r.verify.error}）`);
  else if (r.verify) {
    L.push(`6) 完整性检查：${r.verify.healthy ? '健康' : `发现 ${r.verify.errors} 处错误`}` +
      `（index ${r.verify.counts.indexLines} 行 / entries ${r.verify.counts.entryFiles} 文件 / 对上 ${r.verify.counts.matched}）`);
  }
  if (r.reasons.length) {
    L.push('');
    L.push('原因：');
    for (const s of r.reasons) L.push(`  - ${s}`);
  }
  L.push('');
  L.push(`结论：${r.status}  详情：${r.detailsPath}`);
  if (opts.verbose && r.verify?.indexSha256) L.push(`index.md sha256：${r.verify.indexSha256}`);
  return L.join('\n');
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, json: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') args.root = argv[++i];
    else if (a.startsWith('--root=')) args.root = a.slice(7);
    else if (a === '--json') args.json = true;
    else if (a === '--verbose') args.verbose = true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let r;
  try {
    r = selfcheck({ root: args.root });
  } catch (err) {
    console.error(`自检失败：${err.message}`);
    process.exit(2);
  }
  if (args.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else console.log(formatSelfcheck(r, { verbose: args.verbose }));
  if (r.status === 'BROKEN') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

export { ENGINE_DIR, STALE_LOCK_MS, TMP_MAX_AGE_MS, VERSIONS_KEEP_PER_TARGET, VERSIONS_MAX_AGE_MS, DAY_MS };
