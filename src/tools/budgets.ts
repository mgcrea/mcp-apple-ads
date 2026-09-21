import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import { resultOf, summarizeResponse, toMoney } from "#/client/shape";
import { queryBody } from "#/tools/campaigns";
import type { ToolContext } from "#/tools/index";
import {
  adAccountIdArg,
  assertBudget,
  budgetArg,
  confirmArg,
  entityIdArg,
  limitArg,
  offsetArg,
  savePathArg,
  wrap,
  wrapSaved,
} from "#/tools/util";

export const registerBudgetTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { allowWrites, config, resolveAccount, resolveCurrency } = ctx;

  server.registerTool(
    "apple_ads_list_budgets",
    {
      title: "Apple Ads: List Shared Budgets",
      description:
        "List shared budgets — spending pools several campaigns draw from, as opposed to the " +
        "per-campaign daily budget set by apple_ads_create_campaign. Note Apple deprecated " +
        "lifetime budgets in June 2026; shared budgets are what replaced them.",
      inputSchema: {
        adAccountId: adAccountIdArg,
        limit: limitArg,
        offset: offsetArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ adAccountId, limit, offset, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        return summarizeResponse(
          await client.post("/shared-budgets/query", {
            adAccountId: account,
            body: queryBody(limit, offset),
          }),
        );
      }),
  );

  if (!allowWrites) return;

  /**
   * Destructive by the template's own definition: replacing a policy is
   * destructive even though nothing is deleted. This overwrites a spend ceiling
   * with no undo, and every campaign drawing on the pool is affected at once.
   */
  server.registerTool(
    "apple_ads_update_budget",
    {
      title: "Apple Ads: Update Shared Budget",
      description:
        "Change a shared budget's amount or name. AFFECTS EVERY CAMPAIGN drawing on it, at once, " +
        "with no undo — raising it raises what Apple may spend across all of them. There is no " +
        "record of the previous value once this returns, so read it first with " +
        "apple_ads_list_budgets.",
      inputSchema: {
        budgetId: entityIdArg,
        amount: budgetArg
          .optional()
          .describe("New budget amount in MAJOR currency units, shared across its campaigns."),
        name: z.string().min(1).optional().describe("New budget name."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (args) =>
      wrap(async () => {
        assertBudget(config, args.amount);
        // The PUT itself takes no ad-account context, but the currency still has
        // to be the org's — and the org is reachable through any of its accounts.
        const currency =
          args.amount !== undefined
            ? await resolveCurrency(await resolveAccount(args.adAccountId))
            : undefined;

        const body = {
          ...(args.name ? { name: args.name } : {}),
          ...(args.amount !== undefined ? { value: toMoney(args.amount, currency) } : {}),
        };
        if (Object.keys(body).length === 0) {
          return { changed: false, note: "Nothing to change — no updatable field was passed." };
        }

        // Shared-budget mutations take no ad-account context upstream: a shared
        // budget spans accounts, so scoping it to one would be wrong.
        return { budget: resultOf(await client.put(`/shared-budgets/${args.budgetId}`, { body })) };
      }),
  );
};
