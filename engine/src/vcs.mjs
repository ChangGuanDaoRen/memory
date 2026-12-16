// vcs.mjs — 写入成功后的可选 git 自动提交（零依赖）
//
// 设计约束（硬）：
//   1. 本模块永不抛错。git 不可用、仓库不存在、git 命令失败 → 只返回结果对象，
//      调用方照常认为「写入成功」。写入成功与否只由 writer / write-entry 决定。
//   2. 不会创建仓库：rootDir 下没有 .git 就直接跳过。
//   3. 绝不 push。只做 add + commit，且限定在 rootDir 这个工作区内。
//   4. 只提交调用方点名的路径（paths），绝不用 `git add -A` 扫工作区；
//      这样写记忆不会把未提交的代码改动一起卷进数据提交。
//   5. 通过环境变量 MEMORY_GIT=0 全局关闭。
//
// 返回：
//   { ok:true,  committed:true,  hash, message, root }           已产生提交
//   { ok:true,  committed:false, reason:'disabled'|'no-repo'|'no-changes' }  正常跳过
//   { ok:false, committed:false, reason:'git-error', error, stderr }         git 出错（不致命）

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const GIT_ENV_FLAG = 'MEMORY_GIT';
const DEFAULT_TIMEOUT_MS = 15_000;
const IDENT = ['-c', 'user.name=memory-engine', '-c', 'user.email=local@localhost'];

/** MEMORY_GIT=0 关掉；未设置或其他值都算开 */
export function gitEnabled(env = process.env) {
  const v = env?.[GIT_ENV_FLAG];
  if (v === undefined || v === null || v === '') return true;
  return !['0', 'false', 'off', 'no'].includes(String(v).trim().toLowerCase());
}

/** 目录本身是不是 git 工作区根（只看 <dir>/.git，不向上找） */
export function isRepoRoot(rootDir) {
  try {
    return fs.existsSync(path.join(path.resolve(rootDir), '.git'));
  } catch {
    return false;
  }
}

/**
 * 把调用方给的路径收敛成「root 下、相对、合法」的白名单。
 * 返回 { present, missing }：present = 磁盘上真实存在的文件；
 * missing = 不存在但可能是被删掉的已跟踪文件（由调用方用 git ls-files 再筛一遍）。
 * git add 对完全未知的路径会整体失败，所以不存在的必须过滤；
 * 绝对路径 / ../ 越界 / 空串一律丢弃（防止提交库外的文件）。
 */
function normalizePaths(root, paths) {
  const present = [];
  const missing = [];
  if (!Array.isArray(paths)) return { present, missing };
  const base = path.resolve(root);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  const seen = new Set();
  for (const raw of paths) {
    if (raw === undefined || raw === null || raw === '') continue;
    const rel = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel) continue;
    if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..')) continue;
    const abs = path.resolve(base, rel);
    if (!abs.startsWith(prefix)) continue;
    if (seen.has(rel)) continue;
    seen.add(rel);
    try {
      if (fs.statSync(abs).isFile()) present.push(rel);
      else missing.push(rel);
    } catch {
      missing.push(rel); // 先当作可能被删，稍后确认是否 git 跟踪
    }
  }
  return { present, missing };
}

/** 暂存区里这些路径有没有改动（git diff --cached --quiet 退出码 1 = 有） */
function hasStagedChanges(gitPath, relPaths, cwd, timeout) {
  try {
    runGit(gitPath, ['diff', '--cached', '--quiet', '--', ...relPaths], { cwd, timeout });
    return false;
  } catch (err) {
    if (err?.status === 1) return true;
    throw err; // 其他错误交给外层记日志
  }
}

function runGit(gitPath, args, opts = {}) {
  return execFileSync(gitPath, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: opts.timeout ?? DEFAULT_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
  });
}

/**
 * 写入成功后尝试提交一次。
 *
 * @param {object} o
 * @param {string} o.rootDir 记忆库根目录（必须自带 .git 才会提交）
 * @param {string} o.message 提交信息，例如 `feat: add 20261130-023`
 * @param {string[]} o.paths 只提交这些路径（相对 rootDir）。
 *   不传或全被过滤掉 → 不提交（绝不回退成 `git add -A`）。
 * @param {string} [o.gitPath] git 可执行文件（测试注入不存在的路径用）
 * @param {NodeJS.ProcessEnv} [o.env] 环境变量（测试注入 MEMORY_GIT=0）
 * @param {number} [o.timeoutMs]
 * @param {(msg:string)=>void} [o.log] 失败时的日志出口，默认写 stderr
 */
export function commitIfRepo({ rootDir, message, paths, gitPath = 'git', env = process.env, timeoutMs, log } = {}) {
  const warn = (msg) => {
    try {
      if (typeof log === 'function') log(msg);
      else console.error(`[vcs] ${msg}`);
    } catch { /* 日志本身失败也不能影响写入 */ }
  };

  try {
    if (!rootDir) return { ok: true, committed: false, reason: 'no-root' };
    if (!message || !String(message).trim()) return { ok: true, committed: false, reason: 'no-message' };
    if (!gitEnabled(env)) return { ok: true, committed: false, reason: 'disabled' };

    const root = path.resolve(rootDir);
    if (!isRepoRoot(root)) return { ok: true, committed: false, reason: 'no-repo', root };
    if (env?.MEMORY_ENGINE_VCS_DRY) return { ok: true, committed: false, reason: 'dry', root };

    // 只认调用方点名的路径；没有有效路径就等于没有改动，绝不用 -A 扫全库
    const { present, missing } = normalizePaths(root, paths);
    const relPaths = [...present];
    if (missing.length > 0) {
      // 不存在≠可丢弃：被 supersede 移走的旧条目要能提交为删除，未跟踪的路径仍然过滤
      try {
        const tracked = String(runGit(gitPath, ['ls-files', '-z', '--', ...missing], {
          cwd: root, timeout: timeoutMs,
        })).split('\0').map((s) => s.trim()).filter(Boolean);
        for (const t of tracked) if (missing.includes(t) && !relPaths.includes(t)) relPaths.push(t);
      } catch { /* git 不可用时不补，后面 status 会自己报错 */ }
    }
    if (relPaths.length === 0) return { ok: true, committed: false, reason: 'no-changes', root };

    // 这些路径上没改动就别碰 git（避免 "nothing to commit" 被当成错误）
    const dirty = runGit(gitPath, ['status', '--porcelain', '--', ...relPaths], { cwd: root, timeout: timeoutMs });
    if (!String(dirty).trim()) return { ok: true, committed: false, reason: 'no-changes', root };

    runGit(gitPath, ['add', '--', ...relPaths], { cwd: root, timeout: timeoutMs });

    if (!hasStagedChanges(gitPath, relPaths, root, timeoutMs)) {
      return { ok: true, committed: false, reason: 'no-changes', root };
    }

    // commit 也带上 pathspec：即使索引里之前有别人暂存的别的东西，也不会被卷进来
    runGit(gitPath, [...IDENT, 'commit', '-m', String(message), '--', ...relPaths], { cwd: root, timeout: timeoutMs });
    const hash = String(runGit(gitPath, ['rev-parse', 'HEAD'], { cwd: root, timeout: timeoutMs })).trim();
    return { ok: true, committed: true, hash, message: String(message), root };
  } catch (err) {
    // 这里是唯一的分支：任何异常都只记录，绝不上抛
    const stderr = String(err?.stderr ?? '');
    warn(`自动提交失败（不影响写入）：${err?.message ?? err}${stderr ? `；git: ${stderr.trim()}` : ''}`);
    return {
      ok: false,
      committed: false,
      reason: 'git-error',
      error: { code: err?.code ?? 'ERROR', message: err?.message ?? String(err) },
      stderr: stderr.trim() || null,
    };
  }
}
