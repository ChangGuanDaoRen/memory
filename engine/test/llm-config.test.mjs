// llm-config.test.mjs — 模型配置解析：config.json / 环境变量 / 内置默认 的优先级与容错
// node --test test/llm-config.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveModelConfig, BUILTIN_MODEL_CONFIG, ModelError, CONFIG_PATH } from '../src/llm.mjs';

const tmp = (body) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-llmcfg-'));
  const file = path.join(dir, 'config.json');
  if (body !== null) fs.writeFileSync(file, body);
  return file;
};

test('config.json 存在时按它读（consolidate 区优先，根部字段兜底）', () => {
  const file = tmp(JSON.stringify({
    provider: 'root-provider', model: 'root-model',
    consolidate: { provider: 'cfg-provider', model: 'cfg-model', temperature: 0.7, timeoutMs: 5000 },
  }));
  const cfg = resolveModelConfig({ configFile: file, env: {} });
  assert.equal(cfg.provider, 'cfg-provider');
  assert.equal(cfg.model, 'cfg-model');
  assert.equal(cfg.temperature, 0.7);
  assert.equal(cfg.timeoutMs, 5000);
  assert.equal(cfg.source, 'config');
  assert.deepEqual(cfg.warnings, []);
});

test('只给根部字段也认（没有 consolidate 区）', () => {
  const file = tmp(JSON.stringify({ provider: 'root-provider', model: 'root-model' }));
  const cfg = resolveModelConfig({ configFile: file, env: {} });
  assert.equal(cfg.provider, 'root-provider');
  assert.equal(cfg.model, 'root-model');
});

test('config.json 不存在时用内置默认，不报错、不记警告', () => {
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mem-llmcfg-')), 'nope.json');
  const cfg = resolveModelConfig({ configFile: missing, env: {} });
  assert.equal(cfg.provider, BUILTIN_MODEL_CONFIG.provider);
  assert.equal(cfg.model, BUILTIN_MODEL_CONFIG.model);
  assert.equal(cfg.temperature, BUILTIN_MODEL_CONFIG.temperature);
  assert.equal(cfg.timeoutMs, BUILTIN_MODEL_CONFIG.timeoutMs);
  assert.equal(cfg.source, 'builtin');
  assert.deepEqual(cfg.warnings, []);
});

test('环境变量能覆盖 config.json', () => {
  const file = tmp(JSON.stringify({ consolidate: { provider: 'cfg-provider', model: 'cfg-model' } }));
  const cfg = resolveModelConfig({
    configFile: file,
    env: { MEMORY_MODEL_PROVIDER: 'env-provider', MEMORY_MODEL: 'env-model' },
  });
  assert.equal(cfg.provider, 'env-provider');
  assert.equal(cfg.model, 'env-model');
  assert.equal(cfg.source, 'env');
});

test('环境变量为空串时不算覆盖，仍用配置文件', () => {
  const file = tmp(JSON.stringify({ consolidate: { provider: 'cfg-provider', model: 'cfg-model' } }));
  const cfg = resolveModelConfig({ configFile: file, env: { MEMORY_MODEL_PROVIDER: '  ', MEMORY_MODEL: '' } });
  assert.equal(cfg.provider, 'cfg-provider');
  assert.equal(cfg.model, 'cfg-model');
});

test('config.json 是坏 JSON 时用默认值并记警告，不崩', () => {
  const file = tmp('{ "consolidate": { provider: "x", } ');
  const cfg = resolveModelConfig({ configFile: file, env: {} });
  assert.equal(cfg.provider, BUILTIN_MODEL_CONFIG.provider);
  assert.equal(cfg.model, BUILTIN_MODEL_CONFIG.model);
  assert.equal(cfg.source, 'builtin');
  assert.equal(cfg.warnings.length, 1);
  assert.match(cfg.warnings[0], /不是合法 JSON/);
});

test('坏 JSON 里也只丢坏字段：环境变量仍能救回来', () => {
  const file = tmp('not json at all');
  const cfg = resolveModelConfig({ configFile: file, env: { MEMORY_MODEL_PROVIDER: 'env-p', MEMORY_MODEL: 'env-m' } });
  assert.equal(cfg.provider, 'env-p');
  assert.equal(cfg.model, 'env-m');
  assert.equal(cfg.warnings.length, 1);
});

test('顶层不是对象时记警告并退回默认', () => {
  const file = tmp('[1,2,3]');
  const cfg = resolveModelConfig({ configFile: file, env: {} });
  assert.equal(cfg.source, 'builtin');
  assert.equal(cfg.warnings.length, 1);
  assert.match(cfg.warnings[0], /顶层不是对象/);
});

test('配置里 provider 空串时退回默认（空串等于没填）', () => {
  const file = tmp(JSON.stringify({ consolidate: { provider: '', model: 'm' } }));
  const cfg = resolveModelConfig({ configFile: file, env: {} });
  assert.equal(cfg.provider, BUILTIN_MODEL_CONFIG.provider);
  assert.equal(cfg.model, 'm');
});

test('provider / model 都拿不到时报 MODEL_CONFIG_MISSING，并提示检查 config.json', () => {
  const file = tmp(JSON.stringify({ consolidate: { provider: null, model: null } }));
  assert.throws(() => resolveModelConfig({
    configFile: file, env: {}, builtin: { provider: null, model: null },
  }), (err) => {
    assert.ok(err instanceof ModelError);
    assert.equal(err.code, 'MODEL_CONFIG_MISSING');
    assert.match(err.message, /检查 .*config\.json/);
    return true;
  });
});

test('默认配置文件路径是 engine/config.json', () => {
  assert.match(CONFIG_PATH, /engine[\\/]config\.json$/);
});
