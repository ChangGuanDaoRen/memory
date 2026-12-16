// audit-content.mjs — 记忆库「内容质量」体检（零依赖，严格只读）
//
// 只看内容写得好不好，不改任何条目、不写任何文件。
// 统计口径（固定，别自己发挥）：
//   1) 标题为空：解析后的 title 为 null / 空串（没有 `# id` 头也没有 `标题：` 字段）
//   2) 标题退化：title === id（头部只有 `# id`，无法从标题区分内容）
//   3) 正文过短：正文（去首尾空白）字数 < 20，含 0 字
//   4) 为什么记是空话：为空，或只有「很重要」「有用」这类不承载信息的短语
//   5) 来源缺日期：为空，或整段里没有任何年月日（含 19xx/20xx 年份）
//   6) 未完成标记：正文里出现 TODO / 待补 / 待确认
//   7) 类型分布：事实 / 偏好 / 决策 / 禁止 / 其他（类型优先取 `类型：`，缺则取 `标签：`）
//   8) 按月份统计新增条数（优先 `日期：`，缺则用 id 前 8 位 YYYYMMDD）
//
// 另外把「索引有行、磁盘无文件」再拆一层：archive 里有 `<id>-superseded-by-*.md`
// 就算「已归档」（不算问题），否则才算真丢数据。
//
// 用法：node src/audit-content.mjs [--root <记忆库目录>]

import path from 'node:path';
import { loadAll, DEFAULT_ROOT, walkMd } from './parse.mjs';

/** 空串 / 纯空白 → null */
function nz(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** 「很重要」这类空话：去掉标点和空白后，整句命中才算空话 */
const HOLLOW_PHRASES = new Set([
  '很重要', '重要', '有用', '很有用', '挺重要', '挺有用', '非常重要', '特别重要',
  '值得记', '值得记录', '需要记住', '记住', '备忘', '备注', '记录', '留存',
  '有价值', '有参考价值', '参考', '以后有用', '以后会用到', '会用到', '需记住',
  '重要的事情', '有用的信息', '有意义', '不记得', '无', '暂无',
]);
/** 短到 6 字以内、且只是「评价＋重要性」的，也算空话 */
const HOLLOW_RE = /^(很|挺|非常|特别|真的|确实|比较|十分)*(重要|有用|值得|有意义|参考|备忘|记录)+的?(东西|信息|事情|内容)?$/;

function isHollowWhy(why) {
  const s = nz(why);
  if (s === null) return { hollow: true, reason: '空' };
  const bare = s.replace(/[\s，。、；：！？,.;:!?~～…—\-"'“”‘’()（）[\]]/g, '');
  if (bare === '') return { hollow: true, reason: '空' };
  if (HOLLOW_PHRASES.has(bare)) return { hollow: true, reason: '空话' };
  if (bare.length <= 6 && HOLLOW_RE.test(bare)) return { hollow: true, reason: '空话' };
  return { hollow: false, reason: null };
}

/** 来源里有没有年月日：2026-10-25 / 2026年10月 / 2026/10 / 20261025 / 单写 2026 */
function hasDate(source) {
  const s = nz(source);
  if (s === null) return false;
  if (/\d{4}\s*[-/.年]\s*\d{1,2}/.test(s)) return true;
  if (/(?<!\d)(19|20)\d{6}(?!\d)/.test(s)) return true;
  if (/\b(19|20)\d{2}\b/.test(s)) return true;
  return false;
}

const TYPE_BUCKETS = ['事实', '偏好', '决策', '禁止'];
const TYPE_ALIAS = new Map([
  ['事实', '事实'], ['偏好', '偏好'], ['决策', '决策'], ['禁止', '禁止'],
  ['禁令', '禁止'], ['红线', '禁止'], ['规则', '禁止'],
]);

// 未完成标记只认这三个（按需求口径）；英文用词边界，避免把 /todos 这类命令名当标记
const PENDING_RE = /(?<![A-Za-z])(TODO|待补|待确认)(?![A-Za-z])/gi;

/** 月份：从日期字段或 id 前缀取 YYYY-MM */
function monthOf(entry) {
  const d = nz(entry.date);
  if (d) {
    const m = /(\d{4})\s*[-/.年]\s*(\d{1,2})/.exec(d);
    if (m) return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}`;
    const y = /\b((?:19|20)\d{2})\b/.exec(d);
    if (y) return `${y[1]}-??`;
  }
  const idm = /^(\d{4})(\d{2})(\d{2})-/.exec(nz(entry.id) ?? '');
  if (idm) return `${idm[1]}-${idm[2]}`;
  return '未知';
}

/** 一行里排 id 清单，超长按 12 个一换行，保持可粘贴 */
function idList(ids) {
  if (ids.length === 0) return '  └ (无)';
  const lines = [];
  for (let i = 0; i < ids.length; i += 12) {
    const seg = ids.slice(i, i + 12).join(' ');
    lines.push(i === 0 ? `  └ ${seg}` : `    ${seg}`);
  }
  return lines.join('\n');
}

function main(argv) {
  let root = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && i + 1 < argv.length) root = argv[++i];
    else if (argv[i].startsWith('--root=')) root = argv[i].slice('--root='.length);
  }

  const lib = loadAll(root);
  const entries = lib.entries;
  const total = entries.length;

  const titleEmpty = [];
  const titleDegraded = [];
  const noTitleField = [];
  const bodyShort = [];
  const bodyZero = [];
  const whyHollow = [];
  const sourceBad = [];
  const sourceEmpty = [];
  const sourceNoDate = [];
  const pending = []; // {id, marks:Set}
  const typeCount = new Map(TYPE_BUCKETS.map((t) => [t, 0]));
  typeCount.set('其他', 0);
  const typeRaw = new Map();
  const monthCount = new Map();

  for (const e of entries) {
    const id = nz(e.id) ?? nz(e.relPath) ?? '(无 id)';
    const title = nz(e.title);
    const body = nz(e.body) ?? '';
    const bodyChars = [...body].length;

    if (title === null) titleEmpty.push(id);
    else if (title === id) titleDegraded.push(id);
    if (!nz(e.extras?.['标题'])) noTitleField.push(id);

    if (bodyChars === 0) bodyZero.push(id);
    if (bodyChars < 20) bodyShort.push(id);

    if (isHollowWhy(e.why).hollow) whyHollow.push(id);

    const src = nz(e.source);
    if (src === null) { sourceBad.push(id); sourceEmpty.push(id); }
    else if (!hasDate(src)) { sourceBad.push(id); sourceNoDate.push(id); }

    PENDING_RE.lastIndex = 0;
    const marks = new Set();
    let m;
    while ((m = PENDING_RE.exec(body)) !== null) marks.add(m[0].toUpperCase());
    if (marks.size > 0) pending.push({ id, marks: [...marks].join('/') });

    const rawType = nz(e.type);
    const bucket = rawType === null ? '其他' : (TYPE_ALIAS.get(rawType) ?? '其他');
    typeCount.set(bucket, typeCount.get(bucket) + 1);
    typeRaw.set(rawType ?? '(无)', (typeRaw.get(rawType ?? '(无)') ?? 0) + 1);

    const mo = monthOf(e);
    monthCount.set(mo, (monthCount.get(mo) ?? 0) + 1);
  }

  // 「写了但将来查不到」：标题不可用 或 正文 < 20 字 或 为什么记是空话
  // ——标题退化就没有区分度，正文太短没有可检索的语义，why 空话就没有二次定位线索。
  const usableTitle = new Set(entries
    .filter((e) => { const t = nz(e.title); return t !== null && t !== nz(e.id); })
    .map((e) => nz(e.id) ?? nz(e.relPath)));
  const longBody = new Set(entries
    .filter((e) => [...(nz(e.body) ?? '')].length >= 20)
    .map((e) => nz(e.id) ?? nz(e.relPath)));
  const goodWhy = new Set(entries
    .filter((e) => !isHollowWhy(e.why).hollow)
    .map((e) => nz(e.id) ?? nz(e.relPath)));
  const unfindable = [];
  for (const e of entries) {
    const id = nz(e.id) ?? nz(e.relPath) ?? '(无 id)';
    if (!usableTitle.has(id) || !longBody.has(id) || !goodWhy.has(id)) unfindable.push(id);
  }

  const pct = (n) => `${((n / (total || 1)) * 100).toFixed(1)}%`;
  const out = [];
  out.push('记忆库内容质量体检（只读）');
  out.push(`root: ${lib.root}`);
  out.push(`条目总数: ${total}    index.md 行条目: ${lib.index.items.length}    index 缺格式行: ${lib.index.malformed.length}`);
  out.push('');
  out.push(`1) 标题为空            ${String(titleEmpty.length).padStart(3)} 条  ${pct(titleEmpty.length)}`);
  out.push(idList(titleEmpty));
  out.push(`2) 标题等于 id（退化）  ${String(titleDegraded.length).padStart(3)} 条  ${pct(titleDegraded.length)}`);
  out.push(idList(titleDegraded));
  out.push(`3) 正文 < 20 字        ${String(bodyShort.length).padStart(3)} 条  ${pct(bodyShort.length)}`);
  out.push(`   （其中正文 0 字 ${bodyZero.length} 条）`);
  out.push(idList(bodyShort));
  out.push(`4) 为什么记空/空话     ${String(whyHollow.length).padStart(3)} 条  ${pct(whyHollow.length)}`);
  out.push(idList(whyHollow));
  out.push(`5) 来源空或缺日期      ${String(sourceBad.length).padStart(3)} 条  ${pct(sourceBad.length)}`);
  out.push(`   （其中来源为空 ${sourceEmpty.length} 条，写了但没有日期 ${sourceNoDate.length} 条）`);
  out.push(idList(sourceBad));
  out.push(`6) 正文含未完成标记    ${String(pending.length).padStart(3)} 条  ${pct(pending.length)}`);
  if (pending.length === 0) out.push('  └ (无)');
  else for (const p of pending) out.push(`  └ ${p.id}  [${p.marks}]`);
  out.push('');
  out.push('7) 类型分布');
  for (const t of [...TYPE_BUCKETS, '其他']) {
    const n = typeCount.get(t);
    out.push(`   ${t}  ${String(n).padStart(3)} 条  ${pct(n)}`);
  }
  out.push(`   （原始 type 取值：${[...typeRaw.entries()].map(([k, v]) => `${k}=${v}`).join('  ')}）`);
  out.push('');
  out.push('8) 按月份新增');
  for (const [mo, n] of [...monthCount.entries()].sort()) out.push(`   ${mo}  ${String(n).padStart(3)} 条`);
  out.push('');
  // 标题退化是全库通病（126/126），上层已用 index.md 的一句话回退补位，
  // 所以另给一个去掉标题维度的口径：只有「正文过短 / why 空话」才算内容本身查不到。
  const unfindableContent = entries
    .map((e) => nz(e.id) ?? nz(e.relPath) ?? '(无 id)')
    .filter((id) => !longBody.has(id) || !goodWhy.has(id));

  out.push('综合 A：写了但将来查不到（无可用标题 / 正文<20字 / why 空话，任一命中）');
  out.push(`   ${unfindable.length} / ${total} 条  ${pct(unfindable.length)}`);
  out.push(idList(unfindable));
  out.push('综合 B：同上但去掉「标题退化」这一全库通病（只看正文与 why）');
  out.push(`   ${unfindableContent.length} / ${total} 条  ${pct(unfindableContent.length)}`);
  out.push(idList(unfindableContent));
  out.push('综合 C：其它「查得到但与当前内容对不上」的线索');
  out.push(`   正文含未完成标记: ${pending.map((p) => p.id).join(' ') || '(无)'}`);
  out.push(`   来源缺日期:       ${sourceNoDate.join(' ') || '(无)'}`);
  const indexIds = new Set(lib.index.items.map((it) => it.id));
  const entryIds = new Set(entries.map((e) => nz(e.id)).filter(Boolean));
  const orphan = [...indexIds].filter((id) => !entryIds.has(id));
  const unindexed = [...entryIds].filter((id) => !indexIds.has(id));

  // 「索引有、磁盘无」再分一层：archive 里有没有 <id>-superseded-by-*.md。
  // 找到 → 条目是被改名归档了，不算问题；找不到 → 真丢数据，单独列出来。
  const archivedFiles = walkMd(path.join(lib.root, 'archive'));
  const archivedOrphan = [];
  const lostOrphan = [];
  for (const id of orphan) {
    const hit = archivedFiles.find((f) => path.basename(f).startsWith(`${id}-superseded-by-`));
    if (hit) archivedOrphan.push({ id, file: path.relative(lib.root, hit).replace(/\\/g, '/') });
    else lostOrphan.push(id);
  }

  out.push(`   index 有行但无 entry 文件: ${orphan.length} 条`);
  if (orphan.length === 0) {
    out.push('  └ (无)');
  } else {
    out.push(`     已归档（archive 里有 <id>-superseded-by-*.md）: ${archivedOrphan.length} 条`);
    if (archivedOrphan.length === 0) out.push('    └ (无)');
    else for (const x of archivedOrphan) out.push(`    └ ${x.id} → ${x.file}`);
    out.push(`     真丢（archive 里也找不到）: ${lostOrphan.length} 条`);
    if (lostOrphan.length === 0) out.push('    └ (无)');
    else out.push(idList(lostOrphan));
  }
  out.push(`   有 entry 文件但 index 无行: ${unindexed.join(' ') || '(无)'}`);

  process.stdout.write(out.join('\n') + '\n');
}

main(process.argv.slice(2));
