import type { Logger, TokenProvider } from "#/client/auth";
import { AppleAdsApiError } from "#/client/errors";
import {
  buildQuery,
  rateLimitOf,
  safeJsonParse,
  withRetry,
  type Query,
  type QueryValue,
} from "#/client/http";

export type { Query, QueryValue };

/**
 * The header that scopes a call to one ad account.
 *
 * Format lives in exactly one function because it is the single most likely
 * thing to be wrong: Apple's first-party SDK passes `xApContext` straight
 * through as an opaque string and documents no format, so the `key=value;`
 * shape here follows Apple's published examples rather than anything the SDK
 * asserts. If calls start failing with 403 while the credentials are good, this
 * is the first line to suspect — see the README.
 */
export const contextHeader = (adAccountId: string): string => `adAccountId=${adAccountId};`;

/**
 * The calls that take no ad-account context.
 *
 * `/me` and `/acls` are the bootstrap pair — they are how a caller discovers
 * which ad accounts exist, so requiring the context to make them would be
 * circular. (`/orgs/{id}`, `POST /ad-accounts` and the shared-budget mutations
 * also omit it upstream; they are reachable only through apple_ads_request,
 * which lets the caller decide.)
 */
const CONTEXT_FREE = new Set(["/me", "/acls"]);

/**
 * Whether a path needs no ad-account context.
 *
 * Exported because the raw-request tool must not resolve an account for these:
 * resolving *reads* `/acls`, so requiring it here is circular, and it fails
 * exactly when the caller most needs `/acls` to tell them what went wrong.
 */
export const isContextFree = (path: string): boolean => CONTEXT_FREE.has(path.split("?")[0]!);

export type AppleAdsClientOptions = {
  baseUrl: string;
  tokenProvider: TokenProvider;
  maxRetries: number;
  userAgent: string;
  fetch?: typeof fetch;
  logger?: Logger;
};

export type RequestOptions = {
  query?: Query;
  body?: unknown;
  /** Ad account to scope this call to. Omitted for `/me` and `/acls`. */
  adAccountId?: string | undefined;
};

export class AppleAdsClient {
  private readonly baseUrl: string;
  private readonly tokens: TokenProvider;
  private readonly maxRetries: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;

  constructor(opts: AppleAdsClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.tokens = opts.tokenProvider;
    this.maxRetries = opts.maxRetries;
    this.userAgent = opts.userAgent;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger;
  }

  get<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("GET", path, opts);
  }

  post<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("POST", path, opts);
  }

  put<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("PUT", path, opts);
  }

  del<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>("DELETE", path, opts);
  }

  /**
   * One request, with retries. Returns the parsed body, or `null` for a 204 and
   * for an empty body — which is what the DELETE endpoints answer with.
   */
  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = `${this.baseUrl}${path}${buildQuery(opts.query)}`;
    const wantsContext = !CONTEXT_FREE.has(path) && opts.adAccountId !== undefined;

    const res = await withRetry(
      async () => {
        const token = await this.tokens.getToken();
        return this.fetchImpl(url, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            "User-Agent": this.userAgent,
            Accept: "application/json",
            ...(wantsContext ? { "X-Ap-Context": contextHeader(opts.adAccountId!) } : {}),
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        });
      },
      {
        maxRetries: this.maxRetries,
        label: `${method} ${path}`,
        tag: "[apple-ads]",
        logger: this.logger,
        onUnauthorized: () => this.tokens.invalidate(),
      },
    );

    if (res.status === 204) return null as T;

    const text = await res.text();
    const parsed = safeJsonParse(text);

    if (!res.ok) {
      throw new AppleAdsApiError(this.errorMessage(method, path, res, parsed), {
        status: res.status,
        errors: parsed,
      });
    }

    return (parsed ?? null) as T;
  }

  /**
   * Error prose worth more than the status line.
   *
   * The 403 branch exists because it is this API's signature trap: the
   * credentials are fine, the token minted, and the call still fails because the
   * ad-account context was missing or names an account this login has no role
   * on. Read as a permissions problem it sends people back to the Apple Ads UI
   * to grant roles they already have.
   */
  private errorMessage(method: string, path: string, res: Response, parsed: unknown): string {
    const base = `${method} ${path} failed: HTTP ${res.status} ${res.statusText}`.trim();
    const detail = detailOf(parsed);
    const suffix = detail ? ` — ${detail}` : "";

    if (res.status === 401) {
      return (
        `${base}${suffix}. The access token was rejected. Check APPLE_ADS_CLIENT_ID, ` +
        `APPLE_ADS_TEAM_ID and APPLE_ADS_KEY_ID against the key registered in the Apple Ads UI.`
      );
    }
    if (res.status === 403) {
      return (
        `${base}${suffix}. Usually the ad-account context rather than the credentials: either no ` +
        `ad account was resolved for this call, or this login holds no role on the one named. ` +
        `Run apple_ads_auth_status to see which accounts are reachable.`
      );
    }
    if (res.status === 429) {
      const limits = rateLimitOf(res);
      return `${base}${suffix}. Rate limited${limits ? ` (${JSON.stringify(limits)})` : ""}.`;
    }
    return `${base}${suffix}`;
  }
}

/** Pull a human message out of Apple's `{error: {errors: [{message, messageCode}]}}` body. */
const detailOf = (parsed: unknown): string | undefined => {
  if (typeof parsed === "string") return parsed || undefined;
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const error = (parsed as { error?: unknown }).error;
  const errors =
    typeof error === "object" && error !== null
      ? (error as { errors?: unknown }).errors
      : (parsed as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return undefined;
  const parts = errors
    .map((e) => {
      if (typeof e !== "object" || e === null) return undefined;
      const { messageCode, message, field } = e as Record<string, unknown>;
      const what = [messageCode, message].filter((v) => typeof v === "string").join(": ");
      return field ? `${String(field)} — ${what}` : what || undefined;
    })
    .filter((v): v is string => Boolean(v));
  return parts.length > 0 ? parts.join("; ") : undefined;
};
