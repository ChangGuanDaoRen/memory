// writer.mjs — 记忆库写入器（零依赖）
//
// 保证（尽力而为，边界见 README）：
//   报成功 ⇒ 目标文件内容 = 新内容（写后重读校验通过）；
//   报失败（非 crash 路径）⇒ 目标文件保持写入前的内容，临时文件与锁已清理。
//
// 写入协议（顺序不许改）：
//   1 拿锁 → 2 读当前内容算 sha256 → 3 expectedHash 不符抛 CONFLICT
//   → 4 同目录临时文件 → 5 fsync → 6 rename 原子替换 → 7 重读校验
//   → 8 追加 changes/<YYYYMMDD>.jsonl → 9 释放锁
// 写前先落 WAL：.engine/txn/<txnId>.json（state=pending）+ <txnId>.payload。
//
// 本模块不在顶层执行任何 IO，所有入口都接受 root 参数，可被单测直接调用。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const ENGINE_DIR = '.engine';
export const LOCK_NAME = 'writer.lock';
export const HEARTBEAT_MS = 30_000;
export const STALE_LOCK_MS = 120_000;
export const DEFAULT_ROOT = process.env.MEMORY_ROOT?.trim() || path.join(os.homedir(), 'memory-data');

const TMP_PREFIX = '.tmp-';
const OWNER_FILE = 'owner.json';

// ---------------------------------------------------------------- 错误类型

export class WriterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WriterError';
    this.code = code;
    this.details = details;
  }
}

/** 模拟进程猝死：不清理、不释放锁、不改 txn 状态，直接抛出。仅供测试与演练。 */
export class SimulatedCrash extends Error {
  constructor(at, details = {}) {
    super(`模拟崩溃（${at}）`);
    this.name = 'SimulatedCrash';
    this.code = 'SIMULATED_CRASH';
    this.at = at;
    this.details = details;
  }
}

// ---------------------------------------------------------------- 小工具

export function sha256(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function iso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? t : null;
}

function randHex(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

/** 原子写 JSON（同目录 tmp + rename），避免读到半截文件 */
function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  ensureDir(dir);
  const tmp = path.join(dir, `${TMP_PREFIX}${process.pid}-${randHex(4)}`);
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** 追加一行 JSONL；失败抛错（调用方决定是否致命） */
function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(obj) + '\n', null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readMaybe(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function fdFsyncDir(dir) {
  // Windows 上目录 fsync 不保证支持，尽力而为
  let fd = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function assertInside(root, absTarget) {
  const rel = path.relative(root, absTarget);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new WriterError('OUTSIDE_ROOT', `目标文件不在记忆库根目录内：${absTarget}（root=${root}）`, {
      root, target: absTarget,
    });
  }
  if (rel.split(path.sep)[0] === ENGINE_DIR) {
    throw new WriterError('RESERVED_PATH', `拒绝写入引擎自有目录：${rel}`, { root, target: absTarget });
  }
}

function changeLogFile(engineDir, ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const name = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.jsonl`;
  return path.join(engineDir, 'changes', name);
}

// ---------------------------------------------------------------- 路径

export function enginePaths(rootDir = DEFAULT_ROOT) {
  const root = path.resolve(rootDir);
  const engineDir = path.join(root, ENGINE_DIR);
  return {
    root,
    engineDir,
    lockDir: path.join(engineDir, LOCK_NAME),
    ownerFile: path.join(engineDir, LOCK_NAME, OWNER_FILE),
    txnDir: path.join(engineDir, 'txn'),
    versionsDir: path.join(engineDir, 'versions'),
    changesDir: path.join(engineDir, 'changes'),
    quarantineDir: path.join(engineDir, 'quarantine'),
    logDir: path.join(engineDir, 'log'),
    selfcheckDir: path.join(engineDir, 'selfcheck'),
  };
}

export function ensureEngine(rootDir = DEFAULT_ROOT) {
  const p = enginePaths(rootDir);
  ensureDir(p.engineDir);
  return p;
}

// ---------------------------------------------------------------- 锁

/**
 * 读锁现状（不抢、不回收）。
 * @returns {{present, owner, heartbeatAtMs, ageMs, stale, dirMtimeMs}}
 */
export function readLock(rootDir = DEFAULT_ROOT, opts = {}) {
  const now = opts.now ?? Date.now();
  const { lockDir, ownerFile } = enginePaths(rootDir);
  const present = fs.existsSync(lockDir);
  if (!present) return { present: false, owner: null, heartbeatAtMs: null, ageMs: null, stale: false };

  let owner = null;
  try {
    owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  } catch {
    owner = null;
  }
  const dirMtimeMs = (() => {
    try { return fs.statSync(lockDir).mtimeMs; } catch { return null; }
  })();
  const beat = toMs(owner?.heartbeatAt) ?? dirMtimeMs;
  const ageMs = beat == null ? null : now - beat;
  const staleMs = opts.staleMs ?? STALE_LOCK_MS;
  return {
    present: true,
    owner,
    heartbeatAtMs: beat,
    ageMs,
    stale: ageMs != null && ageMs > staleMs,
    dirMtimeMs,
  };
}

function lockLog(rootDir, record) {
  const p = enginePaths(rootDir);
  try {
    appendJsonl(path.join(p.logDir, 'lock-events.jsonl'), record);
  } catch (err) {
    // 日志失败不影响锁的正确性
    try { console.error(`[writer] 锁日志写入失败：${err.message}`); } catch { /* ignore */ }
  }
}

/** 把遗留锁挪走并回收；返回 true 表示本次回收成功 */
function reclaimStaleLock(rootDir, info, nowMs) {
  const { lockDir } = enginePaths(rootDir);
  const tomb = `${lockDir}.stale-${process.pid}-${randHex(4)}`;
  try {
    fs.renameSync(lockDir, tomb);
  } catch (err) {
    if (err.code === 'ENOENT') return false; // 别人先回收了
    throw err;
  }
  lockLog(rootDir, {
    event: 'stale-lock-reclaimed',
    at: iso(nowMs),
    reason: `heartbeatAt 超过 ${STALE_LOCK_MS}ms 未更新`,
    ageMs: info.ageMs,
    oldOwner: info.owner,
    tombstone: path.basename(tomb),
    byPid: process.pid,
  });
  fs.rmSync(tomb, { recursive: true, force: true });
  return true;
}

/**
 * 拿锁。已被人持有 → 立刻抛 LOCK_BUSY（不等待）；遗留锁 → 记录后回收再拿。
 * @returns {{root, lockDir, owner, heartbeat, release, stopHeartbeat}}
 */
export function acquireLock(rootDir = DEFAULT_ROOT, opts = {}) {
  const {
    reason = null,
    pid = process.pid,
    host = os.hostname(),
    now = Date.now,
    staleMs = STALE_LOCK_MS,
    heartbeatMs = HEARTBEAT_MS,
    autoHeartbeat = true,
    maxAttempts = 6,
  } = opts;

  const p = ensureEngine(rootDir);
  const lockDir = p.lockDir;
  const ownerFile = p.ownerFile;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const nowMs = now();
    try {
      fs.mkdirSync(lockDir); // 原子：已存在抛 EEXIST
      const owner = {
        pid,
        host,
        startedAt: iso(nowMs),
        heartbeatAt: iso(nowMs),
        reason,
      };
      writeJsonAtomic(ownerFile, owner);
      return makeLockHandle(p, owner, { now, heartbeatMs, autoHeartbeat });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      const info = readLock(p.root, { now: nowMs, staleMs });
      if (info.present && !info.stale) {
        throw new WriterError('LOCK_BUSY', `锁已被 pid=${info.owner?.pid ?? '?'} 持有（心跳 ${info.ageMs}ms 前）`, {
          lockDir,
          owner: info.owner,
          ageMs: info.ageMs,
        });
      }
      if (info.present && info.stale) {
        if (reclaimStaleLock(p.root, info, nowMs)) continue;
        continue; // 别人回收了，重试拿锁
      }
      // present=false：刚被释放，继续重试
    }
  }
  throw new WriterError('LOCK_BUSY', `尝试 ${maxAttempts} 次仍未拿到锁：${lockDir}`, { lockDir });
}

function makeLockHandle(p, owner, { now, heartbeatMs, autoHeartbeat }) {
  let stopped = false;
  let timer = null;

  const beat = () => {
    if (stopped) return null;
    const next = { ...owner, heartbeatAt: iso(now()) };
    try {
      writeJsonAtomic(p.ownerFile, next);
      owner.heartbeatAt = next.heartbeatAt;
      return next;
    } catch {
      return null;
    }
  };

  if (autoHeartbeat && heartbeatMs > 0) {
    timer = setInterval(beat, heartbeatMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  const stopHeartbeat = () => {
    if (timer) { clearInterval(timer); timer = null; }
  };

  const handle = {
    root: p.root,
    lockDir: p.lockDir,
    owner,
    heartbeat: beat,
    stopHeartbeat,
    release() {
      stopped = true;
      stopHeartbeat();
      return releaseLock({ paths: p, owner });
    },
  };
  return handle;
}

/** 只更新心跳；锁不存在或不是自己 → 返回 null */
export function touchLock(rootDir = DEFAULT_ROOT, opts = {}) {
  const now = opts.now ?? Date.now;
  const { lockDir, ownerFile } = enginePaths(rootDir);
  if (!fs.existsSync(lockDir)) return null;
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  } catch {
    return null;
  }
  if (opts.pid != null && owner.pid !== opts.pid) return null;
  const next = { ...owner, heartbeatAt: iso(now()) };
  writeJsonAtomic(ownerFile, next);
  return next;
}

/** 释放锁。锁已不属于自己则不动它。 */
export function releaseLock(target) {
  const paths = target?.paths ?? enginePaths(typeof target === 'string' ? target : target?.root);
  const owner = target?.owner ?? null;
  let current = null;
  try {
    current = JSON.parse(fs.readFileSync(paths.ownerFile, 'utf8'));
  } catch {
    current = null;
  }
  if (owner && current && (current.pid !== owner.pid || current.startedAt !== owner.startedAt)) {
    return false; // 锁已被回收给别人，别删别人的
  }
  try {
    fs.rmSync(paths.lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 引擎写锁的作用域包装：拿 .engine/writer.lock → 执行 fn(lockHandle) → 一定释放。
 * fn 可以同步，也可以返回 Promise；抛错/拒绝都先释放锁再上抛。
 * 拿不到锁（被别的进程/调用方持有）→ 立刻抛 WriterError('LOCK_BUSY')，不排队、不等待。
 *
 * 供「一次锁内做多步文件操作」的调用方复用（例如 memory_supersede 的
 * 改名归档 + 改索引），保证与 writeFile / writeMemoryEntry 互斥。
 *
 * @param {{rootDir?:string, reason?:string} & object} o  除 rootDir 外的字段透传 acquireLock
 * @param {(lock:object)=>any} fn
 */
export function withWriterLock(o = {}, fn) {
  if (typeof fn !== 'function') throw new WriterError('BAD_ARGS', 'withWriterLock 需要回调函数', {});
  const { rootDir = DEFAULT_ROOT, ...opts } = o ?? {};
  const lock = acquireLock(rootDir, opts);
  let released = false;
  const release = () => {
    if (released) return false;
    released = true;
    return lock.release();
  };
  let out;
  try {
    out = fn(lock);
  } catch (err) {
    release();
    throw err;
  }
  if (out && typeof out.then === 'function') {
    return Promise.resolve(out).then(
      (v) => {
        release();
        return v;
      },
      (err) => {
        release();
        throw err;
      },
    );
  }
  release();
  return out;
}

// ---------------------------------------------------------------- WAL

function newTxnId(nowMs, pid) {
  const d = new Date(nowMs);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return [
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T`,
    `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${p(d.getUTCMilliseconds(), 3)}`,
    `-${pid}-${randHex(3)}`,
  ].join('');
}

export function txnPath(rootDir, txnId) {
  return path.join(enginePaths(rootDir).txnDir, `${txnId}.json`);
}

export function readTxn(rootDir, txnId) {
  try {
    return JSON.parse(fs.readFileSync(txnPath(rootDir, txnId), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function writeTxn(rootDir, txn) {
  writeJsonAtomic(txnPath(rootDir, txn.txnId), txn);
  return txn;
}

export function listTxns(rootDir = DEFAULT_ROOT) {
  const { txnDir } = enginePaths(rootDir);
  if (!fs.existsSync(txnDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(txnDir).sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(txnDir, name), 'utf8')));
    } catch (err) {
      out.push({ txnId: name.replace(/\.json$/, ''), state: 'unreadable', error: err.message });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 写入

/**
 * 原子写一个文件（带锁、冲突检测、WAL、changes 日志）。
 *
 * @param {object} o
 * @param {string} o.root 记忆库根目录
 * @param {string} o.target 目标文件（绝对路径，或相对 root）
 * @param {string|Buffer} o.content 新内容
 * @param {string|null} [o.expectedHash] 期望的写入前 hash；不匹配抛 CONFLICT
 * @param {string} [o.op] create|update|...（默认按是否存在推断）
 * @param {string} [o.reason] 写锁理由，写进 owner.json
 * @param {number} [o.staleMs] 遗留锁阈值（测试用）
 * @param {number} [o.heartbeatMs] 心跳间隔（测试用）
 * @param {Function} [o.hooks] {beforeRename, afterRename, beforeReadback, afterReadback}
 * @param {string|null} [o.simulateCrashAt] beforeLock|beforeRename|afterRename —— 模拟进程猝死
 */
export function writeFile(o = {}) {
  const {
    root: rootDir = DEFAULT_ROOT,
    target,
    content,
    expectedHash,
    op: opIn,
    reason = 'write',
    now = Date.now,
    staleMs = STALE_LOCK_MS,
    heartbeatMs = HEARTBEAT_MS,
    autoHeartbeat = false, // 写入是同步短事务，默认不开定时器
    hooks = {},
    simulateCrashAt = null,
    // 调用方已持有锁时传入 handle：本函数不再拿锁/放锁（writeMemoryEntry 用）
    lockHandle = null,
  } = o;

  if (!target) throw new WriterError('BAD_ARGS', 'writeFile 缺少 target');
  if (content === undefined || content === null) throw new WriterError('BAD_ARGS', 'writeFile 缺少 content');

  const p = ensureEngine(rootDir);
  const absTarget = path.resolve(p.root, target);
  assertInside(p.root, absTarget);

  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const afterHash = sha256(buf);
  const relTarget = path.relative(p.root, absTarget).split(path.sep).join('/');

  if (simulateCrashAt === 'beforeLock') throw new SimulatedCrash('beforeLock', { target: relTarget });

  const ownsLock = lockHandle == null;
  const handle = lockHandle ?? acquireLock(p.root, { reason, now, staleMs, heartbeatMs, autoHeartbeat });

  let tmpPath = null;
  let txn = null;
  let crashed = false;
  const warnings = [];
  const hook = (name) => { if (typeof hooks[name] === 'function') hooks[name]({ absTarget, relTarget, txn }); };

  try {
    // 2. 读当前内容 + hash
    const before = readMaybe(absTarget);
    const beforeHash = before === null ? null : sha256(before);

    // 3. 冲突检测（不匹配 → 什么都不写）
    if (expectedHash !== undefined && expectedHash !== beforeHash) {
      throw new WriterError('CONFLICT', `期望 hash ${String(expectedHash).slice(0, 12)}… 但当前是 ${String(beforeHash ?? 'null').slice(0, 12)}…`, {
        target: relTarget,
        expectedHash,
        currentHash: beforeHash,
        existed: before !== null,
      });
    }

    // WAL：先落旧版本快照与 payload，再落 pending 意图
    const nowMs = now();
    const txnId = newTxnId(nowMs, process.pid);

    let beforePathRel = null;
    if (before !== null) {
      const beforeAbs = path.join(p.versionsDir, `${txnId}.before`);
      ensureDir(p.versionsDir);
      const bfd = fs.openSync(beforeAbs, 'wx');
      try {
        fs.writeFileSync(bfd, before);
        fs.fsyncSync(bfd);
      } finally {
        fs.closeSync(bfd);
      }
      beforePathRel = path.relative(p.root, beforeAbs).split(path.sep).join('/');
    }

    const payloadAbs = path.join(p.txnDir, `${txnId}.payload`);
    ensureDir(p.txnDir);
    const payloadFd = fs.openSync(payloadAbs, 'wx');
    try {
      fs.writeFileSync(payloadFd, buf);
      fs.fsyncSync(payloadFd);
    } finally {
      fs.closeSync(payloadFd);
    }
    txn = {
      txnId,
      op: opIn ?? (beforeHash === null ? 'create' : 'update'),
      target: relTarget,
      targetAbs: absTarget,
      beforeHash,
      beforePath: beforePathRel,
      beforeBytes: before === null ? 0 : before.length,
      afterHash,
      payloadPath: path.relative(p.engineDir, payloadAbs).split(path.sep).join('/'),
      state: 'pending',
      startedAt: iso(nowMs),
      pid: process.pid,
      host: os.hostname(),
    };
    writeTxn(p.root, txn);

    // 4. 同目录临时文件
    const dir = path.dirname(absTarget);
    ensureDir(dir);
    tmpPath = path.join(dir, `${TMP_PREFIX}${process.pid}-${randHex(6)}`);
    const fd = fs.openSync(tmpPath, 'wx');
    try {
      // 5. fsync
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (simulateCrashAt === 'beforeRename') throw new SimulatedCrash('beforeRename', { txnId });
    hook('beforeRename');

    // 6. 原子替换
    fs.renameSync(tmpPath, absTarget);
    tmpPath = null;

    if (simulateCrashAt === 'afterRename') throw new SimulatedCrash('afterRename', { txnId });
    hook('afterRename');

    // 7. 重读校验
    hook('beforeReadback');
    const back = fs.readFileSync(absTarget);
    const backHash = sha256(back);
    if (backHash !== afterHash) {
      // 尽力回滚到写入前状态，保证「报失败 = 没写」
      if (before !== null) {
        const rbTmp = path.join(dir, `${TMP_PREFIX}${process.pid}-${randHex(6)}`);
        const rfd = fs.openSync(rbTmp, 'wx');
        try { fs.writeFileSync(rfd, before); fs.fsyncSync(rfd); } finally { fs.closeSync(rfd); }
        fs.renameSync(rbTmp, absTarget);
      } else {
        try { fs.unlinkSync(absTarget); } catch { /* ignore */ }
      }
      throw new WriterError('VERIFY_FAILED', `写后重读 hash 不符：期望 ${afterHash.slice(0, 12)}… 实得 ${backHash.slice(0, 12)}…`, {
        target: relTarget, expectedHash: afterHash, actualHash: backHash, rolledBack: true,
      });
    }
    hook('afterReadback');
    fdFsyncDir(dir);

    // 已提交：之后任何失败都只记 warning，不再报失败
    txn.state = 'committed';
    txn.committedAt = iso(now());
    try {
      writeTxn(p.root, txn);
    } catch (err) {
      warnings.push(`txn 标记 committed 失败（selfcheck 可凭 hash 补记）：${err.message}`);
    }

    // 8. changes 日志
    const changesFile = changeLogFile(p.engineDir, now());
    try {
      appendJsonl(changesFile, {
        ts: iso(now()),
        txnId,
        op: txn.op,
        target: relTarget,
        beforeHash,
        beforePath: beforePathRel,
        beforeBytes: before === null ? 0 : before.length,
        afterHash,
        bytes: buf.length,
        pid: process.pid,
        host: txn.host,
      });
    } catch (err) {
      warnings.push(`changes 日志追加失败：${err.message}`);
    }

    return {
      ok: true,
      txnId,
      op: txn.op,
      target: relTarget,
      beforeHash,
      beforePath: beforePathRel,
      afterHash,
      bytes: buf.length,
      changesFile: path.relative(p.root, changesFile).split(path.sep).join('/'),
      warnings,
    };
  } catch (err) {
    if (err instanceof SimulatedCrash) {
      crashed = true;
      throw err; // 模拟猝死：不清理、不放锁、不改 txn
    }

    // 任何失败：清理临时文件
    if (tmpPath) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    }
    // txn 标记 aborted（只有真正没写进去/已回滚才走到这里）
    if (txn && txn.state === 'pending') {
      try {
        txn.state = 'aborted';
        txn.abortedAt = iso(now());
        txn.error = { code: err.code ?? 'ERROR', message: err.message };
        writeTxn(p.root, txn);
      } catch { /* 保留 pending 交 selfcheck 处理 */ }
    }
    throw err;
  } finally {
    if (!crashed && ownsLock) {
      try { handle.release(); } catch (err) { warnings.push(`释放锁失败：${err.message}`); }
    }
  }
}

/** 便捷：读某文件的当前 sha256（不存在 → null） */
export function hashOfFile(rootDir, target) {
  const p = enginePaths(rootDir);
  const abs = path.resolve(p.root, target);
  assertInside(p.root, abs);
  const buf = readMaybe(abs);
  return buf === null ? null : sha256(buf);
}

export { writeJsonAtomic, appendJsonl, readMaybe, iso, toMs, randHex, STALE_LOCK_MS as STALE_MS };
