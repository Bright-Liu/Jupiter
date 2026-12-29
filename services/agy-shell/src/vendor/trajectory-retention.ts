// Vendor 配套新模块（harden-agy-runtime #24，非上游 dsh-agy-native 文件）：
// 轨迹会话文件保留清理。目录解析复用 trajectory-db.ts 的 resolveConversationsDir
// （与 resolveAgyConversationDbPath 严格同源），保证清理的就是读取的目录。
//
// 策略（design D7 + #16 安全门）：
// - 清理对象：conversations/ 下一层的 .db/.db-wal/.db-shm 普通文件（Dirent.isFile()
//   且非 symlink，不递归、不跟随符号链接），mtime 早于保留期即候选；
// - 删除前做目录前缀校验（解析出的绝对路径必须仍在 conversations 目录内），
//   防配置错误导致路径逃逸；
// - dry-run 只统计不删除；目录缺失/无匹配文件返回 0，不报错、不创建目录；
// - 安全门：仅在显式 AGY_STATE_DIR 下生效。无覆盖时的 HOME 缺省路径
//   （~/.gemini/antigravity-cli）与 --gemini-dir 的真实关系正是 tasks 3.5（#16）
//   真机未验证项，design D5 已裁定不把行为耦合到该未知路径——在其结论落地前，
//   对缺省路径的删除一律跳过，防在开发机/共享 HOME 上误删真实会话库。
import fs from 'node:fs';
import path from 'node:path';
import { resolveConversationsDir } from './trajectory-db.js';

const TRAJECTORY_FILE_RE = /\.(?:db|db-wal|db-shm)$/;
const MS_PER_DAY = 86_400_000;

export interface TrajectoryCleanupOptions {
  /** 保留期（天）：mtime 早于 now - retentionDays*86400000 的文件被清理。 */
  retentionDays: number;
  /** true 时只统计待删清单，不执行删除。 */
  dryRun?: boolean;
  /** 时钟注入（测试用）；缺省 Date.now。 */
  now?: () => number;
}

export interface TrajectoryCleanupResult {
  /** 解析出的 conversations 目录；解析失败（无 HOME 且无 AGY_STATE_DIR）为 null。 */
  dir: string | null;
  /** 命中保留期过滤的文件数（dry-run 即「待删数」，非 dry-run 与 deletedFiles 相同）。 */
  matchedFiles: number;
  /** 命中文件的字节总数。 */
  matchedBytes: number;
  /** 实际删除的文件数（dry-run 恒 0）。 */
  deletedFiles: number;
  /** 实际释放的字节数（dry-run 恒 0）。 */
  deletedBytes: number;
}

/**
 * 按 mtime 清理 conversations/ 下的过期会话库及其 -wal/-shm 附属文件。
 * 只扫一层；符号链接与目录一律跳过；删除前校验目标路径仍在 conversations 目录内。
 */
export function cleanupExpiredTrajectoryFiles(opts: TrajectoryCleanupOptions): TrajectoryCleanupResult {
  const result: TrajectoryCleanupResult = {
    dir: null,
    matchedFiles: 0,
    matchedBytes: 0,
    deletedFiles: 0,
    deletedBytes: 0,
  };
  if (!(opts.retentionDays > 0)) return result;

  // #16 安全门：仅显式 AGY_STATE_DIR 下清理（见文件头）。review-fix 5：与
  // resolveConversationsDir 同口径——空串/纯空白 trim 后为空一律视为未设置、跳过清理；
  // 旧判据 `?.trim() === undefined` 会对空白值放行，而解析侧回落 HOME 缺省路径，
  // 会在 HOME 下执行删除。
  if (!process.env.AGY_STATE_DIR?.trim()) return result;

  let dir: string;
  try {
    dir = resolveConversationsDir();
  } catch {
    // 与读取同源的解析失败（无法确定状态目录）：不清理、不报错。
    return result;
  }
  result.dir = dir;
  if (!fs.existsSync(dir)) return result;

  const cutoffMs = (opts.now ?? Date.now)() - opts.retentionDays * MS_PER_DAY;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // 目录读失败（权限等）：按 0 处理，清理是尽力而为的维护任务。
    return result;
  }

  const dirResolved = path.resolve(dir);
  for (const entry of entries) {
    if (!TRAJECTORY_FILE_RE.test(entry.name)) continue;
    // 不跟随符号链接、不进入子目录：isFile() 对 symlink 返回 false。
    if (!entry.isFile()) continue;
    let stat: fs.Stats;
    try {
      const filePath = path.resolve(path.join(dir, entry.name));
      // 路径逃逸防线：解析后的目标必须仍位于 conversations 目录内。
      if (filePath !== dirResolved && !filePath.startsWith(dirResolved + path.sep)) continue;
      stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      if (stat.mtimeMs >= cutoffMs) continue;
    } catch {
      // stat 失败（竞态删除等）：跳过该文件。
      continue;
    }
    result.matchedFiles += 1;
    result.matchedBytes += stat.size;
    if (opts.dryRun === true) continue;
    try {
      fs.unlinkSync(path.join(dir, entry.name));
      result.deletedFiles += 1;
      result.deletedBytes += stat.size;
    } catch {
      // 单文件删除失败不拖垮整轮清理。
      result.matchedFiles -= 1;
      result.matchedBytes -= stat.size;
    }
  }
  if (opts.dryRun === true) {
    result.deletedFiles = 0;
    result.deletedBytes = 0;
  }
  return result;
}
