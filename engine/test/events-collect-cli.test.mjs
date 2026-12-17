// events-collect CLI：入口判断在 Windows 上也要能真正跑起 main；运行状态要把门禁与逐类开关打出来。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describePolicy, policySwitches } from '../src/events-collect.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'src', 'events-collect.mjs');

function emptyDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-cli-'));
  const pi = path.join(base, 'pi-sessions');
  const workers = path.join(base, 'pi-workers');
  const myAgent = path.join(base, 'my-agent');
  const root = path.join(base, 'lib');
  for (const dir of [pi, workers, myAgent, root]) fs.mkdirSync(dir, { recursive: true });
  return { base, pi, workers, myAgent, root };
}

test('describePolicy / policySwitches：默认最小化逐类显示开关', () => {
  const line = describePolicy({});
  for (const label of ['会话元信息', '用户消息', '助手回复', '工具调用', '工具参数', '工具结果']) {
    assert.match(line, new RegExp(`${label}=关`));
  }
  const sw = policySwitches({ captureUserMessages: true });
  assert.equal(sw.captureUserMessages, true);
  assert.equal(sw.captureToolCalls, false);
});

test('CLI 真的会执行 main：--dry-run --json 打印结构化结果与开关（Windows 路径比较不能恒 false）', () => {
  const d = emptyDirs();
  try {
    const r = spawnSync(process.execPath, [
      CLI, '--source', 'all', '--root', d.root,
      '--pi-sessions', d.pi, '--pi-workers', d.workers, '--my-agent-home', d.myAgent,
      '--dry-run', '--json',
    ], {
      encoding: 'utf8', windowsHide: true,
      env: { ...process.env, MEMORY_ACCESS_PROFILE: 'legacy-local', MEMORY_AGENT_ID: '' },
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.dryRun, true);
    assert.equal(out.disabled, undefined);
    assert.ok(out.policy && typeof out.policy.line === 'string');
    assert.match(out.policy.line, /用户消息=(开|关)/);
    assert.equal(out.policy.switches.captureUserMessages, false, '默认最小化：门禁开着也不采内容');
    assert.equal(out.written, 0);
  } finally {
    fs.rmSync(d.base, { recursive: true, force: true });
  }
});

test('CLI 门禁关闭时打印原因与各开关状态', () => {
  const d = emptyDirs();
  try {
    const r = spawnSync(process.execPath, [
      CLI, '--source', 'all', '--root', d.root,
      '--pi-sessions', d.pi, '--pi-workers', d.workers, '--my-agent-home', d.myAgent,
      '--dry-run',
    ], {
      encoding: 'utf8', windowsHide: true,
      env: { ...process.env, MEMORY_ACCESS_PROFILE: 'readonly', MEMORY_AGENT_ID: 'probe' },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /事件采集已禁用/);
    assert.match(r.stdout, /开关\s+会话元信息=关/);
  } finally {
    fs.rmSync(d.base, { recursive: true, force: true });
  }
});
