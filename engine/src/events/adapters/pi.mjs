// pi.mjs — Pi Host 事件来源适配器：发现 Pi 会话/worker JSONL，增量读取并交给统一 normalizer。
import { scanSources, extractEvents } from '../../events.mjs';

export const id = 'pi';

export function discover({ sessionsDir, workersDir, adapterOptions = {} } = {}) {
  const sDir = adapterOptions.sessionsDir ?? sessionsDir;
  const wDir = adapterOptions.workersDir ?? workersDir;
  const list = scanSources({ sessionsDir: sDir, workersDir: wDir });
  return list.map((s) => ({
    adapter: id,
    source: s.rel,
    file: s.file,
    kind: s.kind,
    lines: s.lines,
    bytes: s.bytes,
    mtime: s.mtime,
    complete: s.complete,
    agentId: adapterOptions.agentId ?? 'pi',
  }));
}

export function extract({ source, fromLine = 0, now = Date.now, staleMs = 10 * 60_000, policy } = {}) {
  return extractEvents({ file: source.file, fromLine, relFile: source.source, now, staleMs, ...(policy ? { policy } : {}) });
}

export default { id, discover, extract };
