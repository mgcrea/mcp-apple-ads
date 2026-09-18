import { generateKeyPairSync } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { createTokenProvider, signClientSecret } from "#/client/auth";
import { AppleAdsAuthError } from "#/client/errors";
import { jsonResponse } from "#test/helpers";

const { privateKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const CREDS = {
  clientId: "SEARCHADS.client",
  teamId: "SEARCHADS.team",
  keyId: "key-123",
  privateKey: privateKey as string,
};

const decode = (part: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

describe("signClientSecret", () => {
  it("signs the claims Apple's own SDK sends", () => {
    const jwt = signClientSecret(CREDS, 1_000_000, 3600);
    const [header, payload] = jwt.split(".");

    expect(decode(header!)).toEqual({ alg: "ES256", kid: "key-123", typ: "JWT" });
    expect(decode(payload!)).toEqual({
      sub: "SEARCHADS.client",
      iss: "SEARCHADS.team",
      aud: "https://appleid.apple.com",
      iat: 1_000_000,
      exp: 1_003_600,
    });
  });

  /**
   * The regression test for `dsaEncoding: "ieee-p1363"`.
   *
   * Node's default ECDSA output is ASN.1/DER, which is variable-length and
   * which Apple rejects outright. The JOSE form is a fixed 64 bytes — r and s
   * concatenated — so the length alone tells the two apart.
   */
  it("produces a 64-byte P1363 signature, not DER", () => {
    const jwt = signClientSecret(CREDS, 1_000_000, 3600);
    const signature = Buffer.from(jwt.split(".")[2]!, "base64url");
    expect(signature.byteLength).toBe(64);
  });

  it("defaults to Apple's 180-day client secret lifetime", () => {
    const jwt = signClientSecret(CREDS, 0);
    expect(decode(jwt.split(".")[1]!).exp).toBe(86400 * 180);
  });
});

const tokenResponse = (token: string, expiresIn = 3600) =>
  jsonResponse({ access_token: token, expires_in: expiresIn });

describe("createTokenProvider", () => {
  it("exchanges the client secret for an access token", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => tokenResponse("access-1"));
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(await provider.getToken()).toBe("access-1");
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://appleid.apple.com/auth/oauth2/token");

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.headers).toEqual({ "content-type": "application/x-www-form-urlencoded" });

    const body = new URLSearchParams(init.body as string);
    expect(body.get("grant_type")).toBe("client_credentials");
    expect(body.get("scope")).toBe("searchadsorg");
    expect(body.get("client_id")).toBe("SEARCHADS.client");
    expect(body.get("client_secret")).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it("caches the token across calls", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => tokenResponse("access-1"));
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await provider.getToken();
    await provider.getToken();
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  /**
   * Single-flight. Without it a burst of parallel tool calls each mints its own
   * token, which is N token requests for one server start.
   */
  it("shares one exchange between concurrent callers", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => tokenResponse("access-1"));
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const tokens = await Promise.all([
      provider.getToken(),
      provider.getToken(),
      provider.getToken(),
    ]);

    expect(tokens).toEqual(["access-1", "access-1", "access-1"]);
    expect(fetchMock.mock.calls.length).toBe(1);
  });

  it("remints after invalidate()", async () => {
    let n = 0;
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      tokenResponse(`access-${++n}`),
    );
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(await provider.getToken()).toBe("access-1");
    provider.invalidate();
    expect(await provider.getToken()).toBe("access-2");
  });

  it("honours the lifetime Apple reports rather than assuming one", async () => {
    let now = 1_000_000_000;
    let n = 0;
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      tokenResponse(`access-${++n}`, 120),
    );
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
      now: () => now,
    });

    expect(await provider.getToken()).toBe("access-1");
    now += 30_000; // still inside the 120s - 60s skew
    expect(await provider.getToken()).toBe("access-1");
    now += 60_000; // past it
    expect(await provider.getToken()).toBe("access-2");
  });

  it("does not cache a failed exchange", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n += 1;
      return n === 1 ? jsonResponse({ error: "bad" }, { status: 401 }) : tokenResponse("access-ok");
    });
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(provider.getToken()).rejects.toThrow(AppleAdsAuthError);
    expect(await provider.getToken()).toBe("access-ok");
  });

  it("names the credential variables when Apple refuses them", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse({ error: "invalid_client" }, { status: 400 }),
    );
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(provider.getToken()).rejects.toThrow(/APPLE_ADS_CLIENT_ID/);
  });

  it("rejects a token response with no usable expires_in", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse({ access_token: "x" }),
    );
    const provider = createTokenProvider({
      credentials: CREDS,
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(provider.getToken()).rejects.toThrow(/expires_in/);
  });
});
