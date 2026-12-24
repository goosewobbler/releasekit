import { debug, warn } from '@releasekit/core';
import { getExecErrorOutput } from './exec.js';

export type PublishErrorClass = 'transient' | 'rate-limited' | 'permanent';

const PERMANENT_PATTERNS: RegExp[] = [
  /\bE401\b|\bE403\b|ENEEDAUTH|\b401\b|\b403\b/i,
  /unauthorized|forbidden|authentication failed|not authorized/i,
  /\bE404\b|\b404\b|not found/i,
  /you do not have permission|requires you to be logged in/i,
  // A bare `invalid` would also match transient socket errors like
  // "read ECONNRESET, invalid argument" - require a validation-context noun.
  /\binvalid\b.*(?:package|tag|name|token|scope|field|format|version|semver)|validation|malformed|missing required|illegal|ERR! code E\d{3}.*invalid/i,
];

const TRANSIENT_PATTERNS: RegExp[] = [
  /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|ESOCKETTIMEDOUT/i,
  /socket hang up|network timeout|timed out|connection (?:reset|refused|closed)/i,
  /\b5\d{2}\b/,
  /internal server error|bad gateway|service unavailable|gateway timeout/i,
  /\b429\b|too many requests|rate[ -]?limit/i,
];

// The output includes the build's, where a bare 429 or `rate-limit` can be a line number, a path or source code.
const RATE_LIMIT_PATTERN =
  /(?:\bgot |\bstatus(?: code)?:? |\bHTTP(?:\/[\d.]+)? |\bE)429\b|\b429 too many requests|\brate limit (?:exceeded|has been reached)/i;

export function classifyPublishError(error: unknown): PublishErrorClass {
  const output = getExecErrorOutput(error);

  // Permanent first, so an auth or validation error that also mentions a status code is never read as transient.
  for (const pattern of PERMANENT_PATTERNS) {
    if (pattern.test(output)) {
      return 'permanent';
    }
  }

  if (RATE_LIMIT_PATTERN.test(output)) {
    return 'rate-limited';
  }

  for (const pattern of TRANSIENT_PATTERNS) {
    if (pattern.test(output)) {
      return 'transient';
    }
  }

  return 'permanent';
}

/**
 * How long a rate-limited registry asked for, in ms: a `Retry-After` header, which cargo prints with the response, or
 * crates.io's "try again after <date>".
 */
export function requestedWait(error: unknown, now = Date.now()): number | undefined {
  const output = getExecErrorOutput(error);
  const value =
    /\bretry-after:[ \t]*([^\r\n]+)/i.exec(output)?.[1] ?? /\btry again after ([^\r\n]*? GMT)/i.exec(output)?.[1];
  if (!value) {
    return undefined;
  }
  const wait = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return wait > 0 ? wait : undefined;
}

/** What is left of the time a run may spend waiting on rate limits, in ms. */
export interface RateLimitBudget {
  remaining: number;
}

export interface PublishRetryOptions {
  /** Total attempts, including the first; rate-limited ones aren't counted. */
  maxAttempts: number;
  /** Base backoff delay in ms; doubled each retry. */
  initialDelay: number;
  /** Base backoff delay in ms when the registry doesn't say how long to wait; doubled each time. */
  rateLimitDelay: number;
  /** Reduced by each wait. */
  rateLimitBudget: RateLimitBudget;
  registryName: string;
  sleep?: (ms: number) => Promise<void>;
  /** Wrap {@link classifyPublishError}, its default, to stop on an outcome that shouldn't be retried. */
  classify?: (error: unknown) => PublishErrorClass;
  label: string;
  /**
   * The thrown error carries no attempt count, so callers use this to record
   * attempts even when all attempts fail.
   */
  onAttempt?: (attempt: number) => void;
}

export interface PublishRetryResult<T> {
  value: T;
  attempts: number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return [minutes > 0 ? `${minutes}m` : '', seconds % 60 > 0 || minutes === 0 ? `${seconds % 60}s` : '']
    .filter(Boolean)
    .join(' ');
}

export async function withPublishRetry<T>(
  fn: () => Promise<T>,
  options: PublishRetryOptions,
): Promise<PublishRetryResult<T>> {
  const { maxAttempts, rateLimitBudget: budget, registryName, label } = options;
  const sleep = options.sleep ?? defaultSleep;
  const classify = options.classify ?? classifyPublishError;
  let delay = options.initialDelay;
  let rateLimitDelay = options.rateLimitDelay;
  let rateLimited = false;
  let failures = 0;

  for (let attempt = 1; ; attempt++) {
    options.onAttempt?.(attempt);
    try {
      const value = await fn();
      return { value, attempts: attempt };
    } catch (error) {
      const errorClass = classify(error);
      const reason = error instanceof Error ? error.message : String(error);

      if (errorClass === 'rate-limited') {
        const requested = requestedWait(error);
        const backoff = Math.min(rateLimitDelay, budget.remaining);
        // A registry that limits the publish again asked for too little, so back off as well.
        const wait = rateLimited ? Math.max(requested ?? 0, backoff) : (requested ?? backoff);
        if (wait <= 0 || wait > budget.remaining) {
          warn(
            `${registryName} rate-limited the publish of ${label}` +
              `${requested ? ` and asked for a wait of ${formatWait(requested)}` : ''}. Not retrying: ` +
              `${formatWait(budget.remaining)} is left of publish.retry.maxRateLimitWait.`,
          );
          throw error;
        }
        warn(
          `${registryName} rate-limited the publish of ${label}. Waiting ${formatWait(wait)} before retrying` +
            `${wait === requested ? ', as it asked' : ''}.`,
        );
        debug(`Retry reason for ${label}: ${reason}`);
        budget.remaining -= wait;
        rateLimitDelay *= 2;
        rateLimited = true;
        await sleep(wait);
        continue;
      }

      failures++;
      if (errorClass === 'permanent' || failures >= maxAttempts) {
        throw error;
      }
      warn(`Transient publish error for ${label} (attempt ${failures}/${maxAttempts}), retrying in ${delay}ms`);
      debug(`Retry reason for ${label}: ${reason}`);
      await sleep(delay);
      delay *= 2;
    }
  }
}
