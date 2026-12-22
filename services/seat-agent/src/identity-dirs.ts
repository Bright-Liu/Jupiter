/**
 * 身份目录分配（tasks.md 3.1）：每个坐席身份一个独立目录树，agy-shell 以
 * `--gemini-dir`/`--app-data-dir` 注入该目录实现会话状态与目录级隔离。
 *
 * 安全纪律（简报 Review Focus 第 4 条）：identityId 是目录名的唯一来源，必须
 * 先过白名单正则再拼路径，杜绝 `..`、路径分隔符与绝对路径前缀逃逸。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 一个身份的目录组；root 下固定派生 gemini（agy 会话状态）与 app-data（应用数据）。 */
export interface IdentityDir {
  identityId: string;
  /** 身份目录本身：<root>/<identityId>，作为 AGY_SHELL_IDENTITY_ROOT 传给 agy-shell。 */
  root: string;
  /** agy 会话状态目录：<root>/<identityId>/gemini。 */
  geminiDir: string;
  /** agy 应用数据目录：<root>/<identityId>/app-data。 */
  appDataDir: string;
}

/**
 * 身份 id 白名单：小写字母/数字开头，允许 `.`、`_`、`-`，1-64 字符。
 * 该正则本身就排除 `..`、`/`、`\`、绝对路径前缀；下面再逐项显式拒绝是纵深防御，
 * 保证任何一种绕过正则的路径形态都在拼接前被拦下。
 */
export const IDENTITY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 目录权限：仅属主可读写执行（简报要求 0700）。 */
export const IDENTITY_DIR_MODE = 0o700;

/** 身份 id 非法。message 只含 id 本身与拒绝原因，不含环境信息。 */
export class InvalidIdentityIdError extends Error {
  constructor(identityId: string, reason: string) {
    super(`身份 id 非法（${reason}）：${JSON.stringify(identityId)}`);
    this.name = 'InvalidIdentityIdError';
  }
}

/** 校验 identityId；不合法抛 InvalidIdentityIdError。 */
export function validateIdentityId(identityId: string): void {
  if (identityId === '') {
    throw new InvalidIdentityIdError(identityId, '空串');
  }
  if (identityId === '.' || identityId === '..' || identityId.includes('..')) {
    throw new InvalidIdentityIdError(identityId, '包含 .. 相对路径片段');
  }
  if (identityId.includes('/') || identityId.includes('\\')) {
    throw new InvalidIdentityIdError(identityId, '包含路径分隔符');
  }
  if (path.isAbsolute(identityId)) {
    throw new InvalidIdentityIdError(identityId, '绝对路径前缀');
  }
  if (!IDENTITY_ID_PATTERN.test(identityId)) {
    throw new InvalidIdentityIdError(identityId, '不匹配白名单 ^[a-z0-9][a-z0-9._-]{0,63}$');
  }
}

/**
 * 分配身份目录：root 下建 <identityId>/{gemini,app-data} 三层目录，均 0700。
 * 幂等：同 id 重复分配直接返回既有目录（mkdir recursive 对已存在目录是 no-op）。
 */
export function allocateIdentityDir(root: string, identityId: string): IdentityDir {
  validateIdentityId(identityId);
  const identityRoot = path.join(root, identityId);
  const geminiDir = path.join(identityRoot, 'gemini');
  const appDataDir = path.join(identityRoot, 'app-data');
  fs.mkdirSync(geminiDir, { recursive: true, mode: IDENTITY_DIR_MODE });
  fs.mkdirSync(appDataDir, { recursive: true, mode: IDENTITY_DIR_MODE });
  return { identityId, root: identityRoot, geminiDir, appDataDir };
}
