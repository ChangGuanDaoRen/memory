// Scope / Agent 身份 / Access Profile / MCP 工具越权防护测试（临时 fixture，不碰真实库）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEntry } from '../src/parse.mjs';
import { scopeOf, ownerAgentOf, projectOf } from '../src/scope.mjs';
import { loadAccessProfile, canReadEntry, canWriteScope, canSupersedeEntry } from '../src/access.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'mcp-server.mjs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-scope-'));
  fs.mkdirSync(path.join(root, 'entries'), { recursive: true });
  const entries = {
    '20260101-001': `# 20260101-001\n\n日期：2026-01-01\n来源：test\n标签：事实\n为什么记：用户跨项目偏好测试\nschemaVersion: 2\nscope: user_global\ncreatedBy: pi\n\n用户喜欢先结论后依据，这是用户级长期偏好。\n`,
    '20260101-002': `# 20260101-002\n\n日期：2026-01-01\n来源：test\n标签：事实\n为什么记：agent A 私有测试\nschemaVersion: 2\nscope: agent_private\nownerAgentId: agent-a\n\nagent-a 的私有工作方法：先列证据。\n`,
    '20260101-003': `# 20260101-003\n\n日期：2026-01-01\n来源：test\n标签：事实\n为什么记：项目共享测试\nschemaVersion: 2\nscope: project_shared\nprojectId: proj-x\n\nproj-x 的架构决定：只用本地事务。\n`,
    '20260101-004': `# 20260101-004\n\n日期：2026-01-01\n来源：旧数据\n标签：事实\n为什么记：旧未分类测试\n\n这是没有 scope 字段的旧记忆，内容涉及 记忆检索 历史。\n`,
  };
  for (const [id, text] of Object.entries(entries)) fs.writeFileSync(path.join(root, 'entries', `${id}.md`), text, 'utf8');
  fs.writeFileSync(path.join(root, 'index.md'), [
    '- 2026-01-01 20260101-001 | 用户偏好测试 | 事实 | 用户跨项目偏好测试',
    '- 2026-01-01 20260101-002 | 私有记忆测试 | 事实 | agent A 私有测试',
    '- 2026-01-01 20260101-003 | 项目记忆测试 | 事实 | 项目共享测试',
    '- 2026-01-01 20260101-004 | 旧记忆测试 | 事实 | 旧未分类测试',
  ].join('\n') + '\n', 'utf8');
  return root;
}

function runSession(lines, rootDir, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, MEMORY_ROOT: rootDir, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let outBuf = ''; let errBuf = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { outBuf += d; });
    child.stderr.on('data', (d) => { errBuf += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('timeout')); }, 15000);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      const out = outBuf.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
      resolve({ out, stderr: errBuf });
    });
    for (const line of lines) child.stdin.write(`${line}\n`);
    child.stdin.end();
  });
}

function init(extra = []) {
  return [
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}',
    ...extra,
  ];
}

test('parseEntry：可选元数据解析与旧条目向后兼容', () => {
  const root = fixture();
  const old = parseEntry(fs.readFileSync(path.join(root, 'entries', '20260101-004.md'), 'utf8'), { relPath: 'entries/20260101-004.md' });
  assert.equal(old.scope, null);
  assert.equal(old.schemaVersion, 1);
  assert.equal(scopeOf(old), 'legacy_unclassified');
  const p = parseEntry(fs.readFileSync(path.join(root, 'entries', '20260101-002.md'), 'utf8'));
  assert.equal(p.schemaVersion, 2);
  assert.equal(p.scope, 'agent_private');
  assert.equal(p.ownerAgentId, 'agent-a');
  assert.equal(ownerAgentOf(p), 'agent-a');
  assert.equal(scopeOf(p), 'agent_private');
  const proj = parseEntry(fs.readFileSync(path.join(root, 'entries', '20260101-003.md'), 'utf8'));
  assert.equal(projectOf(proj), 'proj-x');
});

test('Access Profile：身份来自环境、默认拒绝越权 Scope、私有与项目范围受约束', () => {
  const legacy = loadAccessProfile({});
  assert.equal(legacy.name, 'legacy-local');
  const profileA = loadAccessProfile({
    MEMORY_AGENT_ID: 'agent-a',
    MEMORY_ACCESS_PROFILE: JSON.stringify({
      readScopes: ['user_global', 'agent_private', 'project_shared'],
      writeScopes: ['user_global', 'agent_private', 'project_shared'],
      allowedProjects: ['proj-x'], readAgents: ['self'], allowAdd: true, allowSupersede: true, defaultScope: 'user_global',
    }),
  });
  const entryGlobal = { scope: 'user_global' };
  const entryPrivateA = { scope: 'agent_private', ownerAgentId: 'agent-a' };
  const entryPrivateB = { scope: 'agent_private', ownerAgentId: 'agent-b' };
  const entryProjX = { scope: 'project_shared', projectId: 'proj-x' };
  const entryProjY = { scope: 'project_shared', projectId: 'proj-y' };
  const entryLegacy = {};
  assert.equal(profileA.agentId, 'agent-a');
  assert.equal(canReadEntry(profileA, entryGlobal), true);
  assert.equal(canReadEntry(profileA, entryPrivateA), true);
  assert.equal(canReadEntry(profileA, entryPrivateB), false, '不能读其他 Agent 私有记忆');
  assert.equal(canReadEntry(profileA, entryProjX), true);
  assert.equal(canReadEntry(profileA, entryProjY), false, '不能读未授权项目');
  assert.equal(canReadEntry(profileA, entryLegacy), false, '未分类旧条目不自动开放');
  assert.equal(canWriteScope(profileA, 'agent_private', { ownerAgentId: 'agent-b' }), false, '不能以别人身份写私有');
  assert.equal(canWriteScope(profileA, 'agent_private', { ownerAgentId: 'agent-a' }), true);
  assert.equal(canWriteScope(profileA, 'project_shared', { projectId: 'proj-y' }), false);
  assert.equal(canSupersedeEntry(profileA, entryPrivateB), false);

  const noProfile = loadAccessProfile({ MEMORY_AGENT_ID: 'agent-c' });
  assert.equal(noProfile.name, 'agent-default');
  assert.equal(canReadEntry(noProfile, entryLegacy), false);
  assert.equal(canReadEntry(noProfile, entryGlobal), true);
  assert.equal(canReadEntry(noProfile, entryPrivateB), false);
  assert.equal(canSupersedeEntry(noProfile, entryGlobal), false, '默认 agent 没有 supersede 权限');

  const bad = loadAccessProfile({ MEMORY_ACCESS_PROFILE: '{bad json' });
  assert.equal(bad.name, 'deny-all');
  assert.equal(canReadEntry(bad, entryGlobal), false);
  // profile 里伪造 agentId 与 env 不一致 → fail closed
  const spoof = loadAccessProfile({ MEMORY_AGENT_ID: 'agent-a', MEMORY_ACCESS_PROFILE: JSON.stringify({ agentId: 'agent-b', readScopes: ['user_global'], allowAdd: true }) });
  assert.equal(spoof.name, 'deny-all');
});

test('MCP 工具：context/search/get 按身份隔离，get 不泄露无权条目存在性，add 身份与 scope 受限', async () => {
  const root = fixture();
  const envA = {
    MEMORY_AGENT_ID: 'agent-a',
    MEMORY_ACCESS_PROFILE: JSON.stringify({
      readScopes: ['user_global', 'agent_private', 'project_shared'],
      writeScopes: ['user_global', 'agent_private', 'project_shared'],
      allowedProjects: ['proj-x'], readAgents: ['self'], allowAdd: true, allowSupersede: true, defaultScope: 'user_global',
    }),
  };
  const res = await runSession(init([
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"私有工作方法"}}}',
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"架构决定"}}}',
    '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"memory_get","arguments":{"ids":["20260101-002","20260101-003","20260101-004"]}}}',
    '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"memory_add","arguments":{"title":"伪造身份","body":"x","type":"事实","source":"test","why":"测试身份不能伪造","ownerAgentId":"agent-b"}}}',
  ]), root, envA);
  const r2 = res.out.find((x) => x.id === 2);
  assert.match(r2.result.content[0].text, /20260101-002/);
  const r3 = res.out.find((x) => x.id === 3);
  assert.match(r3.result.content[0].text, /20260101-003/);
  const rows = JSON.parse(res.out.find((x) => x.id === 4).result.content[0].text);
  assert.equal(rows[0].found, true, 'agent-a 自己的私有记忆可读');
  assert.equal(rows[1].found, true, '授权项目记忆可读');
  assert.equal(rows[2].found, false, '未分类旧记忆默认不可读');
  const r5 = res.out.find((x) => x.id === 5);
  assert.equal(r5.error?.code, -32602, '模型传 ownerAgentId 必须被拒绝');
  assert.match(r5.error.message, /不能由模型填写/);

  // agent-b 不能读 agent-a 的私有条目；与不存在 id 返回相同结构
  const envB = {
    MEMORY_AGENT_ID: 'agent-b',
    MEMORY_ACCESS_PROFILE: JSON.stringify({
      readScopes: ['user_global', 'agent_private', 'project_shared'], writeScopes: ['user_global'], allowedProjects: [], readAgents: ['self'], allowAdd: true, allowSupersede: false,
    }),
  };
  const resB = await runSession(init([
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"memory_context","arguments":{"task":"agent-a 私有工作方法"}}}',
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"memory_get","arguments":{"ids":["20260101-002","29991231-999"]}}}',
  ]), root, envB);
  const ctxB = resB.out.find((x) => x.id === 2).result.content[0].text;
  assert.equal(ctxB.includes('agent-a 的私有工作方法'), false);
  const rowsB = JSON.parse(resB.out.find((x) => x.id === 3).result.content[0].text);
  assert.deepEqual(rowsB[0], rowsB[1].id === '29991231-999' ? { ...rowsB[1], id: '20260101-002' } : rowsB[0]);
  assert.equal(rowsB[0].found, false);
  assert.equal(rowsB[1].found, false);
});

test('MCP memory_add / supersede：scope 写入与权限检查（越权 add/替代被拒绝）', async () => {
  const root = fixture();
  const env = {
    MEMORY_AGENT_ID: 'agent-a',
    MEMORY_ACCESS_PROFILE: JSON.stringify({
      readScopes: ['user_global', 'agent_private', 'project_shared'],
      writeScopes: ['user_global', 'agent_private', 'project_shared'],
      allowedProjects: ['proj-x'], readAgents: ['self'], allowAdd: true, allowSupersede: true, defaultScope: 'user_global',
    }),
  };
  const res = await runSession(init([
    '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"memory_add","arguments":{"title":"新增用户级规则","body":"先给结论再给依据","type":"决策","source":"2026-12-16 用户原话","why":"以后汇报都按这个格式","scope":"user_global"}}}',
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"memory_add","arguments":{"title":"越权项目记忆","body":"x","type":"事实","source":"test","why":"测试越权项目写入应被拒绝","scope":"project_shared","projectId":"proj-y"}}}',
    '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"memory_add","arguments":{"title":"私有方法二","body":"私有正文","type":"事实","source":"test","why":"测试私有条目归属当前 Agent","scope":"agent_private"}}}',
  ]), root, env);
  const added = JSON.parse(res.out.find((x) => x.id === 2).result.content[0].text);
  assert.equal(added.ok, true);
  assert.equal(added.scope, 'user_global');
  const file = fs.readFileSync(path.join(root, 'entries', `${added.id}.md`), 'utf8');
  assert.match(file, /scope: user_global/);
  assert.match(file, /createdBy: agent-a/);
  assert.equal(res.out.find((x) => x.id === 3).error?.code, -32602);
  const priv = JSON.parse(res.out.find((x) => x.id === 4).result.content[0].text);
  assert.equal(priv.ownerAgentId, 'agent-a');
  const privFile = fs.readFileSync(path.join(root, 'entries', `${priv.id}.md`), 'utf8');
  assert.match(privFile, /ownerAgentId: agent-a/);

  // 没有 allowSupersede 的 agent 不能 supersede
  const noSup = await runSession(init([
    '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"memory_supersede","arguments":{"id":"20260101-004","by":"20260101-001"}}}',
  ]), root, { ...env, MEMORY_ACCESS_PROFILE: JSON.stringify({ readScopes: ['legacy_unclassified'], writeScopes: ['legacy_unclassified'], allowAdd: true, allowSupersede: false }) });
  assert.equal(noSup.out.find((x) => x.id === 5).error?.code, -32602);
  assert.match(noSup.out.find((x) => x.id === 5).error.message, /没有 supersede 权限/);
});
