// supersede.mjs — memory_supersede 的多文件可恢复事务（归档 + 改索引 + 移除旧条目）
//
// 使用 writer.mjs 的写锁 / 原子写 / WAL：归档文件和 index.md 各自走 writeFile（带 WAL 与版本备份），
// 另在本模块 journal（.engine/supersede/<txnId>.json）记录整个 supersede 事务的状态。
// 崩溃后 recoverSupersedeTransactions() 可检测并恢复：
//   - 归档存在且索引已标记 superseded → 完成删除旧条目（幂等）
//   - 归档存在但索引未变、旧条目仍在 → 回滚删除归档
//   - 旧条目已不在但归档缺失 → 标记 unrecoverable，不静默掩盖
import fs from 'node:fs';
import path from 'node:path';
import {
  WriterError, enginePaths, ensureEngine, withWriterLock, writeFile,
  writeJsonAtomic, sha256, iso, randHex,
} from './writer.mjs';
import { parseIndex } from './parse.mjs';
import { ID_RE } from './write-entry.mjs';

const JOURNAL_DIR = 'supersede';

function journalDir(rootDir) {
  return path.join(enginePaths(rootDir).engineDir, JOURNAL_DIR);
}

function journalPath(rootDir, txnId) {
  return path.join(journalDir(rootDir), `${txnId}.json`);
}

function relOf(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function readMaybeBuffer(file) {
  try { return fs.readFileSync(file); } catch { return null; }
}

function indexLineId(line) {
  const m = /^-\s+\d{4}-\d{2}-\d{2}\s+(\S+)/.exec(line);
  return m ? m[1] : null;
}

function nextTxnId(nowMs) {
  const d = new Date(nowMs);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `sup-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${p(d.getUTCMilliseconds(), 3)}-${process.pid}-${randHex(4)}`;
}

function markSupersededIndex(indexText, id, by) {
  let found = false;
  const lines = String(indexText).split(/\r?\n/).map((line) => {
    if (!line.startsWith('- ')) return line;
    if (indexLineId(line) === id) {
      found = true;
      return `${line}（superseded→${by}）`;
    }
    return line;
  });
  return { text: lines.join('\n'), found };
}

function writeJournal(rootDir, journal) {
  writeJsonAtomic(journalPath(rootDir, journal.txnId), journal);
}

function backupEntry(rootDir, txnId, entryBuf) {
  const p = ensureEngine(rootDir);
  fs.mkdirSync(p.versionsDir, { recursive: true });
  const dest = path.join(p.versionsDir, `${txnId}.removed`);
  const fd = fs.openSync(dest, 'wx');
  try {
    fs.writeFileSync(fd, entryBuf);
    try { fs.fsyncSync(fd); } catch { /* ignore */ }
  } finally { fs.closeSync(fd); }
  return relOf(rootDir, dest);
}

function removeEntryFile(rootDir, journal) {
  const entryAbs = path.resolve(rootDir, journal.entryPath);
  // 删除前先确认归档已经在库里且内容与旧条目一致，绝不出现归档缺失却删原文件。
  const archiveAbs = path.resolve(rootDir, journal.archivePath);
  const archived = readMaybeBuffer(archiveAbs);
  if (archived === null || sha256(archived) !== journal.entryHash) {
    throw new WriterError('SUPERSEDE_ARCHIVE_MISSING', `归档文件缺失或内容不符，拒绝删除旧条目：${journal.archivePath}`);
  }
  if (!journal.entryBackupPath || !fs.existsSync(path.resolve(rootDir, journal.entryBackupPath))) {
    // 兼容已经写好的 journal：此时归档内容本身就是备份
    backupEntry(rootDir, journal.txnId, archived);
  }
  try {
    fs.unlinkSync(entryAbs);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function listJournals(rootDir) {
  const dir = journalDir(rootDir);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      out.push({ file: path.join(dir, name), data: JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) });
    } catch (err) {
      out.push({ file: path.join(dir, name), data: null, error: err.message });
    }
  }
  return out;
}

/**
 * 执行一次 memory_supersede 多文件事务。
 * @param {{rootDir:string,id:string,by:string,reason?:string|null,now?:Function,hooks?:object,lockHandle?:object}} o
 */
export function supersedeMemoryEntry({ rootDir, id, by, reason = null, now = Date.now, hooks = {}, lockHandle = null } = {}) {
  if (!rootDir) throw new WriterError('BAD_ARGS', 'supersedeMemoryEntry 缺少 rootDir');
  const cleanId = String(id ?? '').trim();
  const cleanBy = String(by ?? '').trim();
  if (!ID_RE.test(cleanId) || !ID_RE.test(cleanBy)) throw new WriterError('BAD_ARGS', 'id / by 格式应为 YYYYMMDD-NNN');
  if (cleanId === cleanBy) throw new WriterError('BAD_ARGS', 'id 与 by 不能相同');

  const run = (lock) => {
    const root = path.resolve(rootDir);
    const indexPath = path.join(root, 'index.md');
    if (!fs.existsSync(indexPath)) throw new WriterError('BAD_ARGS', `索引文件缺失：${indexPath}，拒绝在无索引状态下取代`);
    const entryRel = `entries/${cleanId}.md`;
    const byRel = `entries/${cleanBy}.md`;
    const entryAbs = path.join(root, 'entries', `${cleanId}.md`);
    const byAbs = path.join(root, 'entries', `${cleanBy}.md`);
    if (!fs.existsSync(entryAbs)) throw new WriterError('BAD_ARGS', `找不到条目 ${cleanId}（${entryRel}）`);
    if (!fs.existsSync(byAbs)) throw new WriterError('BAD_ARGS', `找不到取代它的新条目 ${cleanBy}（${byRel}）`);
    const archiveRel = `archive/${cleanId.slice(0, 4)}/${cleanId}-superseded-by-${cleanBy}.md`;
    const archiveAbs = path.join(root, ...archiveRel.split('/'));
    const archiveDirAbs = path.dirname(archiveAbs);
    if (fs.existsSync(archiveAbs)) throw new WriterError('CONFLICT', `归档目标已存在：${archiveRel}`);

    const indexBuf = fs.readFileSync(indexPath);
    const indexBeforeText = indexBuf.toString('utf8');
    const parsedIndex = parseIndex(indexBeforeText);
    if (!parsedIndex.items.some((item) => item.id === cleanId)) {
      throw new WriterError('BAD_ARGS', `索引中找不到旧条目 ${cleanId} 的行，拒绝取代`);
    }
    const entryBuf = fs.readFileSync(entryAbs);
    const entryHash = sha256(entryBuf);
    const marked = markSupersededIndex(indexBeforeText, cleanId, cleanBy);
    if (!marked.found) throw new WriterError('BAD_ARGS', `索引中没有 ${cleanId} 的可标记行`);
    const indexAfterText = marked.text;
    const indexBeforeHash = sha256(indexBuf);
    const indexAfterHash = sha256(Buffer.from(indexAfterText, 'utf8'));

    const nowMs = now();
    const txnId = nextTxnId(nowMs);
    fs.mkdirSync(journalDir(root), { recursive: true });
    // 测试注入的失败点：在真正改动文件前先抛出（模拟进程崩溃/中断）
    const hook = (name) => { if (typeof hooks[name] === 'function') hooks[name]({ txnId, root }); };
    const simulateCrash = (point) => {
      if (hooks.simulateCrashAt === point) {
        const err = new Error(`模拟崩溃（${point}）`);
        err.code = 'SIMULATED_CRASH';
        err.txnId = txnId;
        throw err;
      }
      hook(point);
    };

    fs.mkdirSync(archiveDirAbs, { recursive: true });
    const journal = {
      txnId, kind: 'supersede', state: 'pending',
      id: cleanId, by: cleanBy, reason: reason == null ? null : String(reason),
      entryPath: entryRel, entryHash,
      archivePath: archiveRel, archiveHash: entryHash,
      indexPath: 'index.md', indexBeforeHash, indexAfterHash, indexBeforeText,
      startedAt: iso(nowMs), pid: process.pid,
    };
    writeJournal(root, journal);
    simulateCrash('beforeArchive');

    let archiveWritten = false;
    let indexWritten = false;
    try {
      // 1) 归档文件走 writeFile（WAL + 原子 + 版本备份）
      writeFile({
        root, target: archiveRel, content: entryBuf, expectedHash: null, op: 'create',
        reason: 'supersede:archive', lockHandle: lock, now,
      });
      archiveWritten = true;
      simulateCrash('afterArchive');

      // 2) index.md 走 writeFile（WAL + 原子 + 版本备份）
      writeFile({
        root, target: 'index.md', content: indexAfterText, expectedHash: indexBeforeHash, op: 'update',
        reason: 'supersede:index', lockHandle: lock, now,
      });
      indexWritten = true;
      simulateCrash('afterIndex');

      // 3) 记录旧条目备份，再删除原条目（删除前确认归档存在且哈希一致）
      journal.entryBackupPath = backupEntry(root, txnId, entryBuf);
      writeJournal(root, journal);
      simulateCrash('beforeUnlink');
      removeEntryFile(root, journal);
      simulateCrash('afterUnlink');

      journal.state = 'committed';
      journal.committedAt = iso(now());
      writeJournal(root, journal);
      return { txnId, archive: archiveRel, entryPath: entryRel, entryHash, indexHash: indexAfterHash };
    } catch (err) {
      if (err?.code === 'SIMULATED_CRASH') {
        // 模拟崩溃：故意不改 journal / 不回滚，交由 recoverSupersedeTransactions 处理；
        // 但真实进程里仍有 finally 释放锁（withWriterLock 的 finally）。
        throw err;
      }
      // 正常失败：尝试回滚到一致状态，回滚失败则明确标记并报错
      const rollbackErrors = [];
      try {
        if (indexWritten) {
          const curBuf = readMaybeBuffer(indexPath);
          const curHash = curBuf === null ? null : sha256(curBuf);
          writeFile({
            root, target: 'index.md', content: indexBeforeText, expectedHash: curHash, op: 'update',
            reason: 'supersede:rollback-index', lockHandle: lock, now,
          }).catch?.(() => {});
        }
      } catch (rbErr) { rollbackErrors.push(`恢复索引失败：${rbErr.message}`); }
      try {
        if (archiveWritten || fs.existsSync(archiveAbs)) fs.rmSync(archiveAbs, { force: true });
      } catch (rbErr) { rollbackErrors.push(`删除归档失败：${rbErr.message}`); }
      if (rollbackErrors.length === 0) {
        journal.state = 'rolled-back';
        journal.rolledBackAt = iso(now());
        journal.error = { code: err.code ?? 'ERROR', message: err.message };
        try { writeJournal(root, journal); } catch { /* 保留 pending 由恢复流程处理 */ }
        throw err;
      }
      journal.state = 'recovery-needed';
      journal.error = { code: err.code ?? 'ERROR', message: `${err.message}；${rollbackErrors.join('；')}` };
      try { writeJournal(root, journal); } catch { /* ignore */ }
      throw new WriterError('SUPERSEDE_ROLLBACK_FAILED', `supersede 失败且回滚未完成：${rollbackErrors.join('；')}；事务日志 ${journalPath(root, txnId)}`, { txnId });
    }
  };

  if (lockHandle) return run(lockHandle);
  return withWriterLock({ rootDir, reason: `mcp:memory_supersede:${cleanId}->${cleanBy}`, now }, run);
}

/**
 * 恢复未完成的 supersede 事务（幂等；供 selfcheck / MCP 启动时调用）。
 * @returns {{recovered:string[], rolledBack:string[], unrecoverable:object[], errors:object[]}}
 */
export function recoverSupersedeTransactions(rootDir, { now = Date.now } = {}) {
  const root = path.resolve(rootDir);
  const result = { recovered: [], rolledBack: [], unrecoverable: [], errors: [] };
  if (!fs.existsSync(root)) return result;
  const journals = listJournals(root);
  for (const item of journals) {
    if (item.error || !item.data) {
      result.errors.push({ file: item.file, error: item.error ?? 'unreadable journal' });
      continue;
    }
    const journal = item.data;
    if (journal.kind !== 'supersede' || journal.state !== 'pending') continue;
    try {
      const entryAbs = path.resolve(root, journal.entryPath);
      const archiveAbs = path.resolve(root, journal.archivePath);
      const indexPath = path.resolve(root, journal.indexPath ?? 'index.md');
      const indexBuf = readMaybeBuffer(indexPath);
      const indexHash = indexBuf === null ? null : sha256(indexBuf);
      const archiveBuf = readMaybeBuffer(archiveAbs);
      const archiveHash = archiveBuf === null ? null : sha256(archiveBuf);
      const entryExists = fs.existsSync(entryAbs);
      const indexDone = indexHash === journal.indexAfterHash;
      const indexBefore = indexHash === journal.indexBeforeHash;
      const archiveDone = archiveHash === journal.entryHash;

      if (archiveDone && indexDone) {
        // 归档与索引都完成：删除旧条目（若还在）→ committed
        removeEntryFile(root, journal);
        writeJournal(root, { ...journal, state: 'committed', committedAt: iso(now()), recoveredBy: 'recoverSupersedeTransactions' });
        result.recovered.push(journal.txnId);
        continue;
      }
      if (archiveDone && indexBefore) {
        // 归档已写但索引未改：原条目仍在（或可从归档恢复）→ 回滚删除归档
        if (!entryExists) {
          const dir = path.dirname(entryAbs);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(entryAbs, archiveBuf);
        }
        fs.rmSync(archiveAbs, { force: true });
        writeJournal(root, { ...journal, state: 'rolled-back', rolledBackAt: iso(now()), recoveredBy: 'recoverSupersedeTransactions' });
        result.rolledBack.push(journal.txnId);
        continue;
      }
      if (!archiveBuf && indexBefore && entryExists) {
        writeJournal(root, { ...journal, state: 'rolled-back', rolledBackAt: iso(now()), recoveredBy: 'recoverSupersedeTransactions' });
        result.rolledBack.push(journal.txnId);
        continue;
      }
      // 其它组合：不自动覆盖/删除，明确标 unrecoverable 供人工处理
      const next = { ...journal, state: 'unrecoverable', flaggedAt: iso(now()), recoveredBy: 'recoverSupersedeTransactions',
        observed: { hasArchive: Boolean(archiveBuf), archiveHash, indexHash, entryExists } };
      writeJournal(root, next);
      result.unrecoverable.push({ txnId: journal.txnId, id: journal.id, by: journal.by, observed: next.observed, journal: journalPath(root, journal.txnId) });
    } catch (err) {
      result.errors.push({ txnId: journal.txnId, error: err.message });
    }
  }
  return result;
}
