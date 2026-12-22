import { loadShellConfig } from './shell-config.js';
import { startShellServer } from './server.js';

const cfg = loadShellConfig();
const shell = await startShellServer(cfg);
console.log(`agy-shell-poc listening on 127.0.0.1:${shell.port} (auth: ${cfg.authToken ? 'on' : 'off'})`);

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
