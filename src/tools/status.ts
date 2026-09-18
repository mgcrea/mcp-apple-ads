import type { McpServer } from "@modelcontextprotocol/server";

import type { AppleAdsClient } from "#/client/appleads";
import { isRecord, resultsOf } from "#/client/shape";
import { isConfigured, setupInstructions } from "#/config";
import type { ToolContext } from "#/tools/index";
import { wrap } from "#/tools/util";

/**
 * Registered first and unconditionally, so an unconfigured server is still a
 * useful one rather than a connection that closes with its explanation swallowed.
 */
export const registerStatusTool = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "apple_ads_auth_status",
    {
      title: "Apple Ads: Auth Status",
      description:
        "Report whether the server has working credentials, which ad accounts they reach, " +
        "whether writes and spending ceilings are set, and — when it is not configured — exactly " +
        "what to set to fix that. Call this first when a tool you expected is missing, or when a " +
        "call fails with 403.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const { config } = ctx;
        const configured = isConfigured(config);

        // One extra round trip, and worth it: the reachable-accounts list is the
        // single thing that turns "it says configured but nothing works" into an
        // answer, and it is how a caller discovers the id to pass. Guarded, so a
        // 401 still returns the rest of the status rather than failing the one
        // tool that explains 401s.
        let accounts: unknown[] | undefined;
        let accountsError: string | undefined;
        if (configured) {
          try {
            accounts = resultsOf(await client.get("/acls")).map((a) =>
              isRecord(a) ? { id: a.id, name: a.name, orgId: a.orgId, roleNames: a.roleNames } : a,
            );
          } catch (err) {
            accountsError = err instanceof Error ? err.message : String(err);
          }
        }

        return {
          configured,
          clientId: config.clientId ?? null,
          teamId: config.teamId ? "set" : null,
          keyId: config.keyId ?? null,
          privateKey: config.privateKey ? "loaded" : null,
          baseUrl: config.baseUrl,
          adAccountId: config.adAccountId ?? null,
          adAccountSource: config.adAccountSource ?? (config.adAccountId ? undefined : null),
          ...(accounts ? { accounts } : {}),
          ...(accountsError ? { accountsError } : {}),
          writes: ctx.allowWrites ? "ENABLED" : "disabled",
          maxDailyBudget: config.maxDailyBudget ?? null,
          maxBid: config.maxBid ?? null,
          apiVersion: "Apple Ads Platform API v1",
          setup: setupInstructions(config),
        };
      }),
  );
};
