// scope.mjs — 记忆范围模型与元数据解析（零依赖）
//
// Scope 语义：
//   user_global        跨 Agent 共享的用户级长期记忆（偏好/背景/跨项目决定/行为约束）
//   agent_private      某个 Agent 自己的私有记忆（ownerAgentId 归属）
//   project_shared     某个项目范围共享的记忆（projectId 归属）
//   episodic           会话/任务事件记忆（由事件采集器写入，不等同于长期事实）
//   legacy_unclassified 尚未分类的历史条目（未写 scope 的旧数据；不得自动开放给新 Agent）
export const SCOPES = ['user_global', 'agent_private', 'project_shared', 'episodic', 'legacy_unclassified'];
export const SCOPE_SET = new Set(SCOPES);
export const ENTRY_SCHEMA_VERSION = 2;

export function isScope(value) {
  return SCOPE_SET.has(String(value ?? '').trim());
}

export function normalizeScope(value, fallback = 'legacy_unclassified') {
  const s = String(value ?? '').trim();
  return SCOPE_SET.has(s) ? s : fallback;
}

/** 条目实际生效的 Scope：显式合法 scope 优先；旧条目/非法值统一按 legacy_unclassified 处理。 */
export function scopeOf(entry) {
  const raw = entry?.scope ?? entry?.metadata?.scope ?? null;
  return isScope(raw) ? String(raw).trim() : 'legacy_unclassified';
}

export function ownerAgentOf(entry) {
  const raw = entry?.ownerAgentId ?? entry?.metadata?.ownerAgentId ?? null;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

export function projectOf(entry) {
  const raw = entry?.projectId ?? entry?.metadata?.projectId ?? null;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

export function createdByOf(entry) {
  const raw = entry?.createdBy ?? entry?.metadata?.createdBy ?? null;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}

export function entrySchemaVersion(entry) {
  const raw = entry?.schemaVersion ?? entry?.metadata?.schemaVersion ?? null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

/** 供写入器生成可选元数据头（只写有值的字段，保持五字段与旧解析兼容）。 */
export function metadataLines({ scope, ownerAgentId, projectId, createdBy, sourceAdapter, sourceSessionId, confidence, lastVerifiedAt, supersededBy, schemaVersion = ENTRY_SCHEMA_VERSION } = {}) {
  const lines = [`schemaVersion: ${Math.max(2, Number(schemaVersion) || ENTRY_SCHEMA_VERSION)}`];
  const add = (key, value) => {
    if (value === undefined || value === null || String(value).trim() === '') return;
    lines.push(`${key}: ${String(value).trim()}`);
  };
  add('scope', scope);
  add('ownerAgentId', ownerAgentId);
  add('projectId', projectId);
  add('createdBy', createdBy);
  add('sourceAdapter', sourceAdapter);
  add('sourceSessionId', sourceSessionId);
  if (confidence !== undefined && confidence !== null && Number.isFinite(Number(confidence))) lines.push(`confidence: ${Number(confidence)}`);
  add('lastVerifiedAt', lastVerifiedAt);
  add('supersededBy', supersededBy);
  return lines;
}
