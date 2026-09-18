import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { vi } from "vitest";

import { staticTokenProvider, type TokenProvider } from "#/client/auth";
import { loadConfig, type Config } from "#/config";
import { createServer } from "#/server";

/**
 * A path that cannot exist, passed to every loadConfig() in the suite.
 *
 * This server reads ~/.config/apple-ads/config.json when told nothing else.
 * Without pinning that away, the developer's own Apple Ads credentials leak
 * into the tests: they pass on the machine that has them and fail in CI, or,
 * worse, the reverse.
 */
export const ABSENT_CONFIG = "/nonexistent/apple-ads/config.json";

/** A complete, fake credential set — enough for isConfigured() to be true. */
export const CREDS = {
  APPLE_ADS_CLIENT_ID: "SEARCHADS.11111111-1111-1111-1111-111111111111",
  APPLE_ADS_TEAM_ID: "SEARCHADS.11111111-1111-1111-1111-111111111111",
  APPLE_ADS_KEY_ID: "22222222-2222-2222-2222-222222222222",
  APPLE_ADS_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----",
  APPLE_ADS_AD_ACCOUNT_ID: "5555555",
};

export const jsonResponse = (body: unknown, init: { status?: number } = {}): Response =>
  new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json" },
  });

/** Apple's query envelope, so tests read like the API does. */
export const queryResponse = (result: unknown[], totalCount?: number): Response =>
  jsonResponse({
    result,
    pagination: { offset: 0, pageSize: result.length, totalCount: totalCount ?? result.length },
  });

export const connect = async (
  env: Record<string, string> = CREDS,
  fetchImpl?: ReturnType<typeof vi.fn>,
  tokenProvider: TokenProvider = staticTokenProvider("test-token"),
) => {
  const config: Config = loadConfig(env, ABSENT_CONFIG);
  const fetchMock = fetchImpl ?? vi.fn(async () => queryResponse([]));
  const { server } = createServer({
    config,
    fetch: fetchMock as unknown as typeof fetch,
    tokenProvider,
  });

  // Both halves of a linked pair must come from the SAME package: v2 exports
  // InMemoryTransport from both /client and /server, and the two copies keep
  // private state that does not cross. Mixing them makes the pair hang rather
  // than fail, which is a miserable thing to debug.
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    /**
     * Primitives only, never the vi.fn() itself: a vitest mock's type drags
     * @vitest/spy internals into this function's inferred return type, and
     * `tsc --noEmit` then fails with TS2883.
     */
    callCount: (): number => fetchMock.mock.calls.length,
    urls: (): string[] => fetchMock.mock.calls.map((c) => String(c[0])),
    methodAt: (index: number): string =>
      String(((fetchMock.mock.calls[index]?.[1] ?? {}) as RequestInit).method ?? "GET"),
    headersAt: (index: number): Record<string, string> => {
      const init = (fetchMock.mock.calls[index]?.[1] ?? {}) as RequestInit;
      return { ...((init.headers ?? {}) as Record<string, string>) };
    },
    bodyAt: (index: number): unknown => {
      const init = (fetchMock.mock.calls[index]?.[1] ?? {}) as RequestInit;
      return typeof init.body === "string" ? safeParse(init.body) : init.body;
    },
    rawBodyAt: (index: number): string => {
      const init = (fetchMock.mock.calls[index]?.[1] ?? {}) as RequestInit;
      return typeof init.body === "string" ? init.body : "";
    },
    toolNames: async (): Promise<string[]> =>
      (await client.listTools()).tools.map((t) => t.name).toSorted(),
    tools: async () => (await client.listTools()).tools,
    tool: async (name: string) => (await client.listTools()).tools.find((t) => t.name === name),
    call: async (name: string, args: Record<string, unknown> = {}) => {
      // A schema violation is rejected by the SDK at the protocol layer and
      // never reaches the tool body — which is the behaviour we want, so the
      // harness reports it as an error rather than failing to parse it.
      let res;
      try {
        res = await client.callTool({ name, arguments: args });
      } catch (err) {
        return { isToolError: true, rejected: true, error: String(err) } as Record<string, unknown>;
      }
      const text = (res.content as { type: string; text: string }[])[0]?.text ?? "{}";
      try {
        return { ...JSON.parse(text), isToolError: res.isError === true } as Record<
          string,
          unknown
        >;
      } catch {
        return { isToolError: res.isError === true, error: text } as Record<string, unknown>;
      }
    },
  };
};

const safeParse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
