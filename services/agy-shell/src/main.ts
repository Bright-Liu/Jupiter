import { loadShellConfig } from './shell-config.js';
import { startShellServer } from './server.js';
import { writeReadyFile } from './ready-file.js';

const cfg = loadShellConfig();
const shell = await startShellServer(cfg);
console.log(`agy-shell-poc listening on 127.0.0.1:${shell.port} (auth: ${cfg.authToken ? 'on' : 'off'})`);

// Task 7（tasks.md 3.1）：seat-agent 就绪握手。父进程注入 AGY_SHELL_READY_FILE 时，
// 监听完成后写 {pid, port}（0600）；父进程轮询该文件判定就绪，不依赖 stdout 解析。
// 写失败直接抛出：进程带病存活会让父进程等到超时，不如立即退出暴露问题。
const readyFile = process.env.AGY_SHELL_READY_FILE?.trim();
if (readyFile) {
  writeReadyFile(readyFile, process.pid, shell.port);
}

let closing = false;
const shutdown = (signal: string): void => {
  if (closing) return;
  closing = true;
  console.log(`received ${signal}, draining...`);
  void shell.close().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
