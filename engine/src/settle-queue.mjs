// settle-queue.mjs — 每会话的攒批队列（零依赖，纯文件操作，不调模型）
//
// 分工：settle-gate.mjs 只管「这一轮走 fast / batch / skip」，本模块管「攒着还是现在就跑」。
// 攒批的目的不是省事，是省模型调用：一次提炼带 10 轮上下文，比一轮一调便宜一个数量级。
//
// 两个闸门必须都在，缺一个就会失控：
//   1. channel=fast → 立刻跑（信号词命中的轮次本身就是「要马上记」）
//   2. channel=batch → pending 到 10 条，或距上次执行超过 30 分钟才跑
//   skip 连状态文件都不碰——它不可能产生记忆，写了只会把 30 分钟窗口往后推。
//
// 锁是**目录锁**（mkdirSync 原子），不是文件锁：
//   .engine/settle/<sessionId>.lock/ 里放 owner.json，谁 mkdir 成功谁是执行者。
//   拿不到就一律 busy，不重试、不阻塞——被调用方在一个事件循环里等着也没用。
//   超过 5 分钟的锁视为残留（进程猝死留下的），可以回收。
//
// 状态形状（.engine/settle/<sessionId>.json）：
//   { pending: [{ messageId, at }], lastMessageId, lastRunAt, processing }
// processing 是跨进程可见的「正在提炼」标记，与锁同时成立；崩溃后靠 5 分钟超时解开。
//
// 状态文件损坏一律当空状态，不抛错：队列丢一轮只是多花一次钱，抛错会把整条记忆链断掉。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ROOT = process.env.MEMORY_ROOT?.trim() || path.join(os.homedir(), 'memory-data');
export const SETTLE_DIR = path.join('.engine', 'settle');
export const PENDING_THRESHOLD = 10;
export const IDLE_MS = 30 * 60_000;
export const STALE_LOCK_MS = 5 * 60_000;
export const MAX_PENDING = 50;

const OWNER_FILE = 'owner.json';
const STATE_SUFFIX = '.json';
const LOCK_SUFFIX = '.lock';
const TMP_PREFIX = '.tmp-';

// ---------------------------------------------------------------- 小工具

function settleDir(rootDir) {
  return path.join(rootDir || DEFAULT_ROOT, SETTLE_DIR);
}

/** sessionId 可能带路径分隔符或奇怪字符，统一压成安全文件名 */
export function safeName(sessionId) {
  const raw = String(sessionId ?? '').trim();
  if (raw === '') return '';
  return raw.replace(/[^\w.\-]/g, '_').slice(0, 120);
}

function statePath(rootDir, name) {
  return path.join(settleDir(rootDir), name + STATE_SUFFIX);
}

function lockPath(rootDir, name) {
  return path.join(settleDir(rootDir), name + LOCK_SUFFIX);
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function randHex(bytes = 4) {
  return Array.from({ length: bytes * 2 }, () =>
    Math.floor(Math.random() * 16).toString(16),
  ).join('');
}

/** 同目录临时文件 + rename，避免读到半截 JSON */
function writeJsonAtomic(file, obj) {
  const dir = ensureDir(path.dirname(file));
  const tmp = path.join(dir, `${TMP_PREFIX}${process.pid}-${randHex()}`);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function emptyState() {
  return { pending: [], lastMessageId: null, lastRunAt: null, processing: false };
}

/** 把任意读到的值收敛成合法状态，损坏/残缺都退化成空状态 */
function coerce(raw) {
  const st = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return st;
  if (Array.isArray(raw.pending)) {
    st.pending = raw.pending
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({ messageId: p.messageId ?? null, at: Number(p.at) || 0 }))
      .slice(-MAX_PENDING);
  }
  st.lastMessageId = raw.lastMessageId ?? null;
  const last = Number(raw.lastRunAt);
  st.lastRunAt = Number.isFinite(last) && last > 0 ? last : null;
  st.processing = raw.processing === true;
  return st;
}

/** 读状态。文件不存在、JSON 坏了、形状不对，一律返回空状态 */
export function readState({ rootDir, sessionId } = {}) {
  const name = safeName(sessionId);
  if (name === '') return emptyState();
  try {
    const text = fs.readFileSync(statePath(rootDir, name), 'utf8');
    return coerce(JSON.parse(text));
  } catch {
    return emptyState();
  }
}

function writeState({ rootDir, sessionId, state }) {
  const name = safeName(sessionId);
  writeJsonAtomic(statePath(rootDir, name), state);
}

// ---------------------------------------------------------------- 目录锁

function readOwner(lockDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(lockDir, OWNER_FILE), 'utf8'));
    return { pid: raw?.pid ?? null, at: Number(raw?.at) || 0, mtime: null };
  } catch {
    return null;
  }
}

/** 锁的年代：owner.json 里的 at 优先，缺失就退回目录 mtime；都拿不到当「很老」 */
function lockAgeMs(lockDir, now) {
  const owner = readOwner(lockDir);
  if (owner && owner.at > 0) return now - owner.at;
  try {
    return now - fs.statSync(lockDir).mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * 建锁目录（原子）。成功返回 true；已存在返回 false。
 * 已存在且超龄的锁会被回收后再抢一次，只回收一次，回收失败也返回 false。
 */
function tryLock(rootDir, name, now) {
  const dir = lockPath(rootDir, name);
  const create = () => {
    fs.mkdirSync(dir);
    fs.writeFileSync(
      path.join(dir, OWNER_FILE),
      JSON.stringify({ pid: process.pid, at: now }) + '\n',
      'utf8',
    );
    return true;
  };

  // 状态目录建不出来（磁盘满、同名文件占位）→ 保守当 busy，不往上抛
  try {
    ensureDir(settleDir(rootDir));
  } catch {
    return false;
  }

  try {
    return create();
  } catch (e) {
    if (e.code !== 'EEXIST') return false;
  }

  // 已存在：只在超龄时回收
  if (lockAgeMs(dir, now) <= STALE_LOCK_MS) return false;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return create();
  } catch {
    return false;
  }
}

function unlock(rootDir, name) {
  try {
    fs.rmSync(lockPath(rootDir, name), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** 这把锁现在是不是残留（超 5 分钟）——给上层打日志用 */
export function lockIsStale({ rootDir, sessionId, now = Date.now() } = {}) {
  const name = safeName(sessionId);
  if (name === '') return false;
  const dir = lockPath(rootDir, name);
  if (!fs.existsSync(dir)) return false;
  return lockAgeMs(dir, now) > STALE_LOCK_MS;
}

// ---------------------------------------------------------------- 对外四个函数

/**
 * 记录一轮对话，决定要不要立刻提炼。
 *
 * @param {object} input
 * @param {string} [input.rootDir]    记忆库根目录，默认 ~/memory-data
 * @param {string} input.sessionId    会话 id（决定用哪个状态文件和哪把锁）
 * @param {string} [input.messageId]  本轮消息 id，进 pending
 * @param {'fast'|'batch'|'skip'} input.channel  settle-gate 给的通道，未知值按 batch
 * @param {number} [input.now]        当前毫秒时间戳，测试可注入
 * @returns {{shouldRun:boolean, reason:string}}
 */
export function recordTurn({ rootDir, sessionId, messageId, channel, now = Date.now() } = {}) {
  const name = safeName(sessionId);
  if (name === '') return { shouldRun: false, reason: 'no-session' };

  // 已在跑：不看通道，一律让路（fast 也一样，反正 pending 里留着）
  if (readState({ rootDir, sessionId: name }).processing) {
    return { shouldRun: false, reason: 'busy' };
  }

  // skip 不碰状态文件：它不可能产生记忆，写一次只会白白推后 30 分钟窗口
  const isSkip = channel === 'skip';
  const isFast = channel === 'fast';
  if (isSkip) return { shouldRun: false, reason: 'skip' };

  if (!tryLock(rootDir, name, now)) return { shouldRun: false, reason: 'busy' };

  try {
    const state = readState({ rootDir, sessionId: name });
    // 拿到锁之前可能有人刚置了 processing
    if (state.processing) return { shouldRun: false, reason: 'busy' };

    state.pending.push({ messageId: messageId ?? null, at: now });
    if (state.pending.length > MAX_PENDING) state.pending = state.pending.slice(-MAX_PENDING);
    if (messageId != null) state.lastMessageId = messageId;

    let shouldRun = false;
    let reason = 'accumulate';

    if (isFast) {
      shouldRun = true;
      reason = 'fast';
    } else if (state.pending.length >= PENDING_THRESHOLD) {
      shouldRun = true;
      reason = 'threshold';
    } else if (state.lastRunAt !== null && now - state.lastRunAt > IDLE_MS) {
      shouldRun = true;
      reason = 'idle';
    }

    writeState({ rootDir, sessionId: name, state });
    return { shouldRun, reason };
  } finally {
    unlock(rootDir, name);
  }
}

/**
 * 置「正在提炼」并**持有**会话锁，直到 markDone。
 * 拿不到锁说明别人已经占了，返回 { ok:false, reason:'busy' }，不要继续跑。
 *
 * @returns {{ok:boolean, reason:string}}
 */
export function markProcessing({ rootDir, sessionId, now = Date.now() } = {}) {
  const name = safeName(sessionId);
  if (name === '') return { ok: false, reason: 'no-session' };
  if (!tryLock(rootDir, name, now)) return { ok: false, reason: 'busy' };

  try {
    const state = readState({ rootDir, sessionId: name });
    state.processing = true;
    writeState({ rootDir, sessionId: name, state });
    return { ok: true, reason: 'processing' };
  } catch (e) {
    unlock(rootDir, name);
    throw e;
  }
}

/**
 * 收尾：清空 pending、写 lastMessageId 与 lastRunAt、解 processing、释放锁。
 * 即使状态文件已损坏也照样收尾——收尾本身必须幂等可重复。
 *
 * @returns {{ok:boolean, pending:number, lastMessageId:string|null, lastRunAt:number}}
 */
export function markDone({ rootDir, sessionId, lastMessageId, now = Date.now() } = {}) {
  const name = safeName(sessionId);
  if (name === '') return { ok: false, pending: 0, lastMessageId: null, lastRunAt: now };

  const state = readState({ rootDir, sessionId: name });
  state.pending = [];
  state.lastMessageId = lastMessageId ?? state.lastMessageId ?? null;
  state.lastRunAt = now;
  state.processing = false;
  writeState({ rootDir, sessionId: name, state });
  unlock(rootDir, name);

  return { ok: true, pending: 0, lastMessageId: state.lastMessageId, lastRunAt: now };
}

/** 只看 processing 标记，不加锁、不改文件 */
export function isProcessing({ rootDir, sessionId } = {}) {
  return readState({ rootDir, sessionId }).processing === true;
}

export default recordTurn;
