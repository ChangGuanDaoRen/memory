// adapters/index.mjs — 注册表：Pi 与 my-agent 已实现；其他 Host 按相同合同新增 adapter 即可。
import pi from './pi.mjs';
import myAgent from './my-agent.mjs';

export const ADAPTERS = { pi, 'my-agent': myAgent };
export const ADAPTER_LIST = [pi, myAgent];

export function getAdapter(name) {
  const adapter = ADAPTERS[String(name ?? '').trim().toLowerCase()];
  if (!adapter) throw new Error(`未知事件来源适配器：${name}`);
  return adapter;
}

export { pi, myAgent };
