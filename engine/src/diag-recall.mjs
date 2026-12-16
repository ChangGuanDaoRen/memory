// diag-recall.mjs — 临时诊断工具（可留可删）：看检索的 score / coverage / matchedTerms
//
// 用法：
//   node src/diag-recall.mjs "示例主题"       # 单个查询，打印 top8
//   node src/diag-recall.mjs                  # 跑内置 5 个查询，打印 top8
//   node src/diag-recall.mjs --sim            # 额外算 0.20/0.30/0.40 三个阈值的模拟结果
//
// 只读：buildIndex 默认读 ~/memory-data（可用 MEMORY_ROOT 覆盖），不写任何东西。

import { buildIndex, search, queryWeightTotalOf } from './retrieve.mjs';

const CASES = [
  { n: 1, kind: '示例·短', q: '示例主题' },
  { n: 2, kind: '示例·长查询', q: '示例项目数据口径' },
  { n: 3, kind: '示例·口语化', q: '这个系统怎么设计' },
  { n: 4, kind: '乱码·应当全挡', q: '完全不存在的乱码xyzqqq' },
  { n: 5, kind: '示例·库里很可能没有', q: '示例冷门主题与另一个概念的关系' },
];

const THRESHOLDS = [0.2, 0.3, 0.4];
const SHOW = 8;

function fmt(n, d = 2) {
  return Number(n).toFixed(d);
}

function runOne(index, item) {
  const total = queryWeightTotalOf(item.q);
  const all = search({ index, query: item.q, topK: index.docCount || 1000 });
  return { ...item, total, all };
}

function printDetail(r) {
  console.log(`\n### ${r.n}. \`${r.q}\`（${r.kind}）`);
  console.log(`queryWeightTotal = ${fmt(r.total)}；候选 ${r.all.length} 条；下方 top${Math.min(SHOW, r.all.length)}`);
  console.log('');
  console.log('| 排名 | id | score | coverage | 命中词 |');
  console.log('| --- | --- | --- | --- | --- |');
  r.all.slice(0, SHOW).forEach((h, i) => {
    console.log(`| ${i + 1} | ${h.id} | ${fmt(h.score)} | ${fmt(h.coverage, 3)} | ${h.matchedTerms.join(' ')} |`);
  });
  if (r.all.length === 0) console.log('| — | （无候选） | — | — | — |');
}

function printSim(rows) {
  console.log('\n## 阈值模拟（按 coverage >= 阈值 过滤）\n');
  console.log('| 阈值 | 查询 | 候选总数 | 剩余条数 | top1 存活 | top1 id（过滤前） | top1 coverage |');
  console.log('| --- | --- | --- | --- | --- | --- | --- |');
  for (const t of THRESHOLDS) {
    for (const r of rows) {
      const kept = r.all.filter((h) => h.coverage >= t);
      const top1 = r.all[0];
      const survived = top1 ? top1.coverage >= t : false;
      const cell = top1 ? `${fmt(top1.coverage, 3)}` : '—';
      console.log(
        `| ${fmt(t)} | ${r.n}.\`${r.q}\` | ${r.all.length} | ${kept.length} | ${top1 ? (survived ? '是' : '否') : '无候选'} | ${top1 ? top1.id : '—'} | ${cell} |`,
      );
    }
  }

  console.log('\n### 汇总\n');
  console.log('| 阈值 | 1-3 真查询 top1 是否被误杀 | 4 乱码剩余 | 5 真词无答案剩余 |');
  console.log('| --- | --- | --- | --- |');
  for (const t of THRESHOLDS) {
    const survived = rows.filter((r) => r.n <= 3).map((r) => {
      const top1 = r.all[0];
      return top1 && top1.coverage >= t;
    });
    const killed = survived.filter((v) => !v).length;
    const junkLeft = rows.find((r) => r.n === 4).all.filter((h) => h.coverage >= t).length;
    const noneLeft = rows.find((r) => r.n === 5).all.filter((h) => h.coverage >= t).length;
    console.log(`| ${fmt(t)} | ${killed === 0 ? '否（3/3 存活）' : `是（${killed}/3 被误杀）`} | ${junkLeft} | ${noneLeft} |`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const sim = args.includes('--sim');
  const rest = args.filter((a) => !a.startsWith('--'));
  const index = buildIndex();
  console.log(`# 检索诊断（库：${index.root}，文档数 ${index.docCount}）`);

  let rows;
  if (rest.length > 0) {
    rows = [runOne(index, { n: 0, kind: '自定义', q: rest.join(' ') })];
  } else {
    rows = CASES.map((c) => runOne(index, c));
  }
  console.log(`\n## queryWeightTotal\n`);
  for (const r of rows) console.log(`- ${r.n}. \`${r.q}\` = ${fmt(r.total)}`);
  for (const r of rows) printDetail(r);

  if (sim) {
    if (rows.length < 5) rows = CASES.map((c) => runOne(index, c));
    printSim(rows);
  }
}

main();
