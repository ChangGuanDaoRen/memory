#!/usr/bin/env node
// mcp-server.mjs — 零依赖 stdio MCP 服务（读为主，写入口 memory_add / memory_supersede）
//
// 协议要点（MCP 2026-07-28 / JSON-RPC 2.0 over stdio）：
//   · stdin 一行一个 JSON-RPC 消息，stdout 一行一个 JSON 响应，绝无其他输出；
//   · 所有调试信息一律走 stderr（客户端会忽略）；
//   · 带 id 的请求必须回一条；通知（无 id）绝不回；
//   · 坏 JSON → -32700（id 为 null）；未知方法 → -32601；参数不合法 → -32602；
//   · 任何内部异常都必须被捕获：进程可以返回错误，但不允许崩。
//   · 生命周期：客户端关掉 stdin 即优雅退出（本进程不注册 SIGINT 处理，靠事件循环自然结束）。
//
// 读：memory_context / memory_search / memory_get，不写任何文件。
// 写：memory_add 新增一条；memory_supersede 把旧条目标记作废并归档。
//     两者都走引擎的写事务（writer.lock + 成对写 + 自动提交），不手改文件。
// MEMORY_ROOT 环境变量可改库根目录，默认 ~/memory-data。

import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { getContext } from './context.mjs';
import { buildIndex, search } from './retrieve.mjs';
import { loadAll, DEFAULT_ROOT } from './parse.mjs';
import { writeMemoryEntry } from './write-entry.mjs';
import { withWriterLock } from './writer.mjs';
import { commitIfRepo } from './vcs.mjs';

const SERVER_NAME = 'memory-engine';
const SERVER_VERSION = '0.1.0';
// 协议版本协商：客户端请求的版本在支持列表里就照它回，否则回自己最新的，由客户端决定要不要继续
const LATEST_PROTOCOL_VERSION = '2025-11-25';
const SUPPORTED_PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];
const ROOT = process.env.MEMORY_ROOT && process.env.MEMORY_ROOT.trim() !== ''
  ? process.env.MEMORY_ROOT.trim()
  : DEFAULT_ROOT;

/** stderr 日志：绝不污染 stdout */
function log(...args) {
  try {
    process.stderr.write(`[mcp-server] ${args.map(String).join(' ')}\n`);
  } catch {
    /* 日志写不出去也不影响协议 */
  }
}

/** warnings 码 → 一句人话；顺序与 getContext 产出一致 */
const WARNING_TEXT = {
  no_match: '库里没有匹配到这个任务的内容',
  topic_absent: '库里没有这个话题',
  low_confidence: '命中分数偏低，仅供参考',
  weak_coverage: '查询词覆盖率低，可能不贴题',
  topic_miss: '命中的结果没覆盖问题的主题词，可能不贴题',
  budget_too_small: '预算太小，只给了标题没有正文',
  unconsolidated: '今天的对话还没提炼进记忆库',
};

/** 非空字符串 → 原值，否则 null */
function nz(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s === '' ? null : s;
}

/** 浮点收尾，避免 0.5398000000001 这种尾巴 */
function r4(x) {
  return Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : 0;
}

const TOOLS = [
  {
    name: 'memory_context',
    description:
      '开始一个任务前调用：一次拿到与任务相关的全部背景（摘要 + 条目正文 + 可信度信号）。'
      + '优先用这个，不要自己反复调 memory_search。'
      + '返回 JSON 文本；开头若有 ⚠ 行，说明库里这个话题缺失或命中不可靠，必须据此降低对结果的信任。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '当前任务/问题的一句话描述（用任务里的实词，别写"帮我看看"这类空话）' },
        budget: { type: 'integer', description: '返回内容的近似 token 上限，默认 3000', minimum: 1 },
      },
      required: ['task'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'memory_search',
    description:
      '只想看看有没有相关记录、不需要完整上下文时用：返回最相关的若干条 id / 标题 / 分数 / 摘要片段。'
      + '要真正读背景请改用 memory_context；要读全文请用 memory_get。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词，可以是一个话题或几个关键词' },
        topK: { type: 'integer', description: '返回条数上限，默认 10', minimum: 1, maximum: 100 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'memory_get',
    description:
      '已经知道条目 id、要读全文时用：按 id 批量取回标题、正文、类型、来源、为什么记。'
      + 'id 从 memory_context / memory_search 的结果里拿。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: '条目 id 数组，例如 ["20260101-001"]',
          minItems: 1,
        },
      },
      required: ['ids'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'memory_add',
    description:
      '把一条值得跨会话保留的事实/偏好/决策/禁止写进用户的长期记忆库（只新增，不改旧条目）。'
      + '五件套必填；写入会拿锁、成对更新条目与索引，并在库里自动提交。'
      + '只在「确定以后还会用到」时写：读数、临时状态、一次性的中间产物不要写。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '一句话摘要（≤80 字），用于索引' },
        body: { type: 'string', description: '正文，一句一义' },
        type: { type: 'string', enum: ['事实', '偏好', '决策', '禁止'], description: '这条属于哪一类' },
        source: { type: 'string', description: '来源：用户原话（带日期）或 文件:行号 或 哪次实测' },
        why: { type: 'string', description: '将来什么场合会用到这条' },
      },
      required: ['title', 'body', 'type', 'source', 'why'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'memory_supersede',
    description:
      '把一条旧记忆标记为被新条目取代：原文移入 archive/<年>/<id>-superseded-by-<by>.md，索引行追加 superseded 标记，不物理删除。'
      + '只在「旧结论被实测推翻 / 旧口径作废」时用，并且先写成新条目（memory_add）再取代。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '被取代的条目 id，如 20261209-031' },
        by: { type: 'string', description: '取代它的新条目 id' },
        reason: { type: 'string', description: '一句话原因' },
      },
      required: ['id', 'by'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
];

/** 参数校验失败（→ -32602） */
class ParamError extends Error {}

function requireString(args, key) {
  const v = args[key];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new ParamError(`参数 ${key} 必填，且必须是非空字符串`);
  }
  return v;
}

/** 可选正整数：缺省用默认值，给了就必须是正数 */
function optionalInt(args, key, dflt) {
  const v = args[key];
  if (v === undefined || v === null) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || Math.floor(n) !== n || n < 1) {
    throw new ParamError(`参数 ${key} 必须是正整数`);
  }
  return n;
}

/** index.md 的 id → 一句话，标题退化成 id 时兜底 */
function oneLineMap(lib) {
  const m = new Map();
  for (const it of lib?.index?.items ?? []) {
    if (it?.id && it?.oneLine && !m.has(it.id)) m.set(it.id, it.oneLine);
  }
  return m;
}

/** 标题回退：正文标题 → index.md 一句话（仅当标题等于 id 或为空） */
function titleOf(entry, oneLine) {
  const t = nz(entry?.title);
  if (t && t !== entry?.id) return t;
  return nz(oneLine) ?? t;
}

/** memory_context：getContext + 开头一行警告 */
function callContext(args) {
  const task = requireString(args, 'task');
  const budget = optionalInt(args, 'budget', undefined);
  const ctx = budget === undefined
    ? getContext({ rootDir: ROOT, task })
    : getContext({ rootDir: ROOT, task, budget });

  const warnings = Array.isArray(ctx.warnings) ? ctx.warnings : [];
  let text = JSON.stringify(ctx, null, 2);
  if (warnings.length > 0) {
    // 模型只看得到文本开头；warnings 字段埋在 JSON 里容易被忽略，必须提到第一行
    const head = warnings.map((w) => WARNING_TEXT[w] ?? String(w)).join('；');
    text = `⚠ ${head}\n\n${text}`;
  }
  return { warnings, count: Array.isArray(ctx.memories) ? ctx.memories.length : 0, text };
}

/** memory_search：BM25 检索，只给定位信息 */
function callSearch(args) {
  const query = requireString(args, 'query');
  const topK = optionalInt(args, 'topK', 10);
  const index = buildIndex({ rootDir: ROOT });
  const hits = search({ index, query, topK });
  const results = hits.map((h) => ({
    id: h.id,
    title: h.title ?? '',
    score: r4(h.score),
    freshness: r4(h.freshness),
    idf_coverage: r4(h.idfCoverage),
    snippet: h.snippet ?? '',
  }));
  return {
    count: results.length,
    text: results.length === 0
      ? '没有命中任何条目。'
      : JSON.stringify(results, null, 2),
  };
}

/** memory_get：按 id 取全文 */
function callGet(args) {
  const ids = args.ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ParamError('参数 ids 必填，且必须是非空字符串数组');
  }
  for (const id of ids) {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new ParamError('参数 ids 里的每一项都必须是非空字符串');
    }
  }
  const lib = loadAll(ROOT);
  const oneLine = oneLineMap(lib);
  const items = ids.map((rawId) => {
    const id = rawId.trim();
    const list = lib.byId.get(id) ?? [];
    const entry = list[0] ?? null;
    if (!entry) {
      return { id, found: false, title: null, body: null, type: null, source: null, why_remember: null };
    }
    return {
      id,
      found: true,
      title: titleOf(entry, oneLine.get(id)),
      body: entry.body ?? null,
      type: entry.type ?? null,
      source: entry.source ?? null,
      why_remember: entry.why ?? null,
    };
  });
  return {
    count: items.filter((x) => x.found).length,
    text: JSON.stringify(items, null, 2),
  };
}

const TYPE_SET = new Set(['事实', '偏好', '决策', '禁止']);
const ID_RE = /^\d{8}-\d{3}$/;

/** 当天日期 + 当天最大序号 + 1（本地时区） */
function nextEntryId(rootDir) {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const prefix = date.replace(/-/g, '');
  const dir = path.join(rootDir, 'entries');
  let max = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = /^(\d{8})-(\d{3})\.md$/.exec(name);
      if (m && m[1] === prefix) max = Math.max(max, Number(m[2]));
    }
  } catch {
    /* entries 目录还不存在：从 001 开始 */
  }
  return { date, id: `${prefix}-${String(max + 1).padStart(3, '0')}` };
}

/** memory_add：五件套 → 一条新条目（只新增） */
function callAdd(args) {
  const title = nz(args.title);
  const body = nz(args.body);
  const type = nz(args.type);
  const source = nz(args.source);
  const why = nz(args.why);
  if (!title || !body || !type || !source || !why) {
    throw new ParamError('五件套都必填：title / body / type / source / why');
  }
  if (!TYPE_SET.has(type)) throw new ParamError('type 只能是 事实 / 偏好 / 决策 / 禁止');
  if (title.length > 80) throw new ParamError(`title 太长（${title.length} 字，上限 80）`);
  if (body.length > 4000) throw new ParamError(`body 太长（${body.length} 字，上限 4000）`);
  if (why.length < 8) throw new ParamError('why 太短：写清将来哪个场景会用到（至少 8 字）');

  const indexFile = path.join(ROOT, 'index.md');
  const indexText = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : '';
  if (indexText.includes(`| ${title} |`)) {
    throw new ParamError(`已有同标题条目：${title}（改旧条目要 supersede，不在这个工具里）`);
  }

  const { id, date } = nextEntryId(ROOT);
  const content = [
    `# ${id}`,
    '',
    `日期：${date}`,
    `来源：${source}`,
    `标签：${type}`,
    `为什么记：${why}`,
    '',
    body,
    '',
  ].join('\n');

  const result = writeMemoryEntry({
    rootDir: ROOT,
    entry: { id, content, target: `entries/${id}.md`, oneLine: title, type, why },
    reason: 'mcp:memory_add',
  });

  return {
    text: JSON.stringify({
      ok: result.ok,
      id: result.entryId,
      path: result.entryPath,
      indexStatus: result.indexStatus,
      committed: result.vcs?.committed === true,
      warnings: result.warnings ?? [],
    }, null, 2),
  };
}

/** memory_supersede：归档旧条目 + 索引打标记（全程在引擎写锁内） */
function callSupersede(args) {
  const id = nz(args.id);
  const by = nz(args.by);
  const reason = nz(args.reason);
  if (!id || !by) throw new ParamError('id 和 by 都必填（均为 YYYYMMDD-NNN）');
  if (!ID_RE.test(id) || !ID_RE.test(by)) throw new ParamError('id / by 格式应为 YYYYMMDD-NNN');
  if (id === by) throw new ParamError('id 与 by 不能相同');

  const indexPath = path.join(ROOT, 'index.md');
  if (!fs.existsSync(indexPath)) throw new ParamError(`索引文件缺失：${indexPath}，拒绝在无索引状态下取代`);
  const entryFile = path.join(ROOT, 'entries', `${id}.md`);
  if (!fs.existsSync(entryFile)) throw new ParamError(`找不到条目 ${id}（entries/${id}.md）`);

  const archiveDir = path.join(ROOT, 'archive', id.slice(0, 4));
  const archiveFile = path.join(archiveDir, `${id}-superseded-by-${by}.md`);
  const lineId = (line) => {
    const m = /^-\s+\d{4}-\d{2}-\d{2}\s+(\S+)/.exec(line);
    return m ? m[1] : null;
  };

  const out = withWriterLock({ rootDir: ROOT, reason: `mcp:memory_supersede:${id}->${by}` }, () => {
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.renameSync(entryFile, archiveFile);
    try {
      const lines = fs.readFileSync(indexPath, 'utf8').split(/\r?\n/).map((line) => {
        if (!line.startsWith('- ')) return line;
        return lineId(line) === id ? `${line}（superseded→${by}）` : line;
      });
      fs.writeFileSync(indexPath, lines.join('\n'), 'utf8');
    } catch (err) {
      fs.renameSync(archiveFile, entryFile);
      throw new Error(`索引更新失败，已回滚原文：${err.message}`);
    }
    return { archive: path.relative(ROOT, archiveFile).split(path.sep).join('/') };
  });

  const vcs = commitIfRepo({
    rootDir: ROOT,
    message: `chore: supersede ${id} → ${by}`,
    paths: [`entries/${id}.md`, out.archive, 'index.md'],
  });

  return {
    text: JSON.stringify({
      ok: true,
      id,
      by,
      archive: out.archive,
      reason: reason ?? null,
      committed: vcs?.committed === true,
    }, null, 2),
  };
}

const HANDLERS = {
  memory_context: callContext,
  memory_search: callSearch,
  memory_get: callGet,
  memory_add: callAdd,
  memory_supersede: callSupersede,
};

/** 出错时的响应体；notification（无 id）返回 null 表示不回 */
function errorResponse(id, code, message, data) {
  if (id === undefined) return null; // 通知不回
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

function okResponse(id, result) {
  if (id === undefined) return null; // 成功也需要 id，通知不回
  return { jsonrpc: '2.0', id, result };
}

/** 处理一条消息，返回要写出去的响应对象或 null */
function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return errorResponse(null, -32600, 'Invalid Request');
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (typeof method !== 'string' || method === '') {
    // 客户端发来的响应（有 result 或 error、没有 method）：本服务不发起请求，静默忽略
    if (msg.result !== undefined || msg.error !== undefined) return null;
    return errorResponse(isNotification ? undefined : id, -32600, 'Invalid Request');
  }

  switch (method) {
    case 'initialize': {
      const asked = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const agreed = SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      log(`initialize: 客户端要 ${asked || '(未提供)'} → 采用 ${agreed}`);
      return okResponse(id, {
        protocolVersion: agreed,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions:
          '只读记忆库。开始任何任务前先调 memory_context（一次拿全背景：摘要 + 条目正文 + 可信度信号）；'
          + '需要定位时用 memory_search，已知 id 时用 memory_get。'
          + '涉及用户本人的背景、偏好、历史决定，或用户问「还记得吗」时，必须先查再答；'
          + '没查到就说「这条我没记到」，不要拿常识顶替。',
      });
    }

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null; // 通知：不回

    case 'ping':
      return okResponse(id, {});

    case 'tools/list':
      return okResponse(id, { tools: TOOLS });

    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string' || name === '') {
        return errorResponse(isNotification ? undefined : id, -32602, 'tools/call 缺少 params.name');
      }
      const handler = HANDLERS[name];
      if (!handler) {
        return errorResponse(isNotification ? undefined : id, -32602, `未知工具: ${name}`);
      }
      const args = params?.arguments ?? {};
      if (typeof args !== 'object' || Array.isArray(args) || args === null) {
        return errorResponse(isNotification ? undefined : id, -32602, 'params.arguments 必须是对象');
      }
      try {
        const out = handler(args);
        return okResponse(id, { content: [{ type: 'text', text: out.text }] });
      } catch (e) {
        if (e instanceof ParamError) {
          return errorResponse(isNotification ? undefined : id, -32602, e.message);
        }
        // 内部错误（库读不了、解析失败等）：不当协议错误，交给模型看文字
        log(`tool ${name} 内部错误:`, e?.stack ?? e);
        return okResponse(id, {
          content: [{ type: 'text', text: `工具 ${name} 执行失败: ${e?.message ?? String(e)}` }],
          isError: true,
        });
      }
    }

    default:
      return errorResponse(isNotification ? undefined : id, -32601, `Method not found: ${method}`);
  }
}

/** 往 stdout 写一行协议 JSON；这是本进程唯一的 stdout 出口 */
function writeLine(obj) {
  if (!obj) return;
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  } catch (e) {
    log('写 stdout 失败:', e?.message ?? e);
  }
}

/** 处理一行原始输入 */
function handleLine(line) {
  const s = line.trim();
  if (s === '') return;
  let msg;
  try {
    msg = JSON.parse(s);
  } catch (e) {
    log('坏 JSON 行:', e?.message ?? e);
    writeLine(errorResponse(null, -32700, 'Parse error'));
    return;
  }
  try {
    writeLine(handleMessage(msg));
  } catch (e) {
    // 兜底：任何未预料的异常都变成错误响应，进程继续活着
    log('未捕获异常:', e?.stack ?? e);
    writeLine(errorResponse(msg && msg.id !== undefined ? msg.id : null, -32603, 'Internal error'));
  }
}

function main() {
  log(`启动 ${SERVER_NAME}@${SERVER_VERSION}, root=${ROOT}, node=${process.version}`);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    try {
      handleLine(line);
    } catch (e) {
      log('line handler 异常:', e?.stack ?? e);
    }
  });
  rl.on('close', () => {
    log('stdin 关闭，退出');
    process.exitCode = 0;
  });
  rl.on('error', (e) => log('stdin 错误:', e?.message ?? e));

  process.on('uncaughtException', (e) => log('uncaughtException:', e?.stack ?? e));
  process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.stack ?? e));
}

main();
