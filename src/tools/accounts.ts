import type { McpServer } from "@modelcontextprotocol/server";

import type { AppleAdsClient } from "#/client/appleads";
import { aclAccountsOf, resultOf } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { savePathArg, wrapSaved } from "#/tools/util";

export const registerAccountTools = (
  server: McpServer,
  client: AppleAdsClient,
  _ctx: ToolContext,
): void => {
  server.registerTool(
    "apple_ads_list_accounts",
    {
      title: "Apple Ads: List Ad Accounts",
      description:
        "List the ad accounts this API key can reach, with the roles it holds on each. This is " +
        "the bootstrap call: every other tool needs an ad account, and the `id` here is what to " +
        "pass as `adAccountId` or set as APPLE_ADS_AD_ACCOUNT_ID. Also returns the API identity " +
        "itself. Costs two requests.",
      inputSchema: { savePath: savePathArg },
      annotations: { readOnlyHint: true },
    },
    async ({ savePath }) =>
      wrapSaved(savePath, async () => {
        // `/acls` and `/me` are the only two calls that take no ad-account
        // context header — necessarily, since they are how you learn which
        // accounts exist. Everything else would be circular.
        const [acls, me] = await Promise.all([client.get("/acls"), client.get("/me")]);
        const accounts = aclAccountsOf(acls);
        return {
          accounts,
          count: accounts.length,
          identity: resultOf(me),
          ...(accounts.length === 0
            ? {
                note:
                  "No ad account is reachable. The API user exists but has not been granted a " +
                  "role on any ad account — fix that in Account Settings -> User Management.",
              }
            : {}),
        };
      }),
  );
};
