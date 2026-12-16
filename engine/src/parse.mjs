// parse.mjs — 记忆库解析器（零依赖，只读）
// 输入：记忆库根目录（默认 ~/memory-data，可用 MEMORY_ROOT 覆盖）
// 输出：index.md 的逐行条目 + entries/**/*.md 的五字段条目
// 缺字段一律 null，绝不补空串。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_ROOT = process.env.MEMORY_ROOT?.trim() || path.join(os.homedir(), 'memory-data');

// 条目头部认这些字段名（全角/半角冒号都认）
const META_KEYS = new Set([
  '日期', '来源', '标签', '类型', '为什么记', '标题', '正文',
  '层', '归属', '重要度', '状态', '替代', '备注',
  // 可选扩展元数据（schema v2）：旧条目没有这些字段时保持兼容
  'scope', 'ownerAgentId', 'projectId', 'createdBy', 'sourceAdapter', 'sourceSessionId',
  'confidence', 'lastVerifiedAt', 'supersededBy', 'schemaVersion', 'schema_version',
]);

const HEADER_RE = /^#\s+(.+?)\s*$/;
// 元数据键长度放宽到 32，容纳 ownerAgentId / sourceSessionId 这类可选英文键
const META_RE = /^([^\s：:]{1,32})[：:]\s*(.*)$/;
const ID_RE = /^\d{8}-\d{3}$/;
const INDEX_LINE_RE = /^-\s+(\d{4}-\d{2}-\d{2})\s+(\S+)\s*\|\s*(.*)$/;

/** 空串 / 纯空白 → null */
function nz(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** 拆一行 `键：值`；不是元数据行返回 null */
function splitMeta(line) {
  const m = META_RE.exec(line);
  if (!m || !META_KEYS.has(m[1])) return null;
  return { key: m[1], value: nz(m[2]) };
}

/**
 * 解析单条条目正文（entries/*.md 的文件内容）。
 * 五字段：标题 / 正文 / 类型 / 来源 / 为什么记；缺的为 null。
 * 另附：id、date、extras（层/归属/重要度等）、raw。
 */
export function parseEntry(text, opts = {}) {
  const src = typeof text === 'string' ? text : '';
  const lines = src.split(/\r?\n/);

  let headerId = null;
  let start = 0;
  const h = HEADER_RE.exec(lines[0] ?? '');
  if (h) {
    headerId = nz(h[1]);
    start = 1;
  }

  const fields = Object.create(null);
  const extras = Object.create(null);
  const preamble = [];
  let bodyStart = lines.length;

  // 头部区：允许空行与 > 引用块（有些条目的注解写在元数据之前）；
  // 遇到其它非元数据行即认为是正文起点
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j++;
      if (j < lines.length && (splitMeta(lines[j]) || lines[j].trimStart().startsWith('>'))) {
        i = j;
        continue;
      }
      bodyStart = i + 1;
      break;
    }
    if (line.trimStart().startsWith('>')) { preamble.push(line); i++; continue; }
    const meta = splitMeta(line);
    if (!meta) { bodyStart = i; break; }
    if (meta.key === '标题' || meta.key === '正文') {
      fields[meta.key] = meta.value;
    } else if (meta.key === '类型') {
      fields['类型'] = meta.value;
    } else if (META_KEYS.has(meta.key)) {
      extras[meta.key] = meta.value;
    }
    i++;
  }

  const bodyLines = lines.slice(bodyStart);
  const bodyText = [...preamble, ...bodyLines].join('\n').trim();
  const body = nz(bodyText);

  const title = fields['标题'] ?? headerId;
  const type = fields['类型'] ?? extras['标签'] ?? null;
  const date = extras['日期'] ?? null;
  const source = extras['来源'] ?? null;
  const why = extras['为什么记'] ?? null;

  const meta = {
    scope: nz(extras.scope),
    ownerAgentId: nz(extras.ownerAgentId),
    projectId: nz(extras.projectId),
    createdBy: nz(extras.createdBy),
    sourceAdapter: nz(extras.sourceAdapter),
    sourceSessionId: nz(extras.sourceSessionId),
    confidence: nz(extras.confidence) === null ? null : Number(extras.confidence),
    lastVerifiedAt: nz(extras.lastVerifiedAt),
    supersededBy: nz(extras.supersededBy),
    schemaVersion: (() => {
      const raw = nz(extras.schemaVersion ?? extras.schema_version);
      if (raw === null) return 1;
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 ? n : 1;
    })(),
  };

  const entry = {
    id: headerId,
    headerId,
    title,
    body,
    type,
    source,
    why,
    date,
    extras,
    metadata: meta,
    scope: meta.scope,
    ownerAgentId: meta.ownerAgentId,
    projectId: meta.projectId,
    createdBy: meta.createdBy,
    sourceAdapter: meta.sourceAdapter,
    sourceSessionId: meta.sourceSessionId,
    confidence: Number.isFinite(meta.confidence) ? meta.confidence : null,
    lastVerifiedAt: meta.lastVerifiedAt,
    supersededBy: meta.supersededBy,
    schemaVersion: meta.schemaVersion,
    file: opts.file ?? null,
    relPath: opts.relPath ?? null,
    raw: src,
  };

  // 文件名为兜底 id（正文没写 # 标题时）
  if (!entry.id && opts.file) entry.id = path.basename(opts.file, '.md');
  return entry;
}

/**
 * 解析 index.md 全文，返回逐行条目与原始行哈希素材。
 * 每行格式：- 日期 id | 一句话 | 标签 | 为什么记
 */
export function parseIndex(text, opts = {}) {
  const src = typeof text === 'string' ? text : '';
  const lines = src.split(/\r?\n/);
  const items = [];
  const malformed = [];

  lines.forEach((line, idx) => {
    if (!line.startsWith('- ')) return;
    const n = idx + 1;
    const m = INDEX_LINE_RE.exec(line);
    if (!m) { malformed.push({ lineNo: n, raw: line }); return; }
    const [, date, id, rest] = m;
    const parts = rest.split('|').map((s) => s.trim());
    items.push({
      id,
      date,
      oneLine: nz(parts[0]),
      type: nz(parts[1]),
      why: nz(parts[2]),
      extraSegments: parts.slice(3),
      lineNo: n,
      raw: line,
    });
  });

  return { items, malformed, lineCount: lines.length, raw: src };
}

/**
 * 递归列出 dir 下所有 .md，返回绝对路径（排序稳定）。
 * 以 . 开头的目录/文件一律跳过：那是引擎数据（.drafts / .engine），不是记忆条目。
 */
function walkMd(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkMd(p));
    else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) out.push(p);
  }
  return out.sort();
}

/**
 * 读取整个记忆库。
 * @param {string} rootDir 记忆库根目录，默认 ~/memory-data
 * @returns {{root, index, entries, byId, warnings}}
 */
export function loadAll(rootDir = DEFAULT_ROOT) {
  const root = path.resolve(rootDir);
  const warnings = [];
  if (!fs.existsSync(root)) throw new Error(`记忆库根目录不存在: ${root}`);

  const indexPath = path.join(root, 'index.md');
  let index = { items: [], malformed: [], lineCount: 0, raw: '' };
  if (fs.existsSync(indexPath)) {
    index = parseIndex(fs.readFileSync(indexPath, 'utf8'));
  } else {
    warnings.push(`缺少 index.md: ${indexPath}`);
  }

  const entriesDir = path.join(root, 'entries');
  const files = walkMd(entriesDir);
  const entries = files.map((f) => {
    const text = fs.readFileSync(f, 'utf8');
    const e = parseEntry(text, { file: f, relPath: path.relative(root, f) });
    return e;
  });

  const byId = new Map();
  for (const e of entries) {
    const k = e.id;
    if (!k) continue;
    if (!byId.has(k)) byId.set(k, []);
    byId.get(k).push(e);
  }

  return {
    root,
    indexPath,
    index,
    entries,
    byId,
  };
}

export { ID_RE, INDEX_LINE_RE, walkMd };
