import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import { resultOf, summarizeResponse, toMoney } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import {
  activateArg,
  adAccountIdArg,
  adamIdArg,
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

/** The paged query body every Apple Ads `/query` endpoint takes. */
export const queryBody = (limit: number, offset: number, filters?: unknown[]): unknown => ({
  pagination: { offset, pageSize: limit },
  ...(filters && filters.length > 0 ? { filters } : {}),
});

export const registerCampaignTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { allowWrites, config, resolveAccount, resolveCurrency } = ctx;

  server.registerTool(
    "apple_ads_list_campaigns",
    {
      title: "Apple Ads: List Campaigns",
      description:
        "List campaigns in an ad account, with their status, daily budget and the app each " +
        "promotes. Returns the identifying fields, not the full targeting projection — use " +
        "apple_ads_get_campaign for one campaign in full. Spend and performance are NOT here: " +
        "those come from apple_ads_get_report.",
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
          await client.post("/campaigns/query", {
            adAccountId: account,
            body: queryBody(limit, offset),
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_get_campaign",
    {
      title: "Apple Ads: Get Campaign",
      description:
        "Get one campaign in full, including its targeting, budget and bid strategy. Use this " +
        "before updating one, so the change is made against what is actually configured.",
      inputSchema: { campaignId: entityIdArg, adAccountId: adAccountIdArg, savePath: savePathArg },
      annotations: { readOnlyHint: true },
    },
    async ({ campaignId, adAccountId, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        return resultOf(await client.get(`/campaigns/${campaignId}`, { adAccountId: account }));
      }),
  );

  if (!allowWrites) return;

  server.registerTool(
    "apple_ads_create_campaign",
    {
      title: "Apple Ads: Create Campaign",
      description:
        "Create a campaign promoting an App Store app. SPENDS REAL MONEY once activated: a " +
        "campaign with a daily budget begins buying impressions the moment its status is ENABLED. " +
        "Created PAUSED by default — set activate: true only when you intend spending to start as " +
        "this call returns. A campaign is a budget and a country set; the keywords and bids live " +
        "in its ad groups, so expect to call apple_ads_create_ad_group next.",
      inputSchema: {
        name: z.string().min(1).describe("Campaign name, unique within the ad account."),
        adamId: adamIdArg,
        dailyBudget: budgetArg.describe(
          "Daily budget in MAJOR currency units — 50 means 50.00. This is the ceiling Apple may " +
            "spend per day once the campaign is ENABLED.",
        ),
        countries: z
          .array(z.string().length(2))
          .min(1)
          .describe('ISO 3166-1 alpha-2 country codes to run in, e.g. ["US","FR"].'),
        supplySources: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Where ads may appear, e.g. ["APPSTORE_SEARCH_RESULTS"]. Omit for Apple\'s default. ' +
              "Other values include APPSTORE_SEARCH_TAB, APPSTORE_TODAY_TAB and " +
              "APPSTORE_PRODUCT_PAGES_WHILE_BROWSING.",
          ),
        billingEvent: z
          .enum(["TAPS", "IMPRESSIONS", "INSTALLS"])
          .default("TAPS")
          .describe("What Apple bills for. TAPS is the usual choice for App Store search ads."),
        activate: activateArg,
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      wrap(async () => {
        // Local, before anything is sent: a mistyped budget then costs nothing
        // at all rather than being corrected after the money is committed.
        assertBudget(config, args.dailyBudget);
        const account = await resolveAccount(args.adAccountId);
        const currency = await resolveCurrency(account);

        const created = await client.post("/campaigns", {
          adAccountId: account,
          body: {
            adAccountId: Number(account),
            name: args.name,
            billingEvent: args.billingEvent,
            promotedObjectType: "APPSTORE_APP",
            promotedObjectId: String(args.adamId),
            status: args.activate ? "ENABLED" : "PAUSED",
            dailyBudget: { value: toMoney(args.dailyBudget, currency) },
            // Required, though the SDK types say optional: without a goal the
            // API answers MISSING_REQUIRED_ATTRIBUTE. TAP matches TAPS billing
            // and manual CPT bidding.
            bidStrategy: { bidStrategyType: "MANUAL_CPT", bidStrategyGoal: "TAP" },
            targeting: {
              countryOrRegion: { include: args.countries },
              // Both required, exactly one placement each. Search results is
              // the only placement keywords apply to, so it is the only one
              // this tool creates; the others are reachable via apple_ads_request.
              supplySource: { include: ["APPSTORE"] },
              supplyPlacement: { include: ["APPSTORE_SEARCH_RESULTS"] },
            },
          },
        });

        return {
          campaign: resultOf(created),
          note: args.activate
            ? "Created ENABLED — this campaign is live and spending now."
            : "Created PAUSED, so it is spending nothing. Add an ad group and keywords, then " +
              "activate it with apple_ads_set_entity_status.",
        };
      }),
  );

  server.registerTool(
    "apple_ads_update_campaign",
    {
      title: "Apple Ads: Update Campaign",
      description:
        "Change a campaign's name, daily budget or country set. AFFECTS LIVE SPENDING: raising " +
        "the daily budget raises what Apple may spend today. Only the fields you pass are " +
        "changed. To pause or resume, use apple_ads_set_entity_status instead.",
      inputSchema: {
        campaignId: entityIdArg,
        name: z.string().min(1).optional().describe("New campaign name."),
        dailyBudget: budgetArg
          .optional()
          .describe(
            "New daily budget in MAJOR currency units. Raising this raises what Apple may spend " +
              "per day, immediately.",
          ),
        countries: z
          .array(z.string().length(2))
          .min(1)
          .optional()
          .describe("Replacement country list (ISO 3166-1 alpha-2). Replaces, does not merge."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      wrap(async () => {
        assertBudget(config, args.dailyBudget);
        const account = await resolveAccount(args.adAccountId);

        const body = {
          ...(args.name ? { name: args.name } : {}),
          ...(args.dailyBudget !== undefined
            ? { dailyBudget: { value: toMoney(args.dailyBudget, await resolveCurrency(account)) } }
            : {}),
          ...(args.countries
            ? { targeting: { countryOrRegion: { include: args.countries } } }
            : {}),
        };
        if (Object.keys(body).length === 0) {
          return { changed: false, note: "Nothing to change — no updatable field was passed." };
        }

        return {
          campaign: resultOf(
            await client.put(`/campaigns/${args.campaignId}`, {
              adAccountId: account,
              body,
            }),
          ),
        };
      }),
  );

  server.registerTool(
    "apple_ads_delete_campaign",
    {
      title: "Apple Ads: Delete Campaign",
      description:
        "Permanently delete a campaign and everything under it. IRREVERSIBLE: Apple keeps no " +
        "undo and the id is not reused, so its whole reporting history goes with it. Prefer " +
        "apple_ads_set_entity_status with status PAUSED, which stops spending and keeps the " +
        "history and the learnings.",
      inputSchema: { campaignId: entityIdArg, adAccountId: adAccountIdArg, confirm: confirmArg },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ campaignId, adAccountId }) =>
      wrap(async () => {
        const account = await resolveAccount(adAccountId);
        await client.del(`/campaigns/${campaignId}`, { adAccountId: account });
        return { deleted: campaignId, note: "Deleted. This cannot be undone." };
      }),
  );

  /**
   * One tool for four entity types rather than eight pause/resume tools.
   *
   * Pausing is the single most valuable write on a money-spending API — it is
   * what "stop the bleeding" means — and it should be one obvious name that an
   * agent finds on the first try, not a name it has to assemble per entity.
   */
  server.registerTool(
    "apple_ads_set_entity_status",
    {
      title: "Apple Ads: Set Entity Status",
      description:
        "Pause or resume a campaign, ad group, keyword or ad. PAUSED stops spending immediately " +
        "while keeping the entity, its history and its learnings — this is what you want instead " +
        "of deleting. ENABLED resumes spending immediately.",
      inputSchema: {
        entity: z
          .enum(["campaign", "ad_group", "keyword", "ad"])
          .describe("Which kind of entity `id` refers to."),
        id: entityIdArg,
        status: z
          .enum(["ENABLED", "PAUSED"])
          .describe("PAUSED stops spending now; ENABLED starts it now."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ entity, id, status, adAccountId }) =>
      wrap(async () => {
        const account = await resolveAccount(adAccountId);
        const path = {
          campaign: `/campaigns/${id}`,
          ad_group: `/adgroups/${id}`,
          keyword: `/keywords/${id}`,
          ad: `/ads/${id}`,
        }[entity];

        const updated = await client.put(path, { adAccountId: account, body: { status } });
        return {
          entity,
          id,
          status,
          result: resultOf(updated),
          note:
            status === "PAUSED"
              ? "Paused. It is spending nothing now; its history is kept."
              : "Enabled. It is live and spending now.",
        };
      }),
  );
};
