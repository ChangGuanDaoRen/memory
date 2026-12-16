// add-child.mjs — 并发测试用子进程：往指定靶库连续调 memory_add
// 用法：node helpers/add-child.mjs <rootDir> <次数>
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
const times = Number(process.argv[3] || 3);
process.env.PI_MEMORY_ROOT = root;
process.env.PI_MEMORY_AUTO = '0';

const ext = process.env.PI_MEMORY_EXT;
const mod = await import(pathToFileURL(ext).href);
const tools = {};
mod.default({
  registerTool: (t) => {
    tools[t.name] = t;
  },
  registerCommand: () => {},
  on: () => {},
});

let ok = 0;
let failed = 0;
for (let i = 1; i <= times; i++) {
  const res = await tools.memory_add.execute('child', {
    title: `并发 add 第 ${i} 条`,
    body: '并发测试：与 memory_supersede 抢同一把引擎锁',
    type: '事实',
    source: 'supersede-lock 并发测试',
    why: '验证两套锁已合并',
  });
  const text = res?.content?.[0]?.text ?? '';
  if (/^已写入/.test(text)) ok++;
  else if (/^错误：/.test(text)) failed++;
  else {
    console.error(`未预期的输出：${text}`);
    process.exit(2);
  }
}
console.log(JSON.stringify({ ok, failed, file: path.basename(root) }));
process.exit(0);
