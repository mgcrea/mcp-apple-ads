import type { Logger } from "#/client/auth";

export type QueryValue = string | number | boolean | string[] | undefined;
export type Query = Record<string, QueryValue>;

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Apple's guidance for this API is to back off from 2s and double to a 16s
 * ceiling, which is what these bounds encode — slower to start and slower to
 * give up than the App Store Connect client, because the rate limits here are
 * per ad account and shared with anything else touching the same org.
 */
export const backoffMs = (attempt: number): number => Math.min(2000 * 2 ** attempt, 16000);

export const retryAfterMs = (res: Response): number | undefined => {
  const header = res.headers.get("Retry-After");
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) ? Math.max(seconds, 0) * 1000 : undefined;
};

export const safeJsonParse = (text: string): unknown => {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return text;
  }
};

/** Array values are joined with commas; `undefined` values are dropped entirely. */
export const buildQuery = (query: Query | undefined): string => {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.append(key, Array.isArray(value) ? value.join(",") : String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
};

/**
 * What Apple reports about the caller's remaining budget against this API's rate
 * limit. Surfaced on 429s so a caller learns when it may retry rather than
 * guessing, and dropped silently when the headers are absent.
 */
export const rateLimitOf = (res: Response): Record<string, string> | undefined => {
  const out: Record<string, string> = {};
  for (const name of ["RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset"]) {
    const value = res.headers.get(name);
    if (value !== null) out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
};

export type RetryPolicy = {
  maxRetries: number;
  /** Prefix for the debug/warn lines, e.g. `GET /campaigns/query`. */
  label: string;
  /** Log prefix identifying the service. */
  tag: string;
  logger?: Logger | undefined;
  /** Invoked before retrying a 401, so an expired access token is reminted once. */
  onUnauthorized?: (() => void) | undefined;
};

/** Run `perform` until it yields a non-retryable response or the budget runs out. */
export const withRetry = async (
  perform: () => Promise<Response>,
  policy: RetryPolicy,
): Promise<Response> => {
  let attempt = 0;

  for (;;) {
    policy.logger?.debug?.(`${policy.tag} ${policy.label} (attempt ${attempt + 1})`);
    const res = await perform();

    if (res.status === 401 && policy.onUnauthorized && attempt < policy.maxRetries) {
      policy.logger?.warn?.(`${policy.tag} HTTP 401 — reminting token and retrying`);
      policy.onUnauthorized();
      attempt += 1;
      continue;
    }

    if ((res.status === 429 || res.status >= 500) && attempt < policy.maxRetries) {
      const delay = retryAfterMs(res) ?? backoffMs(attempt);
      policy.logger?.warn?.(`${policy.tag} HTTP ${res.status} — retrying in ${delay}ms`);
      await sleep(delay);
      attempt += 1;
      continue;
    }

    return res;
  }
};
