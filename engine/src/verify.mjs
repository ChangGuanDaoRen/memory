// verify.mjs — 记忆库完整性检查（只读）
// 用法：node src/verify.mjs [--root <记忆库目录>] [--json] [--quiet]
// 结果写到 reports/verify-<时间戳>.json；控制台只打短摘要。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadAll, ID_RE, DEFAULT_ROOT, walkMd } from './parse.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const FIELDS = ['标题', '正文', '类型', '来源', '为什么记'];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseArgs(argv) {
  const args = { root: DEFAULT_ROOT, json: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') args.root = argv[++i];
    else if (a.startsWith('--root=')) args.root = a.slice(7);
    else if (a === '--json') args.json = true;
    else if (a === '--quiet') args.quiet = true;
  }
  return args;
}

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function verify(rootDir = DEFAULT_ROOT) {
  const lib = loadAll(rootDir);
  const { root, index, entries } = lib;

  const indexIds = index.items.map((it) => it.id);
  const indexIdSet = new Set(indexIds);
  const diskIds = entries.map((e) => e.id).filter(Boolean);
  const diskIdSet = new Set(diskIds);
  const diskIdCount = new Map();
  for (const id of diskIds) diskIdCount.set(id, (diskIdCount.get(id) ?? 0) + 1);

  // 1 条数
  const counts = {
    indexLines: index.items.length,
    indexMalformed: index.malformed.length,
    entryFiles: entries.length,
    matched: indexIds.filter((id) => diskIdSet.has(id)).length,
  };

  // 2 索引有、磁盘没有（顺带查 archive/，区分「真丢」与「已归档」）
  const archivedFiles = walkMd(path.join(root, 'archive'));
  const indexOnly = index.items
    .filter((it) => !diskIdSet.has(it.id))
    .map((it) => {
      const hit = archivedFiles.find((f) => path.basename(f).startsWith(it.id));
      return {
        id: it.id,
        lineNo: it.lineNo,
        oneLine: it.oneLine,
        archivedAt: hit ? path.relative(root, hit) : null,
      };
    });

  // 3 磁盘有、索引没有
  const diskOnly = entries
    .filter((e) => !e.id || !indexIdSet.has(e.id))
    .map((e) => ({ id: e.id, path: e.relPath }));

  // 4 五字段缺失
  const fieldOf = { 标题: 'title', 正文: 'body', 类型: 'type', 来源: 'source', 为什么记: 'why' };
  const missingFields = entries
    .map((e) => ({
      id: e.id,
      path: e.relPath,
      missing: FIELDS.filter((f) => e[fieldOf[f]] == null),
    }))
    .filter((x) => x.missing.length > 0);

  // 5 ID 重复
  const indexDup = [...indexIdCount(indexIds).entries()]
    .filter(([, c]) => c > 1)
    .map(([id, count]) => ({ id, count }));
  const diskDup = [...diskIdCount.entries()]
    .filter(([, c]) => c > 1)
    .map(([id, count]) => ({ id, count, paths: entries.filter((e) => e.id === id).map((e) => e.relPath) }));

  // 6 文件名与 id 不一致（文件名 / 父目录名 vs 正文头 id）
  const filenameMismatch = [];
  for (const e of entries) {
    const base = path.basename(e.file, '.md');
    const parent = path.basename(path.dirname(e.file));
    const declared = e.headerId;
    const candidates = [base];
    if (ID_RE.test(parent)) candidates.push(parent);
    const fileId = candidates.find((c) => ID_RE.test(c)) ?? null;
    if (fileId && declared && fileId !== declared) {
      filenameMismatch.push({ path: e.relPath, fileId, declaredId: declared });
    }
    // 头部 id 与自身日期字段的日期段是否一致（日期字段可能带备注，只取开头日期）
    if (declared && ID_RE.test(declared) && e.date) {
      const idDate = declared.slice(0, 4) + '-' + declared.slice(4, 6) + '-' + declared.slice(6, 8);
      const dateHead = (/^\d{4}-\d{2}-\d{2}/.exec(e.date) || [null])[0];
      if (dateHead && idDate !== dateHead) {
        filenameMismatch.push({ path: e.relPath, kind: 'id-date-vs-date', idDate, date: dateHead });
      }
    }
  }

  // 7 逐文件 SHA256
  const fileHashes = entries.map((e) => {
    const buf = fs.readFileSync(e.file);
    return { path: e.relPath, bytes: buf.length, sha256: sha256(buf) };
  });

  // 8 索引行 SHA256（每行 + 整文件）
  const indexBuf = fs.existsSync(lib.indexPath) ? fs.readFileSync(lib.indexPath) : Buffer.alloc(0);
  const indexLineHashes = index.items.map((it) => ({
    lineNo: it.lineNo,
    id: it.id,
    sha256: sha256(Buffer.from(it.raw, 'utf8')),
  }));

  const report = {
    generatedAt: new Date().toISOString(),
    root,
    counts,
    indexOnly,
    diskOnly,
    missingFields,
    duplicates: { index: indexDup, disk: diskDup },
    filenameMismatch,
    malformedIndexLines: index.malformed,
    hashes: {
      files: fileHashes,
      index: {
        path: path.relative(root, lib.indexPath),
        bytes: indexBuf.length,
        sha256: sha256(indexBuf),
        lines: indexLineHashes,
      },
    },
  };

  const orphanIndex = indexOnly.filter((x) => !x.archivedAt);
  const archivedIndex = indexOnly.filter((x) => x.archivedAt);

  report.summary = {
    healthy:
      orphanIndex.length === 0 &&
      diskOnly.length === 0 &&
      missingFields.length === 0 &&
      indexDup.length === 0 &&
      diskDup.length === 0 &&
      filenameMismatch.length === 0 &&
      index.malformed.length === 0,
    errors:
      orphanIndex.length + diskOnly.length + missingFields.length +
      indexDup.length + diskDup.length + filenameMismatch.length + index.malformed.length,
    warnings: archivedIndex.length,
  };

  return report;
}

function indexIdCount(ids) {
  const m = new Map();
  for (const id of ids) m.set(id, (m.get(id) ?? 0) + 1);
  return m;
}

function printHuman(r) {
  const L = [];
  L.push(`记忆库完整性检查  ${r.generatedAt}`);
  L.push(`根目录：${r.root}`);
  L.push('');
  L.push(`1) 条数：index ${r.counts.indexLines} 行 / entries ${r.counts.entryFiles} 个文件 / 对上 ${r.counts.matched}`);
  L.push(`2) 索引有、磁盘没有：${r.indexOnly.length} 条`);
  for (const x of r.indexOnly) {
    L.push(`     ${x.id}${x.archivedAt ? `（已归档：${x.archivedAt}）` : '（archive 里也没有）'}`);
  }
  L.push(`3) 磁盘有、索引没有：${r.diskOnly.length} 条${r.diskOnly.length ? ' → ' + r.diskOnly.map((x) => x.path).join(', ') : ''}`);
  L.push(`4) 五字段缺失：${r.missingFields.length} 条`);
  for (const m of r.missingFields) L.push(`     ${m.id} (${m.path}) 缺：${m.missing.join('、')}`);
  L.push(`5) ID 重复：索引 ${r.duplicates.index.length} 个 / 磁盘 ${r.duplicates.disk.length} 个`);
  for (const d of r.duplicates.index) L.push(`     索引 ${d.id} × ${d.count}`);
  for (const d of r.duplicates.disk) L.push(`     磁盘 ${d.id} × ${d.count} → ${d.paths.join(', ')}`);
  L.push(`6) 文件名与 id 不一致：${r.filenameMismatch.length} 条`);
  for (const m of r.filenameMismatch) {
    if (m.kind === 'id-date-vs-date') L.push(`     ${m.path}：id 日期 ${m.idDate} ≠ 日期字段 ${m.date}`);
    else L.push(`     ${m.path}：文件名 ${m.fileId} ≠ 正文 id ${m.declaredId}`);
  }
  L.push(`   索引畸形行：${r.malformedIndexLines.length} 条`);
  L.push(`7) 逐文件 SHA256：${r.hashes.files.length} 个已算`);
  L.push(`8) 索引行 SHA256：${r.hashes.index.lines.length} 行；index.md 整体 ${r.hashes.index.sha256.slice(0, 16)}…（${r.hashes.index.bytes} B）`);
  L.push('');
  L.push(r.summary.healthy
    ? `结论：健康。索引里有 ${r.summary.warnings} 条已在 archive/ 归档（不算错）。`
    : `结论：发现 ${r.summary.errors} 处问题，另有 ${r.summary.warnings} 条已归档。`);
  return L.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  let report;
  try {
    report = verify(args.root);
  } catch (err) {
    console.error(`检查失败：${err.message}`);
    process.exit(2);
  }

  const outDir = path.join(PROJECT_ROOT, 'reports');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `verify-${ts()}.json`);
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else if (!args.quiet) {
    console.log(printHuman(report));
    console.log(`\nJSON 报告：${outFile}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}

export { FIELDS, sha256 };
