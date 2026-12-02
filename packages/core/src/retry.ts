import type { RetryPolicy } from "./types.js";

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 50,
  maxDelayMs: 5_000,
  backoffMultiplier: 2,
  jitterRatio: 0.2,
};

export function resolveRetryPolicy(partial?: Partial<RetryPolicy>): RetryPolicy {
  const maxAttempts = Math.max(
    1,
    Math.min(20, Math.floor(partial?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts)),
  );
  const initialDelayMs = Math.max(
    0,
    Math.min(60_000, Math.floor(partial?.initialDelayMs ?? DEFAULT_RETRY_POLICY.initialDelayMs)),
  );
  const maxDelayMs = Math.max(
    initialDelayMs,
    Math.min(300_000, Math.floor(partial?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs)),
  );
  const rawMultiplier = partial?.backoffMultiplier ?? DEFAULT_RETRY_POLICY.backoffMultiplier;
  const backoffMultiplier = Number.isFinite(rawMultiplier)
    ? Math.max(1, Math.min(10, rawMultiplier))
    : DEFAULT_RETRY_POLICY.backoffMultiplier;
  const rawJitter = partial?.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio;
  const jitterRatio = Number.isFinite(rawJitter) ? Math.max(0, Math.min(1, rawJitter)) : 0;

  return {
    maxAttempts,
    initialDelayMs,
    maxDelayMs,
    backoffMultiplier,
    jitterRatio,
  };
}

/**
 * Compute bounded exponential backoff with symmetric jitter for a 1-based failed attempt number.
 * Always returns an integer in [0, policy.maxDelayMs].
 */
export function computeRetryDelayMs(
  failedAttempt: number,
  policy: RetryPolicy,
  randomFn: () => number = Math.random,
): number {
  const safeAttempt = Math.max(1, Math.floor(failedAttempt));
  const exp = Math.min(safeAttempt - 1, 30);
  const rawBase = policy.initialDelayMs * Math.pow(policy.backoffMultiplier, exp);
  const cappedBase = Number.isFinite(rawBase)
    ? Math.min(rawBase, policy.maxDelayMs)
    : policy.maxDelayMs;

  if (cappedBase <= 0 || policy.jitterRatio <= 0) {
    return Math.round(Math.max(0, Math.min(policy.maxDelayMs, cappedBase)));
  }

  const rawRand = randomFn();
  const clampedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) : 0.5;
  const jitterSpan = cappedBase * policy.jitterRatio;
  const jitterOffset = (clampedRand * 2 - 1) * jitterSpan;
  const delay = Math.round(cappedBase + jitterOffset);
  return Math.max(0, Math.min(policy.maxDelayMs, delay));
}
