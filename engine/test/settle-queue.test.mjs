// settle-queue.test.mjs — 零依赖测试：node --test test/settle-queue.test.mjs
//
// 全部在系统临时目录里建靶库，绝不碰真实记忆库。
// 时间一律靠注入 now，不 sleep；锁残留靠伪造 owner.json 的时间戳。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  recordTurn,
  markProcessing,
  markDone,
  isProcessing,
  readState,
  lockIsStale,
  safeName,
  SETTLE_DIR,
  PENDING_THRESHOLD,
  IDLE_MS,
  STALE_LOCK_MS,
} from '../src/settle-queue.mjs';

const T0 = Date.parse('2026-12-01T10:00:00.000Z');

/** 每个用例一个独立根目录，互不干扰 */
function mkRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mem-settle-'));
}

function stateFile(root, sessionId) {
  return path.join(root, SETTLE_DIR, safeName(sessionId) + '.json');
}

function lockDir(root, sessionId) {
  return path.join(root, SETTLE_DIR, safeName(sessionId) + '.lock');
}

function readRaw(root, sessionId) {
  return JSON.parse(fs.readFileSync(stateFile(root, sessionId), 'utf8'));
}

// ---------------------------------------------------------------- 1
test('1 fast 立刻 shouldRun:true，reason=fast', () => {
  const root = mkRoot();
  const r = recordTurn({ rootDir: root, sessionId: 's1', messageId: 'm1', channel: 'fast', now: T0 });
  assert.equal(r.shouldRun, true, `实得 ${JSON.stringify(r)}`);
  assert.equal(r.reason, 'fast');

  const st = readRaw(root, 's1');
  assert.equal(st.pending.length, 1, 'fast 也要进 pending（提炼要用到这一轮）');
  assert.equal(st.lastMessageId, 'm1');
  assert.equal(st.processing, false, 'recordTurn 不许自己置 processing');
  assert.equal(fs.existsSync(lockDir(root, 's1')), false, 'recordTurn 结束必须释放锁');
});

// ---------------------------------------------------------------- 2
test('2 batch 第 1 轮不跑（lastRunAt 为空时不算 idlen）', () => {
  const root = mkRoot();
  const r = recordTurn({ rootDir: root, sessionId: 's2', messageId: 'm1', channel: 'batch', now: T0 });
  assert.equal(r.shouldRun, false);
  assert.equal(r.reason, 'accumulate');
  assert.equal(readRaw(root, 's2').pending.length, 1);
});

// ---------------------------------------------------------------- 3
test('3 batch 攒到 10 轮才跑，第 9 轮仍不跑', () => {
  const root = mkRoot();
  for (let i = 1; i <= PENDING_THRESHOLD - 1; i++) {
    const r = recordTurn({ rootDir: root, sessionId: 's3', messageId: `m${i}`, channel: 'batch', now: T0 + i });
    assert.equal(r.shouldRun, false, `第 ${i} 轮不该跑`);
  }
  const tenth = recordTurn({
    rootDir: root, sessionId: 's3', messageId: `m${PENDING_THRESHOLD}`, channel: 'batch', now: T0 + 10,
  });
  assert.equal(tenth.shouldRun, true);
  assert.equal(tenth.reason, 'threshold');
  assert.equal(readRaw(root, 's3').pending.length, PENDING_THRESHOLD);
});

// ---------------------------------------------------------------- 4
test('4 距上次执行超过 30 分钟，pending 只有 1 条也跑', () => {
  const root = mkRoot();
  markDone({ rootDir: root, sessionId: 's4', lastMessageId: 'm0', now: T0 });

  const fresh = recordTurn({ rootDir: root, sessionId: 's4', messageId: 'm1', channel: 'batch', now: T0 + 60_000 });
  assert.equal(fresh.shouldRun, false, '1 分钟后不该跑');

  const stale = recordTurn({
    rootDir: root, sessionId: 's4', messageId: 'm2', channel: 'batch', now: T0 + IDLE_MS + 1,
  });
  assert.equal(stale.shouldRun, true);
  assert.equal(stale.reason, 'idle');
  assert.equal(readRaw(root, 's4').pending.length, 2);
});

// ---------------------------------------------------------------- 5
test('5 skip 完全不改变 pending，也不创建状态文件', () => {
  const root = mkRoot();
  recordTurn({ rootDir: root, sessionId: 's5', messageId: 'm1', channel: 'batch', now: T0 });
  const before = fs.readFileSync(stateFile(root, 's5'), 'utf8');

  const r = recordTurn({ rootDir: root, sessionId: 's5', messageId: 'm2', channel: 'skip', now: T0 + 1000 });
  assert.equal(r.shouldRun, false);
  assert.equal(r.reason, 'skip');
  assert.equal(fs.readFileSync(stateFile(root, 's5'), 'utf8'), before, 'skip 一个字节都不许写');

  const root2 = mkRoot();
  recordTurn({ rootDir: root2, sessionId: 's5b', messageId: 'm1', channel: 'skip', now: T0 });
  assert.equal(fs.existsSync(stateFile(root2, 's5b')), false, '首轮 skip 不该落下状态文件');
});

// ---------------------------------------------------------------- 6
test('6 processing 期间再来 fast → busy，pending 不增', () => {
  const root = mkRoot();
  recordTurn({ rootDir: root, sessionId: 's6', messageId: 'm1', channel: 'batch', now: T0 });
  const p = markProcessing({ rootDir: root, sessionId: 's6', now: T0 });
  assert.equal(p.ok, true, `markProcessing 应成功：${JSON.stringify(p)}`);
  assert.equal(isProcessing({ rootDir: root, sessionId: 's6' }), true);

  const r = recordTurn({ rootDir: root, sessionId: 's6', messageId: 'm2', channel: 'fast', now: T0 + 1 });
  assert.equal(r.shouldRun, false);
  assert.equal(r.reason, 'busy');
  assert.equal(readRaw(root, 's6').pending.length, 1, 'busy 期间不许往 pending 里塞');

  assert.equal(markProcessing({ rootDir: root, sessionId: 's6', now: T0 + 2 }).ok, false, '重入 markProcessing 必须失败');
});

// ---------------------------------------------------------------- 7
test('7 markDone 清空 pending、写 lastMessageId 与 lastRunAt、置 processing=false、释放锁', () => {
  const root = mkRoot();
  for (let i = 1; i <= 3; i++) {
    recordTurn({ rootDir: root, sessionId: 's7', messageId: `m${i}`, channel: 'batch', now: T0 + i });
  }
  markProcessing({ rootDir: root, sessionId: 's7', now: T0 + 10 });
  const doneAt = T0 + 20_000;
  const out = markDone({ rootDir: root, sessionId: 's7', lastMessageId: 'm3', now: doneAt });
  assert.equal(out.ok, true);
  assert.equal(out.lastRunAt, doneAt);

  const st = readRaw(root, 's7');
  assert.deepEqual(st.pending, []);
  assert.equal(st.lastMessageId, 'm3');
  assert.equal(st.lastRunAt, doneAt);
  assert.equal(st.processing, false);
  assert.equal(isProcessing({ rootDir: root, sessionId: 's7' }), false);
  assert.equal(fs.existsSync(lockDir(root, 's7')), false, 'markDone 必须释放锁');
});

// ---------------------------------------------------------------- 8
test('8 超过 5 分钟的残留锁能回收，未超时的锁不给抢', () => {
  const root = mkRoot();
  fs.mkdirSync(path.join(root, SETTLE_DIR), { recursive: true });

  // 4 分钟前的锁：还不算残留
  const live = lockDir(root, 's8');
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(live, 'owner.json'), JSON.stringify({ pid: 999999, at: T0 - STALE_LOCK_MS + 60_000 }));
  assert.equal(lockIsStale({ rootDir: root, sessionId: 's8', now: T0 }), false);
  const blocked = recordTurn({ rootDir: root, sessionId: 's8', messageId: 'm1', channel: 'fast', now: T0 });
  assert.equal(blocked.shouldRun, false);
  assert.equal(blocked.reason, 'busy');
  assert.equal(fs.existsSync(live), true, '不许删活着的锁');

  // 6 分钟前的锁：残留，回收后照常跑
  const dead = lockDir(root, 's8b');
  fs.mkdirSync(dead);
  fs.writeFileSync(path.join(dead, 'owner.json'), JSON.stringify({ pid: 999998, at: T0 - 6 * 60_000 }));
  assert.equal(lockIsStale({ rootDir: root, sessionId: 's8b', now: T0 }), true);
  const r = recordTurn({ rootDir: root, sessionId: 's8b', messageId: 'm1', channel: 'fast', now: T0 });
  assert.equal(r.shouldRun, true, `残留锁应被回收：${JSON.stringify(r)}`);
  assert.equal(fs.existsSync(dead), false);

  // 连 owner.json 都没有（跨进程刚 mkdir 出来）：按目录 mtime 判，不该被当成残留抢掉
  const bare = lockDir(root, 's8c');
  fs.mkdirSync(bare);
  const blocked2 = recordTurn({ rootDir: root, sessionId: 's8c', messageId: 'm1', channel: 'fast', now: Date.now() });
  assert.equal(blocked2.reason, 'busy');
});

// ---------------------------------------------------------------- 9
test('9 不同 sessionId 互不影响：状态、锁、processing 都分开', () => {
  const root = mkRoot();
  recordTurn({ rootDir: root, sessionId: 'a', messageId: 'a1', channel: 'batch', now: T0 });
  recordTurn({ rootDir: root, sessionId: 'b', messageId: 'b1', channel: 'batch', now: T0 });
  recordTurn({ rootDir: root, sessionId: 'b', messageId: 'b2', channel: 'batch', now: T0 + 1 });

  assert.equal(readState({ rootDir: root, sessionId: 'a' }).pending.length, 1);
  assert.equal(readState({ rootDir: root, sessionId: 'b' }).pending.length, 2);

  assert.equal(markProcessing({ rootDir: root, sessionId: 'a', now: T0 + 2 }).ok, true);
  assert.equal(isProcessing({ rootDir: root, sessionId: 'a' }), true);
  assert.equal(isProcessing({ rootDir: root, sessionId: 'b' }), false, 'a 在跑不许挡住 b');

  const bRun = recordTurn({ rootDir: root, sessionId: 'b', messageId: 'b3', channel: 'fast', now: T0 + 3 });
  assert.equal(bRun.shouldRun, true, 'b 不受 a 的 processing 影响');
  assert.equal(readState({ rootDir: root, sessionId: 'b' }).pending.length, 3);

  markDone({ rootDir: root, sessionId: 'a', lastMessageId: 'a1', now: T0 + 4 });
  assert.equal(readState({ rootDir: root, sessionId: 'b' }).pending.length, 3, 'a 收尾不许清 b 的 pending');
});

// ---------------------------------------------------------------- 10
test('10 状态文件损坏时当空状态处理，不抛错', () => {
  const cases = ['{ 这不是 JSON', '', 'null', '[]', '{"pending":"nope","processing":"yes","lastRunAt":"NaN"}', '123'];

  for (const [i, junk] of cases.entries()) {
    const root = mkRoot();
    const sessionId = `corrupt${i}`;
    fs.mkdirSync(path.join(root, SETTLE_DIR), { recursive: true });
    fs.writeFileSync(stateFile(root, sessionId), junk, 'utf8');

    const st = readState({ rootDir: root, sessionId });
    assert.deepEqual(st, { pending: [], lastMessageId: null, lastRunAt: null, processing: false }, `损坏内容：${junk}`);
    assert.equal(isProcessing({ rootDir: root, sessionId }), false);

    let r;
    assert.doesNotThrow(() => {
      r = recordTurn({ rootDir: root, sessionId, messageId: 'm1', channel: 'batch', now: T0 });
    }, `记录损坏状态时抛错了：${junk}`);
    assert.equal(r.shouldRun, false);
    assert.equal(readRaw(root, sessionId).pending.length, 1, '损坏状态应被覆盖成一跳合法状态');

    assert.doesNotThrow(() => markDone({ rootDir: root, sessionId, lastMessageId: 'm1', now: T0 + 5 }));
    assert.equal(readRaw(root, sessionId).pending.length, 0);
  }

  // 状态目录整个是个文件（连 mkdir 都做不到）也只是 busy，不炸
  const root = mkRoot();
  fs.mkdirSync(path.join(root, '.engine'), { recursive: true });
  fs.writeFileSync(path.join(root, SETTLE_DIR), 'not a dir', 'utf8');
  assert.doesNotThrow(() => {
    const r = recordTurn({ rootDir: root, sessionId: 'blocked', messageId: 'm1', channel: 'fast', now: T0 });
    assert.equal(r.shouldRun, false, `目录建不出来时应保守失败：${JSON.stringify(r)}`);
  });
});

// ---------------------------------------------------------------- 11 契约
test('11 参数缺失 / 未知 channel：不抛错，未知 channel 按 batch 处理', () => {
  const root = mkRoot();
  assert.deepEqual(recordTurn({}), { shouldRun: false, reason: 'no-session' });
  assert.deepEqual(recordTurn({ rootDir: root, sessionId: '  ' }), { shouldRun: false, reason: 'no-session' });
  assert.equal(markProcessing({}).ok, false);
  assert.equal(isProcessing({}), false);
  assert.equal(markDone({}).ok, false);

  const r = recordTurn({ rootDir: root, sessionId: 's11', messageId: 'm1', channel: 'weird', now: T0 });
  assert.equal(r.shouldRun, false, '未知通道不许触发执行');
  assert.equal(readState({ rootDir: root, sessionId: 's11' }).pending.length, 1, '未知通道按 batch 攒着，不许丢');

  // sessionId 带路径字符不能穿出目录
  const nasty = recordTurn({ rootDir: root, sessionId: '../../evil', messageId: 'm1', channel: 'fast', now: T0 });
  assert.equal(nasty.shouldRun, true);
  assert.ok(fs.existsSync(stateFile(root, '../../evil')), '安全检查用同一套名字：文件必须落在 settle 目录里');
  assert.equal(fs.existsSync(path.join(root, '..', 'evil.json')), false, '不许写出到库外');
});
