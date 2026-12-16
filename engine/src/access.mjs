// access.mjs — Memory Agent 身份与访问策略（由 MCP 服务启动配置注入，不由模型工具参数填写）
//
// 环境变量：
//   MEMORY_AGENT_ID        可信 Agent 标识（由 Host/启动器注入，模型不能通过工具参数改）
//   MEMORY_ACCESS_PROFILE  JSON 字符串（策略对象）或内置档位名：
//                            legacy-local（未配置身份的旧 Host 兼容）
//                            my-agent / pi / readonly
// 默认拒绝未授权 Scope：无身份且未配置时仅走 legacy-local 兼容档位；
// 只配置了 MEMORY_AGENT_ID 时走保守的 agent-default（只读 user_global + 自己的 private，不能读 legacy）。
import { SCOPES, scopeOf, ownerAgentOf, projectOf } from './scope.mjs';

const ALL_SCOPES = [...SCOPES];
const READ_WRITE_SCOPES = ['user_global', 'agent_private', 'project_shared'];

const PRESETS = {
  'legacy-local': {
    name: 'legacy-local',
    readScopes: ['user_global', 'project_shared', 'episodic', 'legacy_unclassified'],
    writeScopes: ['user_global', 'legacy_unclassified'],
    allowedProjects: ['*'],
    readAgents: ['*'],
    allowAdd: true,
    allowSupersede: true,
    collectEvents: true,
    defaultScope: 'user_global',
  },
  'my-agent': {
    name: 'my-agent',
    readScopes: ['user_global', 'project_shared', 'agent_private', 'episodic', 'legacy_unclassified'],
    writeScopes: ['user_global', 'project_shared', 'agent_private'],
    allowedProjects: ['*'],
    readAgents: ['self'],
    allowAdd: true,
    allowSupersede: true,
    collectEvents: true,
    defaultScope: 'user_global',
  },
  pi: {
    name: 'pi',
    readScopes: ['user_global', 'project_shared', 'agent_private', 'episodic', 'legacy_unclassified'],
    writeScopes: ['user_global', 'project_shared', 'agent_private'],
    allowedProjects: ['*'],
    readAgents: ['self'],
    allowAdd: true,
    allowSupersede: true,
    collectEvents: true,
    defaultScope: 'user_global',
  },
  readonly: {
    name: 'readonly',
    readScopes: ['user_global', 'project_shared', 'agent_private'],
    writeScopes: [],
    allowedProjects: ['*'],
    readAgents: ['self'],
    allowAdd: false,
    allowSupersede: false,
    collectEvents: false,
    defaultScope: 'user_global',
  },
  'agent-default': {
    name: 'agent-default',
    readScopes: ['user_global', 'agent_private', 'project_shared'],
    writeScopes: ['agent_private'],
    allowedProjects: [],
    readAgents: ['self'],
    allowAdd: true,
    allowSupersede: false,
    collectEvents: false,
    defaultScope: 'agent_private',
  },
  'deny-all': {
    name: 'deny-all',
    readScopes: [],
    writeScopes: [],
    allowedProjects: [],
    readAgents: [],
    allowAdd: false,
    allowSupersede: false,
    collectEvents: false,
    defaultScope: 'agent_private',
  },
};

function normalizeList(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))];
}

function normalizeProfile(raw, { name, agentId, error = null } = {}) {
  const readScopes = normalizeList(raw.readScopes).filter((s) => SCOPES.includes(s));
  const writeScopes = normalizeList(raw.writeScopes).filter((s) => SCOPES.includes(s));
  const allowedProjects = normalizeList(raw.allowedProjects, ['*']);
  const readAgents = normalizeList(raw.readAgents, ['self']);
  const defaultScope = SCOPES.includes(raw.defaultScope) ? raw.defaultScope : (writeScopes[0] ?? 'agent_private');
  return {
    name: name ?? raw.name ?? 'custom',
    agentId: agentId ?? '',
    readScopes,
    writeScopes,
    allowedProjects,
    readAgents,
    allowAdd: raw.allowAdd === true,
    allowSupersede: raw.allowSupersede === true,
    collectEvents: raw.collectEvents === true,
    defaultScope,
    error,
  };
}

/**
 * 从启动环境读取访问策略。非法 JSON / 未知档位 -> fail closed（deny-all），并带 error 供日志报告。
 */
export function loadAccessProfile(env = process.env) {
  const agentId = typeof env.MEMORY_AGENT_ID === 'string' ? env.MEMORY_AGENT_ID.trim() : '';
  const rawProfile = typeof env.MEMORY_ACCESS_PROFILE === 'string' ? env.MEMORY_ACCESS_PROFILE.trim() : '';
  if (!rawProfile) {
    const base = agentId ? PRESETS['agent-default'] : PRESETS['legacy-local'];
    return normalizeProfile(base, { name: base.name, agentId });
  }
  if (rawProfile.startsWith('{') || rawProfile.startsWith('[')) {
    try {
      const parsed = JSON.parse(rawProfile);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return normalizeProfile(PRESETS['deny-all'], { name: 'deny-all', agentId, error: 'MEMORY_ACCESS_PROFILE 必须是 JSON 对象' });
      }
      // 身份不能从 profile 里伪造：只认 MEMORY_AGENT_ID；若 profile 里写了 agentId 与 env 不同则拒绝。
      if (parsed.agentId && agentId && String(parsed.agentId).trim() !== agentId) {
        return normalizeProfile(PRESETS['deny-all'], { name: 'deny-all', agentId, error: 'MEMORY_ACCESS_PROFILE.agentId 与 MEMORY_AGENT_ID 不一致' });
      }
      return normalizeProfile(parsed, { name: parsed.name ?? 'custom', agentId });
    } catch (err) {
      return normalizeProfile(PRESETS['deny-all'], { name: 'deny-all', agentId, error: `MEMORY_ACCESS_PROFILE JSON 解析失败：${err.message}` });
    }
  }
  const preset = PRESETS[rawProfile];
  if (!preset) return normalizeProfile(PRESETS['deny-all'], { name: 'deny-all', agentId, error: `未知 MEMORY_ACCESS_PROFILE 档位：${rawProfile}` });
  return normalizeProfile(preset, { name: rawProfile, agentId });
}

function agentInList(profile, list, ownerId, { includeSelf = true } = {}) {
  const items = Array.isArray(list) ? list : [];
  if (items.includes('*')) return true;
  if (ownerId && items.includes(ownerId)) return true;
  if (includeSelf && ownerId && profile.agentId && ownerId === profile.agentId) return true;
  return false;
}

function projectAllowed(profile, projectId) {
  const list = Array.isArray(profile.allowedProjects) ? profile.allowedProjects : [];
  if (list.includes('*')) return true;
  if (!projectId) return false;
  return list.includes(projectId);
}

/** 能否读取该条目（在检索/按 id 取全文前统一调用，不能只在展示层过滤）。 */
export function canReadEntry(profile, entry) {
  if (!profile || !entry) return false;
  const scope = scopeOf(entry);
  if (!profile.readScopes.includes(scope)) return false;
  if (scope === 'agent_private') {
    if (profile.readAgents.includes('*')) return true;
    const owner = ownerAgentOf(entry);
    if (!owner) return profile.agentId === '' ? true : false;
    if (owner === profile.agentId) return true;
    return profile.readAgents.includes(owner);
  }
  if (scope === 'project_shared') {
    const project = projectOf(entry);
    if (profile.allowedProjects.includes('*')) return true;
    return Boolean(project) && profile.allowedProjects.includes(project);
  }
  // user_global / episodic / legacy_unclassified 由 readScopes 决定；
  // episodic 不自动开放（必须显式在 readScopes 中）。
  return true;
}

/** 新增时能否写入该 scope（owner/project 必须符合 profile）。 */
export function canWriteScope(profile, scope, { projectId = null, ownerAgentId = null } = {}) {
  if (!profile || !profile.allowAdd) return false;
  if (!SCOPES.includes(scope)) return false;
  if (!profile.writeScopes.includes(scope)) return false;
  if (scope === 'agent_private') {
    const owner = ownerAgentId || profile.agentId;
    if (!profile.agentId || owner !== profile.agentId) return false;
    return true;
  }
  if (scope === 'project_shared') {
    return projectAllowed(profile, projectId);
  }
  return true;
}

/** Supersede 比 add 更严格：必须 allowSupersede、能读目标、目标 scope 可写，且私有条目必须属于自己。 */
export function canSupersedeEntry(profile, entry) {
  if (!profile || !profile.allowAdd || !profile.allowSupersede) return false;
  if (!canReadEntry(profile, entry)) return false;
  const scope = scopeOf(entry);
  if (!profile.writeScopes.includes(scope)) return false;
  if (scope === 'agent_private') {
    const owner = ownerAgentOf(entry);
    return Boolean(profile.agentId) && owner === profile.agentId;
  }
  if (scope === 'project_shared') {
    const project = projectOf(entry);
    return profile.allowedProjects.includes('*') || (Boolean(project) && profile.allowedProjects.includes(project));
  }
  return true;
}

export function canAdd(profile) {
  return Boolean(profile?.allowAdd);
}

export function canCollectEvents(profile) {
  return Boolean(profile?.collectEvents);
}

export function defaultWriteScope(profile) {
  if (!profile) return null;
  if (profile.writeScopes.includes(profile.defaultScope)) return profile.defaultScope;
  return profile.writeScopes[0] ?? null;
}

export const LONG_TERM_SCOPES = READ_WRITE_SCOPES;
export { PRESETS, ALL_SCOPES };
