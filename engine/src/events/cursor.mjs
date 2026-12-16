// cursor.mjs — 多 Host 事件采集游标（与 events.mjs 共用 .engine/cursors.json 格式）
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_DIR, writeJsonAtomic } from '../writer.mjs';

export const CURSOR_FILE = `${ENGINE_DIR}/cursors.json`;

export function cursorPath(rootDir) {
  return path.join(path.resolve(rootDir), CURSOR_FILE);
}

export function readCursor({ rootDir } = {}) {
  const p = cursorPath(rootDir);
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return { version: j.version ?? 1, sources: j.sources ?? {} };
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, sources: {} };
    throw err;
  }
}

export function writeCursors({ rootDir, entries, now = Date.now } = {}) {
  const cur = readCursor({ rootDir });
  const at = new Date(now()).toISOString();
  for (const e of entries ?? []) {
    cur.sources[e.source] = {
      lastLine: e.line,
      lastSha256: e.hash ?? null,
      updatedAt: at,
      lineCount: e.lineCount ?? null,
    };
  }
  cur.version = 1;
  writeJsonAtomic(cursorPath(rootDir), cur);
  return cur;
}
