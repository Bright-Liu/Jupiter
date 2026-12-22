/**
 * Channel-level circuit breaker for one pool identity (POC: the shell serves one identity).
 *
 * Semantics follow seat_pool_production_design 6.2:
 * - 2 upstream 429s within the rolling window trip an identity cooldown.
 * - A terms-of-service 403 (TOS_VIOLATION / PERMISSION_DENIED) freezes the whole channel
 *   until a human restarts the process.
 * The upstream harness (vendored acp-client) already stops retries on the FIRST in-band
 * banner; this breaker adds the cross-request channel state on top.
 */

export type RejectionKind = 'rate_limit' | 'tos_violation' | 'auth' | 'other';

/** Classify an upstream rejection from the vendored classifier's message text. */
export function classifyUpstreamRejection(message: string): RejectionKind {
  const upper = message.toUpperCase();
  if (upper.includes('TOS_VIOLATION') || upper.includes('PERMISSION_DENIED') || /\b403\b/.test(upper)) {
    return 'tos_violation';
  }
  if (upper.includes('RESOURCE_EXHAUSTED') || /\b429\b/.test(upper)) {
    return 'rate_limit';
  }
  if (upper.includes('UNAUTHENTICATED') || upper.includes('INVALID_CREDENTIAL')) {
    return 'auth';
  }
  return 'other';
}

export class BreakerError extends Error {
  readonly kind: 'identity_cooldown' | 'channel_frozen';
  readonly cooldownRemainingMs: number;

  constructor(kind: 'identity_cooldown' | 'channel_frozen', cooldownRemainingMs = 0) {
    super(
      kind === 'channel_frozen'
        ? 'agy-shell channel frozen by a terms-of-service rejection; human review required'
        : `agy-shell identity in cooldown after upstream rate limiting; retry after ${Math.ceil(cooldownRemainingMs / 1000)}s`,
    );
    this.name = 'BreakerError';
    this.kind = kind;
    this.cooldownRemainingMs = cooldownRemainingMs;
  }
}

export interface BreakerState {
  frozen: boolean;
  frozenReason?: string;
  rateLimitCount: number;
  cooldownUntil: number;
}

interface RateLimitEvent {
  at: number;
}

export class ChannelBreaker {
  readonly #windowMs: number;
  readonly #threshold: number;
  readonly #cooldownMs: number;
  #rateLimitEvents: RateLimitEvent[] = [];
  #cooldownUntil = 0;
  #frozen = false;
  #frozenReason?: string;

  constructor(opts: { windowMs: number; rateLimitThreshold: number; cooldownMs: number }) {
    this.#windowMs = opts.windowMs;
    this.#threshold = opts.rateLimitThreshold;
    this.#cooldownMs = opts.cooldownMs;
  }

  /** Record one upstream rejection and update channel state. Returns the classified kind. */
  recordRejection(message: string): RejectionKind {
    const kind = classifyUpstreamRejection(message);
    const now = Date.now();
    if (kind === 'tos_violation' && !this.#frozen) {
      this.#frozen = true;
      this.#frozenReason = message.slice(0, 400);
      return kind;
    }
    if (kind === 'rate_limit') {
      this.#rateLimitEvents = this.#rateLimitEvents.filter((e) => now - e.at < this.#windowMs);
      this.#rateLimitEvents.push({ at: now });
      if (this.#rateLimitEvents.length >= this.#threshold) {
        this.#cooldownUntil = now + this.#cooldownMs;
        this.#rateLimitEvents = [];
      }
    }
    return kind;
  }

  /** Throw BreakerError when the channel must not dispatch a new request. */
  check(): void {
    if (this.#frozen) throw new BreakerError('channel_frozen');
    const now = Date.now();
    if (now < this.#cooldownUntil) {
      throw new BreakerError('identity_cooldown', this.#cooldownUntil - now);
    }
  }

  snapshot(): BreakerState {
    return {
      frozen: this.#frozen,
      ...(this.#frozenReason !== undefined ? { frozenReason: this.#frozenReason } : {}),
      rateLimitCount: this.#rateLimitEvents.length,
      cooldownUntil: this.#cooldownUntil,
    };
  }
}
