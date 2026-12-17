#!/usr/bin/env node
// events-collect.mjs — 多 Agent 事件采集 CLI（Pi / my-agent；其他 Host 按 adapter 合同扩展）
// 默认只允许 dry-run；写真实库需要 --allow-real。事件写入不自动 git commit。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { collectEvents, pruneEvents } from './events/collector.mjs';
import { loadAccessProfile, canCollectEvents } from './access.mjs';
import { ADAPTERS, ADAPTER_LIST } from './events/adapters/index.mjs';
import { envPolicyFromEnv } from './events/redactor.mjs';
import { REAL_ROOT } from './events.mjs';

/** 运行状态：门禁开着不等于正在采内容——把每一类开关的真实状态打出来，别让人误以为在记完整对话。 */
export function describePolicy(policy = {}) {
  const mark = (v) => (v === true ? '开' : '关');
  return [
    `会话元信息=${mark(policy.captureSessionMeta)}`,
    `用户消息=${mark(policy.captureUserMessages)}`,
    `助手回复=${mark(policy.captureAssistantFinal)}`,
    `工具调用=${mark(policy.captureToolCalls)}`,
    `工具参数=${mark(policy.includeToolArgs)}`,
    `工具结果=${mark(policy.includeToolResults)}`,
  ].join('；');
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--json') o.json = true;
    else if (a === '--allow-real') o.allowReal = true;
    else if (a === '--root') o.rootDir = argv[++i];
    else if (a === '--source') o.source = argv[++i];
    else if (a === '--my-agent-home') o.myAgentHome = argv[++i];
    else if (a === '--pi-sessions') o.sessionsDir = argv[++i];
    else if (a === '--pi-workers') o.workersDir = argv[++i];
    else if (a === '--prune') o.prune = true;
    else if (a === '--retention-days') o.retentionDays = argv[++i];
  }
  return o;
}

export function main(argv = process.argv.slice(2), opts = {}) {
  const a = parseArgs(argv);
  const realRoot = opts.realRoot ?? REAL_ROOT;
  const rootDir = a.rootDir ?? realRoot;
  if (!a.dryRun && path.resolve(rootDir) === path.resolve(realRoot) && !a.allowReal) {
    console.log('拒绝写入真实记忆库：请用 --dry-run 只统计，或 --root <副本> 演练。确需真写加 --allow-real。');
    return { ok: false, refused: true, rootDir };
  }
  const source = String(a.source ?? 'all').toLowerCase();
  const adapters = source === 'all' ? ADAPTER_LIST : [ADAPTERS[source]].filter(Boolean);
  if (adapters.length === 0) throw new Error(`未知事件来源：${source}（可用：pi、my-agent、all）`);
  const adapterOptions = {};
  if (a.myAgentHome) adapterOptions.myAgentHome = a.myAgentHome;
  if (a.sessionsDir) adapterOptions.sessionsDir = a.sessionsDir;
  if (a.workersDir !== undefined) adapterOptions.workersDir = a.workersDir;
  const accessProfile = loadAccessProfile();
  const policy = envPolicyFromEnv();
  if (a.prune) {
    const retention = a.retentionDays ?? process.env.MEMORY_EVENT_RETENTION_DAYS;
    const pruneResult = pruneEvents({ rootDir, retentionDays: retention, dryRun: a.dryRun ?? true });
    if (a.json) console.log(JSON.stringify(pruneResult, null, 2));
    else console.log(`保留期清理 ${pruneResult.dryRun ? '（DRY-RUN）' : ''}：截止 ${pruneResult.cutoffDay}，过期 ${pruneResult.expired} 个文件`);
    return pruneResult;
  }
  if (!canCollectEvents(accessProfile)) {
    const disabled = {
      ok: true, disabled: true, reason: 'COLLECT_EVENTS_DISABLED', written: 0, events: 0,
      access: { agentId: accessProfile?.agentId ?? '', profile: accessProfile?.name ?? 'unknown', collectEvents: false },
      policy: { line: describePolicy(policy), switches: policySwitches(policy) },
    };
    if (a.json) console.log(JSON.stringify(disabled, null, 2));
    else {
      console.log('事件采集已禁用：MEMORY_ACCESS_PROFILE.collectEvents=false');
      console.log(`开关        ${describePolicy(policy)}`);
    }
    return disabled;
  }
  const res = collectEvents({
    rootDir,
    adapters,
    adapterOptions,
    dryRun: a.dryRun ?? false,
    policy,
    accessProfile,
  });
  if (a.json) {
    console.log(JSON.stringify({ ...res, policy: { line: describePolicy(policy), switches: policySwitches(policy) } }, null, 2));
    return res;
  }
  console.log(`模式        ${res.dryRun ? 'DRY-RUN（不写任何文件）' : '真实写入'}`);
  console.log(`采集门禁    ${accessProfile?.name ?? 'unknown'}（collectEvents=true）`);
  console.log(`开关        ${describePolicy(policy)}`);
  console.log(`来源        ${res.sources} 个文件（扫描 ${res.scannedFiles}，总 ${res.lines} 行）`);
  console.log(`事件        ${res.events} 个（过滤 ${res.filtered ?? 0}，脱敏 ${res.redacted ?? 0}）${res.dryRun ? '' : `，新落盘 ${res.written}`}`);
  console.log(`kind 分布   ${JSON.stringify(res.kinds)}`);
  if (res.preview?.length) console.log(`预览        ${res.preview.length} 条（已脱敏，见 --json 的 preview）`);
  if (res.events === 0) console.log('说明        本轮 0 条事件：门禁开着但上面标「关」的内容类型不会采（默认全关，要采按文档逐类开）');
  return res;
}

/** 结构化开关状态（给 --json 与调用方看）。 */
export function policySwitches(policy = {}) {
  return {
    captureSessionMeta: policy.captureSessionMeta === true,
    captureUserMessages: policy.captureUserMessages === true,
    captureAssistantFinal: policy.captureAssistantFinal === true,
    captureToolCalls: policy.captureToolCalls === true,
    includeToolArgs: policy.includeToolArgs === true,
    includeToolResults: policy.includeToolResults === true,
  };
}

// Windows 上 new URL(...).pathname 给出 C:/... 而 process.argv[1] 是 C:\...，直接比会恒不相等，
// 结果是 `node src/events-collect.mjs` 什么都不做。统一走 pathToFileURL + realpath 再比。
const isEntryScript = (() => {
  try {
    if (!process.argv[1]) return false;
    return pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isEntryScript) {
  main();
}
