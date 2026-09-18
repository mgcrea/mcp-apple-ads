import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import { resultOf, summarizeResponse } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { adAccountIdArg, adamIdArg, limitArg, savePathArg, wrapSaved } from "#/tools/util";

export const registerAppTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { resolveAccount } = ctx;

  server.registerTool(
    "apple_ads_search_apps",
    {
      title: "Apple Ads: Search Apps",
      description:
        "Search the App Store for an app and get its adamId, which every campaign needs. " +
        "The adamId is the SAME number as the app's `id` in App Store Connect — if the " +
        "app_store_connect MCP server is loaded, app_store_connect_list_apps gives it directly " +
        "and is both cheaper and unambiguous. Use this when it is not, or to find a competitor's app.",
      inputSchema: {
        query: z.string().min(1).describe("App name or keyword to search the App Store for."),
        adAccountId: adAccountIdArg,
        limit: limitArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, adAccountId, limit, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        return summarizeResponse(
          await client.get("/search/apps", {
            adAccountId: account,
            query: { query, limit, offset: 0 },
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_get_app",
    {
      title: "Apple Ads: Get App",
      description:
        "Get an app's advertising details by adamId — what Apple knows about it as an ad " +
        "destination, including the locales its product page supports.",
      inputSchema: { adamId: adamIdArg, adAccountId: adAccountIdArg, savePath: savePathArg },
      annotations: { readOnlyHint: true },
    },
    async ({ adamId, adAccountId, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        return resultOf(await client.get(`/apps/${adamId}`, { adAccountId: account }));
      }),
  );
};
