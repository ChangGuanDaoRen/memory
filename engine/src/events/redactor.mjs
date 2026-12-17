// redactor.mjs — 事件采集的敏感信息脱敏与工具策略（独立 Filter 层，零依赖）
// 原则：写入事件库之前脱敏；保留来源与原始行哈希，脱敏改写在元数据标注，不伪装成原始内容。

export const REDACTED = '[REDACTED]';

// 明显的认证凭据形态（字符串替换，覆盖 URL/header/日志里出现的形式）
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk|sess)-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|password|passwd|secret|cookie|authorization|recovery[_-]?code)["']?\s*[=:]\s*)["']?[^\s"'&,;}\]]+/gi,
  /([?&](?:token|access_token|refresh_token|api_key|key|password|passwd|secret|code|signature)=)[^&\s]+/gi,
  /((?:密码|口令|令牌|密钥|凭证|授权码)\s*[：:=]?\s*)[^\s，。；,;]+/g,
];

export function redactText(value, extraSecrets = []) {
  let out = String(value ?? '');
  let changed = false;
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6 && out.includes(secret)) {
      out = out.split(secret).join(REDACTED);
      changed = true;
    }
  }
  for (const re of PATTERNS) {
    const next = out.replace(re, (match, prefix) => {
      changed = true;
      if (typeof prefix === 'string' && match.startsWith(prefix)) return `${prefix}${REDACTED}`;
      return REDACTED;
    });
    out = next;
  }
  return { value: out, changed };
}

const SECRET_KEY_RE = /(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|secret|cookie|authorization|credential|private[_-]?key|recovery[_-]?code|vault|session[_-]?key|client[_-]?secret)/i;

/** 递归脱敏结构化参数/结果：秘密字段整值替换；字符串值走 redactText。 */
export function redactStructured(value, extraSecrets = [], trail = '') {
  const changedFields = [];
  const walk = (v, path) => {
    if (v === null || v === undefined) return v;
    if (typeof v === 'string') {
      const r = redactText(v, extraSecrets);
      if (r.changed) changedFields.push(path || '(value)');
      return r.value;
    }
    if (typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((item, i) => walk(item, `${path}[${i}]`));
    const out = {};
    for (const [key, child] of Object.entries(v)) {
      const nextPath = path ? `${path}.${key}` : key;
      if (SECRET_KEY_RE.test(key) && typeof child !== 'object' && child !== null) {
        out[key] = REDACTED;
        changedFields.push(nextPath);
        continue;
      }
      if (SECRET_KEY_RE.test(key) && child && typeof child === 'object') {
        // 整个对象是凭据容器（vault/cookie jar 等）：不落任何值
        out[key] = REDACTED;
        changedFields.push(nextPath);
        continue;
      }
      out[key] = walk(child, nextPath);
    }
    return out;
  };
  return { value: walk(value, trail), changedFields };
}

/** 默认排除的凭据管理/不适合持久化工具（按工具名正则匹配） */
export const DEFAULT_EXCLUDE_TOOLS = [
  /vault/i,
  /credential/i,
  /keychain/i,
  /1password|bitwarden|lastpass|keepass/i,
  /secret/i,
  /password/i,
  /cookie/i,
  /token/i,
  /^memory_add$/i,
  /^memory_supersede$/i,
];

// 默认最小化：没有任何内容类型默认开启；必须由 Access Profile（collectEvents）与逐类开关显式启用。
export const DEFAULT_POLICY = {
  captureSessionMeta: false,
  captureUserMessages: false,
  captureAssistantFinal: false,
  captureToolCalls: false,
  includeToolArgs: false,
  includeToolResults: false,
  excludeTools: DEFAULT_EXCLUDE_TOOLS,
  extraSecrets: [],
  retentionDays: null,
};

function envFlag(env, name) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return false;
  const value = String(raw).trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(value)) return false;
  return ['1', 'true', 'on', 'yes'].includes(value);
}

export const LEGACY_EXTRACT_POLICY = {
  ...DEFAULT_POLICY,
  captureSessionMeta: true,
  captureUserMessages: true,
  captureAssistantFinal: true,
  captureToolCalls: true,
  includeToolArgs: true,
  includeToolResults: true,
};

export function normalizePolicy(policy = {}) {
  const merged = { ...DEFAULT_POLICY, ...(policy && typeof policy === 'object' ? policy : {}) };
  const excludes = Array.isArray(merged.excludeTools) ? merged.excludeTools : DEFAULT_EXCLUDE_TOOLS;
  merged.excludeTools = excludes.map((item) => (item instanceof RegExp ? item : new RegExp(String(item), 'i')));
  merged.extraSecrets = Array.isArray(merged.extraSecrets) ? merged.extraSecrets.filter((x) => typeof x === 'string') : [];
  return merged;
}

export function toolExcluded(toolName, policy = DEFAULT_POLICY) {
  const name = String(toolName ?? '');
  if (!name) return false;
  return (policy.excludeTools ?? DEFAULT_EXCLUDE_TOOLS).some((re) => (re instanceof RegExp ? re : new RegExp(String(re), 'i')).test(name));
}

export function envPolicyFromEnv(env = process.env) {
  const raw = env.MEMORY_EVENT_EXCLUDE_TOOLS;
  const excludeTools = raw && raw.trim() !== ''
    ? raw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => new RegExp(s, 'i'))
    : DEFAULT_EXCLUDE_TOOLS;
  const retentionRaw = String(env.MEMORY_EVENT_RETENTION_DAYS ?? '').trim();
  const retentionDays = retentionRaw === '' ? null : (Number.isFinite(Number(retentionRaw)) && Number(retentionRaw) > 0 ? Math.floor(Number(retentionRaw)) : null);
  return normalizePolicy({
    excludeTools,
    captureSessionMeta: envFlag(env, 'MEMORY_EVENT_CAPTURE_SESSION_META'),
    captureUserMessages: envFlag(env, 'MEMORY_EVENT_CAPTURE_USER'),
    captureAssistantFinal: envFlag(env, 'MEMORY_EVENT_CAPTURE_ASSISTANT'),
    captureToolCalls: envFlag(env, 'MEMORY_EVENT_CAPTURE_TOOLS'),
    includeToolArgs: envFlag(env, 'MEMORY_EVENT_TOOL_ARGS'),
    includeToolResults: envFlag(env, 'MEMORY_EVENT_TOOL_RESULTS'),
    retentionDays,
  });
}
