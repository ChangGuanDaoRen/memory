// normalizer.mjs — 把不同 Host Adapter 的原始事件统一成稳定结构，并在落盘前脱敏
import { sha256 } from '../writer.mjs';
import { normalizePolicy, toolExcluded, redactText, redactStructured } from './redactor.mjs';

export function normalizeEvent(event, { adapter = '', agentId = null, policy = null, extraSecrets = [] } = {}) {
  const p = policy ? normalizePolicy(policy) : normalizePolicy();
  const secrets = [...p.extraSecrets, ...(Array.isArray(extraSecrets) ? extraSecrets : [])];
  const out = { ...event };
  if (adapter) out.source_adapter = adapter;
  if (agentId && !out.agent_id) out.agent_id = agentId;

  const redaction = { applied: false, fields: [], original_sha256: null, policy: 'events-redactor/1' };
  const mark = (fields, original) => {
    if (fields.length === 0) return;
    redaction.applied = true;
    redaction.fields.push(...fields);
    if (!redaction.original_sha256) redaction.original_sha256 = sha256(original ?? '');
  };

  if (typeof out.content === 'string') {
    const original = out.content;
    const r = redactText(original, secrets);
    if (r.changed) {
      out.content = r.value;
      mark(['content'], original);
    }
  }
  if (out.meta && typeof out.meta === 'object') {
    const nextMeta = { ...out.meta };
    if (typeof nextMeta.result_excerpt === 'string') {
      const original = nextMeta.result_excerpt;
      const r = redactText(original, secrets);
      nextMeta.result_excerpt = r.value;
      if (r.changed) mark(['meta.result_excerpt'], original);
    }
    for (const key of ['arguments', 'args', 'input', 'result', 'params']) {
      if (nextMeta[key] !== undefined) {
        const original = JSON.stringify(nextMeta[key]);
        const r = redactStructured(nextMeta[key], secrets, `meta.${key}`);
        nextMeta[key] = r.value;
        if (r.changedFields.length) mark(r.changedFields.map((f) => `meta.${key}.${f}`), original);
      }
    }
    // 模型内部 thinking 永远不采集
    delete nextMeta.thinking;
    delete nextMeta.thinking_blocks_content;
    out.meta = nextMeta;
  }
  if (out.redaction) {
    out.redaction = { ...out.redaction, ...redaction, fields: [...(out.redaction.fields ?? []), ...redaction.fields] };
  } else if (redaction.applied) {
    out.redaction = redaction;
  }
  // 保留原始来源行哈希（source.line_sha256 在 extract 阶段已按原始行计算）
  return out;
}

/** 工具事件策略：默认排除凭据管理工具；参数/结果按开关与脱敏规则处理。 */
export function filterEventByPolicy(event, policy = normalizePolicy()) {
  if (!event || typeof event !== 'object') return null;
  const p = policy.excludeTools ? policy : normalizePolicy(policy);
  if (event.kind === 'session_meta' && p.captureSessionMeta !== true) return null;
  if (event.kind === 'user_message' && p.captureUserMessages === false) return null;
  if (event.kind === 'assistant_final' && p.captureAssistantFinal === false) return null;
  if (String(event.kind ?? '').startsWith('tool_')) {
    if (p.captureToolCalls === false) return null;
    const tool = event.meta?.tool ?? '';
    if (toolExcluded(tool, p)) return null;
    const out = { ...event, meta: { ...(event.meta ?? {}) } };
    if (p.includeToolArgs === false) {
      out.content = `${tool || 'tool'}: [arguments omitted]`;
      out.meta.arguments_omitted = true;
    }
    if (p.includeToolResults === false) {
      delete out.meta.result_excerpt;
      out.meta.result_omitted = true;
    }
    return out;
  }
  return event;
}
