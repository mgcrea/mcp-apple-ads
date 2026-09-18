import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import { resultOf, summarizeResponse } from "#/client/shape";
import { queryBody } from "#/tools/campaigns";
import type { ToolContext } from "#/tools/index";
import {
  activateArg,
  adAccountIdArg,
  confirmArg,
  entityIdArg,
  limitArg,
  offsetArg,
  savePathArg,
  wrap,
  wrapSaved,
} from "#/tools/util";

export const registerAdTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { allowWrites, resolveAccount } = ctx;

  server.registerTool(
    "apple_ads_list_ads",
    {
      title: "Apple Ads: List Ads",
      description:
        "List the ads in an ad account, optionally filtered to one ad group. An ad pairs a " +
        "creative with an ad group; what it cost and returned comes from apple_ads_get_report at " +
        'level "ad".',
      inputSchema: {
        adGroupId: entityIdArg.optional().describe("Only ads in this ad group."),
        adAccountId: adAccountIdArg,
        limit: limitArg,
        offset: offsetArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ adGroupId, adAccountId, limit, offset, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        const filters =
          adGroupId === undefined
            ? undefined
            : [{ field: "adGroupId", operator: "EQUALS", value: adGroupId }];
        return summarizeResponse(
          await client.post("/ads/query", {
            adAccountId: account,
            body: queryBody(limit, offset, filters),
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_list_creatives",
    {
      title: "Apple Ads: List Creatives",
      description:
        "List the creatives available to use in ads. A creative is what the ad actually shows — " +
        "usually a custom product page or the default App Store listing. Authoring creatives and " +
        "uploading assets is not wrapped here; reach those through apple_ads_request.",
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
          await client.post("/creatives/query", {
            adAccountId: account,
            body: queryBody(limit, offset),
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_list_product_pages",
    {
      title: "Apple Ads: List Product Pages",
      description:
        "List the custom product pages available as ad destinations. These are the SAME pages " +
        "configured in App Store Connect — app_store_connect_list_versions and the screenshot " +
        "tools manage their content; this only lists them for targeting.",
      inputSchema: {
        adamId: entityIdArg.optional().describe("Only product pages for this App Store app id."),
        adAccountId: adAccountIdArg,
        limit: limitArg,
        offset: offsetArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ adamId, adAccountId, limit, offset, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        const filters =
          adamId === undefined
            ? undefined
            : [{ field: "adamId", operator: "EQUALS", value: adamId }];
        return summarizeResponse(
          await client.post("/product-pages/query", {
            adAccountId: account,
            body: queryBody(limit, offset, filters),
          }),
        );
      }),
  );

  if (!allowWrites) return;

  server.registerTool(
    "apple_ads_create_ad",
    {
      title: "Apple Ads: Create Ad",
      description:
        "Attach a creative to an ad group as an ad. SPENDS REAL MONEY once it and its ad group " +
        "are ENABLED. Created PAUSED by default. Creative ids come from apple_ads_list_creatives.",
      inputSchema: {
        name: z.string().min(1).describe("Ad name, for your own reference in reports."),
        adGroupId: entityIdArg.describe("The ad group this ad runs in."),
        creativeId: entityIdArg.describe("The creative to show — see apple_ads_list_creatives."),
        activate: activateArg,
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      wrap(async () => {
        const account = await resolveAccount(args.adAccountId);
        const created = await client.post("/ads", {
          adAccountId: account,
          body: {
            adGroupId: args.adGroupId,
            creativeId: args.creativeId,
            name: args.name,
            status: args.activate ? "ENABLED" : "PAUSED",
          },
        });
        return {
          ad: resultOf(created),
          note: args.activate
            ? "Created ENABLED — this ad is live now."
            : "Created PAUSED, so it is showing nothing. Activate it with apple_ads_set_entity_status.",
        };
      }),
  );

  server.registerTool(
    "apple_ads_delete_ad",
    {
      title: "Apple Ads: Delete Ad",
      description:
        "Permanently delete an ad. IRREVERSIBLE, and its reporting history goes with it. Prefer " +
        "apple_ads_set_entity_status with PAUSED, which stops it showing and keeps the record.",
      inputSchema: { adId: entityIdArg, adAccountId: adAccountIdArg, confirm: confirmArg },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ adId, adAccountId }) =>
      wrap(async () => {
        const account = await resolveAccount(adAccountId);
        await client.del(`/ads/${adId}`, { adAccountId: account });
        return { deleted: adId, note: "Deleted. This cannot be undone." };
      }),
  );
};
