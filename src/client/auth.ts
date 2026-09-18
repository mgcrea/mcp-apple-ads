import { createSign } from "node:crypto";

import { AppleAdsAuthError } from "#/client/errors";

export type Logger = {
  debug?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
};

/**
 * A pluggable source of bearer tokens. The REST client calls `getToken()` on
 * every request and `invalidate()` on a 401 to force the next call to remint.
 */
export type TokenProvider = {
  getToken(): Promise<string>;
  invalidate(): void;
};

export type JwtCredentials = {
  /** `clientId` from the Apple Ads UI — `SEARCHADS.<uuid>`. Becomes the `sub` claim. */
  clientId: string;
  /** `teamId` from the same screen, usually the same value. Becomes the `iss` claim. */
  teamId: string;
  /** `keyId` (a UUID) of the public key registered with Apple. Becomes the JWT `kid` header. */
  keyId: string;
  /** The EC P-256 private key, PEM-encoded. Never leaves this process. */
  privateKey: string;
};

/**
 * The `aud` claim, and also the OAuth host: Apple's own SDK derives the token
 * endpoint from this exact constant rather than configuring the two separately.
 */
export const AUTH_AUDIENCE = "https://appleid.apple.com";

/** OAuth 2.0 scope. The only one Apple Ads issues. */
export const OAUTH_SCOPE = "searchadsorg";

/**
 * Apple's own SDK mints a client secret valid for 180 days.
 *
 * This is the surprise if you come from App Store Connect, whose tokens are
 * capped at 20 minutes: here the JWT is a long-lived *credential* exchanged for
 * a short-lived access token, not the bearer token itself.
 */
export const CLIENT_SECRET_TTL_SECONDS = 86400 * 180;

const base64url = (input: Buffer | string): string =>
  (typeof input === "string" ? Buffer.from(input) : input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/**
 * Mint the signed JWT that serves as the OAuth `client_secret`.
 *
 * ES256 with the raw `r || s` signature form (JOSE / IEEE P1363). Node's default
 * ECDSA output is ASN.1/DER, which Apple rejects — hence `dsaEncoding`. This is
 * a deliberate copy of the signer in mcp-appstore-connect
 * (`src/client/auth.ts`) with the claims changed: the two servers authenticate
 * against different Apple properties with different keys, and sharing one
 * parameterised signer would be more configuration than code while letting a
 * bug in it break both.
 *
 * Claim shape verified against Apple's first-party SDK
 * (`@apple/apple-ads-platform`, `auth/ephemeral-client-secret-provider.js`).
 */
export const signClientSecret = (
  creds: JwtCredentials,
  nowSeconds: number,
  ttlSeconds: number = CLIENT_SECRET_TTL_SECONDS,
): string => {
  const header = { alg: "ES256", kid: creds.keyId, typ: "JWT" };
  const payload = {
    sub: creds.clientId,
    iss: creds.teamId,
    aud: AUTH_AUDIENCE,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = createSign("SHA256")
    .update(signingInput)
    .sign({ key: creds.privateKey, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${base64url(signature)}`;
};

export type TokenProviderOptions = {
  credentials: JwtCredentials;
  /** OAuth host. Defaults to Apple's, overridable for tests. */
  authBaseUrl?: string;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Remint this many seconds before expiry. Clamped to half the token's life. */
  refreshSkewSeconds?: number;
  /** Override `Date.now()` for tests. */
  now?: () => number;
};

type CachedToken = { token: string; expiresAt: number };

/**
 * Exchange a locally-signed client secret for an access token, and cache it.
 *
 * Two things differ from mcp-appstore-connect's provider, both because this one
 * makes a network call where that one only signs:
 *
 *   - **Single-flight.** Concurrent tool calls share one in-flight exchange
 *     rather than each minting their own, so a burst of parallel reads costs one
 *     token request instead of N.
 *   - **No refresh timer.** Apple's SDK schedules a `setTimeout` to refresh
 *     ahead of expiry; deliberately not copied. A pending timer keeps the event
 *     loop alive, and an MCP stdio server has to exit cleanly on SIGTERM. This
 *     refreshes on demand instead, which costs one extra round trip an hour.
 *
 * The lifetime comes from the response's `expires_in` and is never assumed —
 * Apple's own client validates it rather than hardcoding 3600, and so does this.
 */
export const createTokenProvider = (opts: TokenProviderOptions): TokenProvider => {
  const creds = opts.credentials;
  const authBaseUrl = (opts.authBaseUrl ?? AUTH_AUDIENCE).replace(/\/+$/, "");
  const doFetch = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? Date.now;

  let cached: CachedToken | undefined;
  let inflight: Promise<string> | undefined;

  const exchange = async (): Promise<string> => {
    const nowSeconds = Math.floor(now() / 1000);
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: creds.clientId,
      client_secret: signClientSecret(creds, nowSeconds),
      scope: OAUTH_SCOPE,
    });

    let res: Response;
    try {
      res = await doFetch(`${authBaseUrl}/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
    } catch (err) {
      throw new AppleAdsAuthError(
        `Could not reach Apple's token endpoint (${authBaseUrl}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const text = await res.text();
    if (!res.ok) {
      throw new AppleAdsAuthError(
        `Apple refused the credentials (HTTP ${res.status}): ${text || "(no body)"}. Check that ` +
          `APPLE_ADS_CLIENT_ID, APPLE_ADS_TEAM_ID and APPLE_ADS_KEY_ID match the key registered ` +
          `in the Apple Ads UI, and that APPLE_ADS_PRIVATE_KEY is the EC private key whose ` +
          `PUBLIC half you uploaded there.`,
        { status: res.status },
      );
    }

    let parsed: { access_token?: unknown; expires_in?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      throw new AppleAdsAuthError(`Apple's token endpoint returned a non-JSON body: ${text}`);
    }

    const token = parsed.access_token;
    if (typeof token !== "string" || token === "") {
      throw new AppleAdsAuthError("Apple's token response carried no access_token.");
    }

    const expiresIn = parsed.expires_in;
    if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new AppleAdsAuthError(
        `Apple's token response carried no usable expires_in (got ${String(expiresIn)}).`,
      );
    }

    const skew = Math.min(opts.refreshSkewSeconds ?? 60, expiresIn / 2);
    cached = { token, expiresAt: (Math.floor(now() / 1000) + expiresIn - skew) * 1000 };
    opts.logger?.debug?.(`[apple-ads] access token minted; expires in ${expiresIn}s`);
    return token;
  };

  return {
    async getToken(): Promise<string> {
      if (cached && now() < cached.expiresAt) return cached.token;
      // Share one exchange across concurrent callers, and clear the memo whether
      // it settled or threw — a failed exchange must not be cached as pending.
      inflight ??= exchange().finally(() => {
        inflight = undefined;
      });
      return inflight;
    },
    invalidate(): void {
      cached = undefined;
    },
  };
};

/** For tests: always yields the same token, with no network. */
export const staticTokenProvider = (token: string): TokenProvider => ({
  getToken: async () => token,
  invalidate: () => {},
});
