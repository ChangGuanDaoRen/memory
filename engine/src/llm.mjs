// llm.mjs — 最小模型调用层（零 npm 依赖，只用 fetch）
//
// 配置来源（都可被环境变量覆盖）：
//   key       vault.json 的 env 区（MEMORY_ENGINE_VAULT，默认 ~/.agent/vault.json）
//   provider  models.json（MEMORY_ENGINE_MODELS，默认 ~/.agent/models.json）
//   用哪个模型 engine/config.json（MEMORY_ENGINE_CONFIG）
// 只支持 OpenAI 兼容的 /chat/completions。
//
// 选模型的优先级：MEMORY_MODEL_PROVIDER / MEMORY_MODEL 环境变量 > engine/config.json > 内置默认。
// config.json 缺字段、坏 JSON、整个不存在，都退回内置默认（只在坏 JSON / 读错误时记警告），不中断。
//
// 纪律：
//   · key 只进 Authorization 头，绝不进日志 / 错误信息 / 返回值。
//   · 拿不到 key 直接抛 MISSING_API_KEY，不静默降级。
//   · 单次超时 120 秒；可重试错误（网络 / 超时 / 429 / 5xx）自动重试 1 次。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VAULT_PATH = process.env.MEMORY_ENGINE_VAULT ?? path.join(os.homedir(), '.agent', 'vault.json');
export const MODELS_PATH = process.env.MEMORY_ENGINE_MODELS
  ?? path.join(os.homedir(), '.agent', 'models.json');
export const CONFIG_PATH = process.env.MEMORY_ENGINE_CONFIG
  ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.json');
export const TIMEOUT_MS = 120_000;
export const MAX_ATTEMPTS = 2; // 首次 + 重试 1 次

/** 内置兜底：配置文件缺字段 / 坏掉 / 不存在时用它，保证永远有模型可调 */
export const BUILTIN_MODEL_CONFIG = Object.freeze({
  provider: 'default-provider',
  model: 'default-model', // 请在 engine/config.json 或环境变量中配置实际模型
  temperature: 0.2,
  timeoutMs: TIMEOUT_MS,
});

export const CONFIG_HINT = `检查 ${CONFIG_PATH}`;

export class ModelError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ModelError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------- 配置

function readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new ModelError('CONFIG_UNREADABLE', `读不了${label}：${file}（${err.code ?? err.name}）`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new ModelError('CONFIG_INVALID', `${label}不是合法 JSON：${file}（${err.message}）`);
  }
}

/** 读 vault.json 的 env 区（不存在就返回空对象，不回显内容） */
export function loadVaultEnv(file = VAULT_PATH) {
  const vault = readJson(file, '密钥库');
  const env = vault?.env;
  if (env === undefined) return {};
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new ModelError('CONFIG_INVALID', `密钥库的 env 区必须是对象：${file}`);
  }
  return env;
}

// ---------------------------------------------------------------- 选哪个模型

const pickStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const pickNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * 解析这次该用哪个模型。纯读配置，不碰网络，不校验 provider 是否存在。
 * 优先级：环境变量 > config.json（consolidate 区 > 根部字段）> 内置默认。
 * @param {object} [o]
 * @param {string} [o.configFile] 测试用
 * @param {object} [o.env] 测试用（默认 process.env）
 * @param {object} [o.builtin] 兜底值（默认 BUILTIN_MODEL_CONFIG，测试用）
 * @returns {{provider, model, temperature, timeoutMs, source, warnings: string[]}}
 */
export function resolveModelConfig({ configFile = CONFIG_PATH, env = process.env, builtin = BUILTIN_MODEL_CONFIG } = {}) {
  const warnings = [];
  let fromFile = null;

  let text = null;
  try {
    text = fs.readFileSync(configFile, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      warnings.push(`读不了配置文件 ${configFile}（${err.code ?? err.name}），用内置默认`);
    }
  }
  if (text !== null) {
    try {
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const scoped = parsed.consolidate;
        fromFile = (scoped && typeof scoped === 'object' && !Array.isArray(scoped)) ? scoped : parsed;
      } else {
        warnings.push(`配置文件 ${configFile} 顶层不是对象，用内置默认`);
      }
    } catch (err) {
      warnings.push(`配置文件 ${configFile} 不是合法 JSON（${err.message}），用内置默认`);
    }
  }

  const take = (envNames, fileKey, builtin, cast) => {
    for (const name of envNames) {
      const v = cast(env?.[name]);
      if (v !== null) return { value: v, source: 'env' };
    }
    if (fromFile) {
      const v = cast(fromFile[fileKey]);
      if (v !== null) return { value: v, source: 'config' };
    }
    return { value: builtin, source: 'builtin' };
  };

  const provider = take(['MEMORY_MODEL_PROVIDER'], 'provider', builtin.provider, pickStr);
  const model = take(['MEMORY_MODEL'], 'model', builtin.model, pickStr);
  const temperature = take(['MEMORY_MODEL_TEMPERATURE'], 'temperature', builtin.temperature, pickNum);
  const timeoutMs = take(['MEMORY_MODEL_TIMEOUT_MS'], 'timeoutMs', builtin.timeoutMs, pickNum);

  const bad = [];
  if (!provider.value) bad.push('provider');
  if (!model.value) bad.push('model');
  if (bad.length) {
    throw new ModelError('MODEL_CONFIG_MISSING',
      `没有可用的模型配置：缺 ${bad.join(' / ')}（环境变量 MEMORY_MODEL_PROVIDER / MEMORY_MODEL 与配置文件都没给）。${CONFIG_HINT}，填上 "provider" 和 "model"`,
      { configFile });
  }

  const source = [provider.source, model.source].includes('env') ? 'env'
    : [provider.source, model.source].includes('config') ? 'config' : 'builtin';
  return { provider: provider.value, model: model.value, temperature: temperature.value, timeoutMs: timeoutMs.value, source, warnings };
}

/** 读 models.json，返回 providers 表 */
export function loadProviders(file = MODELS_PATH) {
  const cfg = readJson(file, '模型配置');
  const providers = cfg?.providers;
  if (!providers || typeof providers !== 'object') {
    throw new ModelError('CONFIG_INVALID', `模型配置缺少 providers：${file}`);
  }
  return providers;
}

/** provider 名 → 候选环境变量名（my-provider → MY_PROVIDER_API_KEY / MY_PROVIDER） */
export function envKeyCandidates(provider) {
  const norm = String(provider ?? '').toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  const out = [];
  const push = (s) => { if (s && !out.includes(s)) out.push(s); };
  push(`${norm}_API_KEY`);
  push(norm);
  push(`${norm.replace(/_/g, '')}_API_KEY`);
  return out;
}

/**
 * 解析 provider 配置。不打印、不返回 key。
 * @returns {{name, baseUrl, model, modelList, key, keyFrom}}
 */
export function resolveProvider(provider, { model = null, vaultFile = VAULT_PATH, modelsFile = MODELS_PATH } = {}) {
  if (!provider || typeof provider !== 'string') {
    throw new ModelError('BAD_ARGS', '缺少 provider 名称');
  }
  const providers = loadProviders(modelsFile);
  const cfg = providers[provider];
  if (!cfg) {
    const known = Object.keys(providers).join(' / ');
    throw new ModelError('UNKNOWN_PROVIDER',
      `未知 provider：${provider}（models.json 里有：${known}）。${CONFIG_HINT} 里的 provider 拼错了，或改用上面列出的名字`);
  }
  const api = cfg.api ?? 'openai-completions';
  if (!['openai-completions', 'openai-responses'].includes(api)) {
    throw new ModelError('UNSUPPORTED_API', `provider ${provider} 的 api 是 ${api}，本模块只支持 openai-completions`);
  }
  const baseUrl = String(cfg.baseUrl ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(baseUrl)) {
    throw new ModelError('BAD_BASE_URL', `provider ${provider} 的 baseUrl 不是 http(s) 地址：${baseUrl || '（空）'}`);
  }

  const modelList = (Array.isArray(cfg.models) ? cfg.models : []).map((m) => m?.id).filter(Boolean);
  const chosen = model ?? modelList[0] ?? null;
  if (!chosen) throw new ModelError('NO_MODEL', `provider ${provider} 没有可用模型，请显式传 model`);
  if (modelList.length && !modelList.includes(chosen)) {
    throw new ModelError('UNKNOWN_MODEL',
      `provider ${provider} 下没有模型 ${chosen}（可选：${modelList.join(' / ')}）。${CONFIG_HINT} 里的 model 拼错了`);
  }

  // key：vault.env 优先，其次进程环境变量
  const env = loadVaultEnv(vaultFile);
  let key = null;
  let keyFrom = null;
  for (const k of envKeyCandidates(provider)) {
    const v = env[k] ?? process.env[k];
    if (typeof v === 'string' && v.trim()) { key = v.trim(); keyFrom = env[k] ? 'vault.env' : 'process.env'; break; }
  }
  if (!key) {
    throw new ModelError('MISSING_API_KEY',
      `provider ${provider} 拿不到 API key：密钥库 ${vaultFile} 的 env 区里没有 ${envKeyCandidates(provider).join(' / ')}，进程环境变量里也没有`);
  }

  return { name: provider, baseUrl, model: chosen, modelList, key, keyFrom };
}

// ---------------------------------------------------------------- 脱敏

/** 把 key（及任何长 sk- 串）从文本里抹掉；错误信息一律过这一层 */
export function redact(text, key = null) {
  let s = String(text ?? '');
  if (key) s = s.split(key).join('[REDACTED]');
  return s
    .replace(/\bsk-[A-Za-z0-9._\-]{8,}/g, 'sk-[REDACTED]')
    .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer [REDACTED]');
}

function messageOf(err) {
  if (!err) return '未知错误';
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return '请求超时';
  return err.cause?.code ? `${err.message}（${err.cause.code}）` : String(err.message ?? err);
}

// ---------------------------------------------------------------- 调用

function contentOf(payload) {
  const msg = payload?.choices?.[0]?.message;
  if (!msg) return null;
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('');
  }
  return null;
}

/**
 * 调一次模型，只要正文。
 * @param {object} o
 * @param {string} o.provider provider 名（models.json 的 key）
 * @param {string} [o.model] 模型 id（默认该 provider 第一个）
 * @param {{role:string,content:string}[]} o.messages
 * @param {number} [o.temperature]
 * @param {string} [o.vaultFile] / [o.modelsFile] 测试用
 * @param {number} [o.timeoutMs] 测试用
 * @param {Function} [o.fetchImpl] 测试用
 * @returns {Promise<string>} 模型回复正文
 */
export async function callModel(opts = {}) {
  const r = await callModelDetailed(opts);
  return r.text;
}

/**
 * 同 callModel，但返回 {text, provider, model, usage, finish_reason}（元数据，不含 key）
 * provider / model / temperature / timeoutMs 不给就按 resolveModelConfig() 取（环境变量 > config.json > 内置默认）。
 */
export async function callModelDetailed({
  provider = null, model = null, messages, temperature = null,
  vaultFile = VAULT_PATH, modelsFile = MODELS_PATH,
  timeoutMs = null, fetchImpl = globalThis.fetch, configFile = CONFIG_PATH,
} = {}) {
  let cfg = null;
  if (provider === null || model === null || temperature === null || timeoutMs === null) {
    cfg = resolveModelConfig({ configFile });
    for (const w of cfg.warnings) console.warn(`[llm] ${w}`);
  }
  provider = provider ?? cfg.provider;
  model = model ?? cfg.model;
  temperature = temperature ?? cfg.temperature;
  timeoutMs = timeoutMs ?? cfg.timeoutMs;

  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ModelError('BAD_ARGS', 'messages 必须是非空数组');
  }
  for (const [i, m] of messages.entries()) {
    if (!m || typeof m.role !== 'string' || typeof m.content !== 'string') {
      throw new ModelError('BAD_ARGS', `messages[${i}] 必须是 {role, content} 且都是字符串`);
    }
  }
  const p = resolveProvider(provider, { model, vaultFile, modelsFile });
  const url = `${p.baseUrl}/chat/completions`;
  const body = JSON.stringify({ model: p.model, messages, temperature, stream: false });

  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let resp;
    try {
      resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${p.key}`,
        },
        body,
        signal: ctl.signal,
      });
    } catch (err) {
      lastErr = new ModelError('NETWORK_ERROR',
        `${p.name}/${p.model} 请求失败（第 ${attempt}/${MAX_ATTEMPTS} 次）：${redact(messageOf(err), p.key)}`,
        { provider: p.name, model: p.model, attempt });
      continue; // 网络/超时：可重试
    } finally {
      clearTimeout(timer);
    }

    if (!resp.ok) {
      let detail = '';
      try {
        const text = await resp.text();
        detail = redact(String(text ?? '').slice(0, 500), p.key);
      } catch { /* ignore */ }
      const retryable = resp.status === 429 || resp.status >= 500;
      lastErr = new ModelError('HTTP_ERROR',
        `${p.name}/${p.model} 返回 HTTP ${resp.status}（第 ${attempt}/${MAX_ATTEMPTS} 次）${detail ? `：${detail}` : ''}`,
        { provider: p.name, model: p.model, status: resp.status, attempt, retryable });
      if (retryable && attempt < MAX_ATTEMPTS) {
        await sleep(500 * attempt);
        continue;
      }
      throw lastErr;
    }

    let payload;
    try {
      payload = await resp.json();
    } catch (err) {
      throw new ModelError('BAD_RESPONSE', `${p.name}/${p.model} 返回的不是 JSON：${redact(messageOf(err), p.key)}`,
        { provider: p.name, model: p.model });
    }

    const content = contentOf(payload);
    if (typeof content !== 'string' || content.trim() === '') {
      const finish = payload?.choices?.[0]?.finish_reason ?? null;
      throw new ModelError('EMPTY_RESPONSE',
        `${p.name}/${p.model} 返回空正文（finish_reason=${finish ?? 'null'}）`,
        { provider: p.name, model: p.model, finish_reason: finish });
    }

    return {
      text: content,
      provider: p.name,
      model: p.model,
      usage: payload.usage ?? null,
      finish_reason: payload?.choices?.[0]?.finish_reason ?? null,
    };
  }

  throw lastErr ?? new ModelError('NETWORK_ERROR', `${p.name}/${p.model} 请求失败（重试已用完）`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export { callModel as default };

export { MAX_ATTEMPTS as RETRY_LIMIT };
