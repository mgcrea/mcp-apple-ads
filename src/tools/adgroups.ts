import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import { resultOf, summarizeResponse, toMoney } from "#/client/shape";
import { queryBody } from "#/tools/campaigns";
import type { ToolContext } from "#/tools/index";
import {
  activateArg,
  adAccountIdArg,
  assertBid,
  budgetArg,
  confirmArg,
  entityIdArg,
  limitArg,
  offsetArg,
  savePathArg,
  wrap,
  wrapSaved,
} from "#/tools/util";

export const registerAdGroupTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { allowWrites, config, resolveAccount, resolveCurrency } = ctx;

  server.registerTool(
    "apple_ads_list_ad_groups",
    {
      title: "Apple Ads: List Ad Groups",
      description:
        "List ad groups, optionally filtered to one campaign. An ad group holds the keywords, " +
        "the default bid and the audience refinement; the budget lives on its campaign. Spend " +
        "and performance come from apple_ads_get_report, not from here.",
      inputSchema: {
        campaignId: entityIdArg.optional().describe("Only ad groups in this campaign."),
        adAccountId: adAccountIdArg,
        limit: limitArg,
        offset: offsetArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ campaignId, adAccountId, limit, offset, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        const filters =
          campaignId === undefined
            ? undefined
            : [{ field: "campaignId", operator: "EQUALS", value: campaignId }];
        return summarizeResponse(
          await client.post("/adgroups/query", {
            adAccountId: account,
            body: queryBody(limit, offset, filters),
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_get_ad_group",
    {
      title: "Apple Ads: Get Ad Group",
      description: "Get one ad group in full, including its bid, pricing model and targeting.",
      inputSchema: { adGroupId: entityIdArg, adAccountId: adAccountIdArg, savePath: savePathArg },
      annotations: { readOnlyHint: true },
    },
    async ({ adGroupId, adAccountId, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        return resultOf(await client.get(`/adgroups/${adGroupId}`, { adAccountId: account }));
      }),
  );

  if (!allowWrites) return;

  server.registerTool(
    "apple_ads_create_ad_group",
    {
      title: "Apple Ads: Create Ad Group",
      description:
        "Create an ad group inside a campaign. SPENDS REAL MONEY once activated, within its " +
        "campaign's daily budget. Created PAUSED by default. The default bid set here is what " +
        "each keyword pays unless the keyword overrides it.",
      inputSchema: {
        name: z.string().min(1).describe("Ad group name, unique within the campaign."),
        campaignId: entityIdArg.describe("The campaign this ad group belongs to."),
        defaultBid: budgetArg.describe(
          "Default bid per tap, in MAJOR currency units — 1.5 means 1.50. Keywords inherit this " +
            "unless they set their own.",
        ),
        pricingModel: z
          .enum(["CPA", "CPC", "CPM", "CPT"])
          .default("CPT")
          .describe("How bidding is priced. CPT (cost per tap) is the usual App Store choice."),
        activate: activateArg,
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      wrap(async () => {
        assertBid(config, args.defaultBid);
        const account = await resolveAccount(args.adAccountId);
        const currency = await resolveCurrency(account);

        const created = await client.post("/adgroups", {
          adAccountId: account,
          body: {
            name: args.name,
            campaignId: args.campaignId,
            pricingModel: args.pricingModel,
            status: args.activate ? "ENABLED" : "PAUSED",
            // Required on an ad group (a campaign defaults it; an ad group
            // answers MISSING_REQUIRED_ATTRIBUTE). "Now" — PAUSED status is
            // what actually holds spending back, not the start time.
            startTime: new Date().toISOString(),
            bidStrategy: {
              bidStrategyType: "MANUAL_CPT",
              bidStrategyGoal: "TAP",
              bid: toMoney(args.defaultBid, currency),
            },
          },
        });

        return {
          adGroup: resultOf(created),
          note: args.activate
            ? "Created ENABLED — this ad group is live and spending now."
            : "Created PAUSED, so it is spending nothing. Add keywords with " +
              "apple_ads_create_keywords, then activate it with apple_ads_set_entity_status.",
        };
      }),
  );

  server.registerTool(
    "apple_ads_update_ad_group",
    {
      title: "Apple Ads: Update Ad Group",
      description:
        "Change an ad group's name or default bid. AFFECTS LIVE SPENDING: a higher default bid " +
        "raises what every keyword inheriting it pays per tap. Only the fields you pass change. " +
        "To pause or resume, use apple_ads_set_entity_status.",
      inputSchema: {
        adGroupId: entityIdArg,
        name: z.string().min(1).optional().describe("New ad group name."),
        defaultBid: budgetArg.optional().describe("New default bid per tap, in MAJOR units."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      wrap(async () => {
        assertBid(config, args.defaultBid);
        const account = await resolveAccount(args.adAccountId);

        const body = {
          ...(args.name ? { name: args.name } : {}),
          ...(args.defaultBid !== undefined
            ? {
                bidStrategy: {
                  bidStrategyType: "MANUAL_CPT",
                  bidStrategyGoal: "TAP",
                  bid: toMoney(args.defaultBid, await resolveCurrency(account)),
                },
              }
            : {}),
        };
        if (Object.keys(body).length === 0) {
          return { changed: false, note: "Nothing to change — no updatable field was passed." };
        }

        return {
          adGroup: resultOf(
            await client.put(`/adgroups/${args.adGroupId}`, { adAccountId: account, body }),
          ),
        };
      }),
  );

  server.registerTool(
    "apple_ads_delete_ad_group",
    {
      title: "Apple Ads: Delete Ad Group",
      description:
        "Permanently delete an ad group and its keywords. IRREVERSIBLE: Apple keeps no undo and " +
        "the reporting history goes with it. Prefer apple_ads_set_entity_status with PAUSED, " +
        "which stops spending and keeps both.",
      inputSchema: { adGroupId: entityIdArg, adAccountId: adAccountIdArg, confirm: confirmArg },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ adGroupId, adAccountId }) =>
      wrap(async () => {
        const account = await resolveAccount(adAccountId);
        await client.del(`/adgroups/${adGroupId}`, { adAccountId: account });
        return { deleted: adGroupId, note: "Deleted. This cannot be undone." };
      }),
  );
};
