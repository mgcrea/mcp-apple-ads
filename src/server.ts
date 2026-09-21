import { McpServer } from "@modelcontextprotocol/server";

import { BUILD_INFO } from "#/build-info";
import { AppleAdsClient } from "#/client/appleads";
import {
  createTokenProvider,
  staticTokenProvider,
  type Logger,
  type TokenProvider,
} from "#/client/auth";
import { isConfigured, type Config } from "#/config";
import { registerTools } from "#/tools/index";
import { createAccountResolver, createCurrencyResolver } from "#/tools/util";

export const SERVER_NAME = BUILD_INFO.name;
export const SERVER_VERSION = BUILD_INFO.version;
export const USER_AGENT = `mcp-apple-ads-js/${BUILD_INFO.version}`;

export type CreateServerOptions = {
  config: Config;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Override the token provider (tests). */
  tokenProvider?: TokenProvider;
};

export type CreatedServer = {
  server: McpServer;
  client: AppleAdsClient;
};

/**
 * A pure factory: no process concerns, no side effects beyond constructing the
 * server. `cli.ts` owns stdio, signals and the startup banner.
 */
export const createServer = (opts: CreateServerOptions): CreatedServer => {
  const { config } = opts;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  // With no credentials there is nothing to sign, so the provider is a stub that
  // never gets called — registerTools stops after auth_status in that case.
  const tokenProvider =
    opts.tokenProvider ??
    (isConfigured(config)
      ? createTokenProvider({
          credentials: {
            clientId: config.clientId!,
            teamId: config.teamId!,
            keyId: config.keyId!,
            privateKey: config.privateKey!,
          },
          authBaseUrl: config.authBaseUrl,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
          ...(opts.logger ? { logger: opts.logger } : {}),
        })
      : staticTokenProvider(""));

  const client = new AppleAdsClient({
    baseUrl: config.baseUrl,
    tokenProvider,
    maxRetries: config.maxRetries,
    userAgent: USER_AGENT,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });

  registerTools(server, client, {
    config,
    allowWrites: config.allowWrites,
    hasCredentials: isConfigured(config),
    resolveAccount: createAccountResolver(client, config),
    resolveCurrency: createCurrencyResolver(client),
  });

  return { server, client };
};
