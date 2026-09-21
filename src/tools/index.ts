import type { McpServer } from "@modelcontextprotocol/server";

import type { AppleAdsClient } from "#/client/appleads";
import type { Config } from "#/config";
import { registerAccountTools } from "#/tools/accounts";
import { registerAdGroupTools } from "#/tools/adgroups";
import { registerAdTools } from "#/tools/ads";
import { registerAppTools } from "#/tools/apps";
import { registerBudgetTools } from "#/tools/budgets";
import { registerCampaignTools } from "#/tools/campaigns";
import { registerKeywordTools } from "#/tools/keywords";
import { registerReportTools } from "#/tools/reports";
import { registerRequestTool } from "#/tools/request";
import { registerStatusTool } from "#/tools/status";
import type { AccountResolver, CurrencyResolver } from "#/tools/util";

export type ToolContext = {
  config: Config;
  /** Register the mutating tools too. Off by default — see APPLE_ADS_ALLOW_WRITES. */
  allowWrites: boolean;
  hasCredentials: boolean;
  resolveAccount: AccountResolver;
  resolveCurrency: CurrencyResolver;
};

/**
 * All gating in one place.
 *
 * Read tools are registered once credentials exist; write tools only when
 * `allowWrites` is set, so with the flag off they are not merely refused — they
 * are invisible in `tools/list` and cannot be called at all.
 */
export const registerTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  // Always available: needs no credentials, so an unconfigured server can still
  // explain itself instead of closing the connection.
  registerStatusTool(server, client, ctx);

  if (!ctx.hasCredentials) return;

  registerAccountTools(server, client, ctx);
  registerAppTools(server, client, ctx);
  registerCampaignTools(server, client, ctx);
  registerAdGroupTools(server, client, ctx);
  registerKeywordTools(server, client, ctx);
  registerAdTools(server, client, ctx);
  registerBudgetTools(server, client, ctx);
  registerReportTools(server, client, ctx);
  registerRequestTool(server, client, ctx);
};
