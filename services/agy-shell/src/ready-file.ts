/**
 * agy-shell 就绪握手文件（tasks.md 3.1）：seat-agent 拉起本进程后轮询该文件，
 * 读到 `{pid, port}` 即认为 shell 就绪，免去父进程猜端口。
 *
 * 写盘语义：
 * - 内容固定为 `{pid, port}` 两个数字字段，父进程按 JSON 解析；
 * - 权限 0600：文件只含本机回环端口与 pid，但收紧到属主可读写是默认姿势；
 * - 写前先 unlink 旧文件：防止复用同一路径时父进程读到上一轮的陈旧端口
 *   （writeFileSync 对已存在文件不重建、不改 mode，截断窗口内内容仍是旧值）。
 */
import fs from 'node:fs';

/** 就绪文件内容。 */
export interface ReadyFilePayload {
  pid: number;
  port: number;
}

/** 写就绪文件：先删旧文件再以 0600 新建，内容为 {pid, port} JSON。 */
export function writeReadyFile(filePath: string, pid: number, port: number): ReadyFilePayload {
  const payload: ReadyFilePayload = { pid, port };
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fs.writeFileSync(filePath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  return payload;
}
