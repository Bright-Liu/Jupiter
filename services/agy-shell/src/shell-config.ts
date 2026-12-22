import type { ResolvedAgyAcpConfig } from './vendor/types.js';

/** Server-side configuration resolved from environment variables (no schema library in the POC). */
export interface ShellConfig {
  agy: ResolvedAgyAcpConfig;
  port: number;
  /** When set, /v1/* requires `Authorization: Bearer <token>`. Fixes POC 01 defect V1. */
  authToken?: string;
  breaker: {
    /** Rolling window (ms) for counting upstream 429s. Default 10 min per production design 6.2. */
    windowMs: number;
    /** Number of 429s within the window that trips identity cooldown. Default 2. */
    rateLimitThreshold: number;
    /** Cooldown duration (ms) once tripped. Default 10 min. */
    cooldownMs: number;
  };
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function loadShellConfig(env: NodeJS.ProcessEnv = process.env): ShellConfig {
  const idleMinutes = num('AGY_SHELL_IDLE_MINUTES', 15);
  const agy: ResolvedAgyAcpConfig = {
    providerId: 'agy-shell',
    providerName: 'Agy Shell (POC 03)',
    agyPath: env.AGY_BIN?.trim() || undefined,
    workingDirectory: undefined,
    idleTtlMs: Math.round(idleMinutes * 60_000),
    batchWindowMs: 25,
    startupTimeoutMs: num('AGY_SHELL_STARTUP_TIMEOUT_MS', 30_000),
    requestTimeoutMs: 0,
    maxToolOutputBytes: 0,
    maxContextWindow: 500_000,
    resumeSessions: true,
  };
  const token = env.AGY_SHELL_TOKEN?.trim();
  return {
    agy,
    port: Math.round(num('AGY_SHELL_PORT', 8787)),
    authToken: token ? token : undefined,
    breaker: {
      windowMs: num('AGY_SHELL_WINDOW_MS', 600_000),
      rateLimitThreshold: Math.max(1, Math.round(num('AGY_SHELL_429_THRESHOLD', 2))),
      cooldownMs: num('AGY_SHELL_COOLDOWN_MS', 600_000),
    },
  };
}
