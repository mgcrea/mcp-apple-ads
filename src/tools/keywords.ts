import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import { bulkItemsOf, summarizeResponse, toMoney } from "#/client/shape";
import { queryBody } from "#/tools/campaigns";
import type { ToolContext } from "#/tools/index";
import {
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

const matchTypeArg = z
  .enum(["EXACT", "BROAD", "PHRASE", "CATEGORY"])
  .default("EXACT")
  .describe(
    "EXACT matches the term and close variants; BROAD matches related searches and spends " +
      "widest; PHRASE matches the term within a longer query. Start EXACT when budget matters.",
  );

/** Delete one id at a time, because Apple offers no bulk delete. */
const deleteEach = async (
  client: AppleAdsClient,
  base: string,
  ids: number[],
  adAccountId: string,
): Promise<{ deleted: number[]; failed: { id: number; error: string }[] }> => {
  const deleted: number[] = [];
  const failed: { id: number; error: string }[] = [];
  for (const id of ids) {
    try {
      await client.del(`${base}/${id}`, { adAccountId });
      deleted.push(id);
    } catch (err) {
      // One failure must not hide the successes: a partial delete that reports
      // only "error" leaves the caller unable to tell what is still there.
      failed.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { deleted, failed };
};

export const registerKeywordTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { allowWrites, config, resolveAccount, resolveCurrency } = ctx;

  server.registerTool(
    "apple_ads_list_keywords",
    {
      title: "Apple Ads: List Keywords",
      description:
        "List targeting keywords, optionally filtered to one ad group, with their match type, " +
        "bid and status. What each keyword actually cost and returned comes from " +
        'apple_ads_get_report at level "keyword", not from here.',
      inputSchema: {
        adGroupId: entityIdArg.optional().describe("Only keywords in this ad group."),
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
          await client.post("/keywords/query", {
            adAccountId: account,
            body: queryBody(limit, offset, filters),
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_list_negative_keywords",
    {
      title: "Apple Ads: List Negative Keywords",
      description:
        "List negative keywords — terms that must NOT trigger the ad. These are how wasted spend " +
        "on irrelevant searches is stopped without narrowing the positive targeting.",
      inputSchema: {
        adGroupId: entityIdArg.optional().describe("Only negative keywords in this ad group."),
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
          await client.post("/negative-keywords/query", {
            adAccountId: account,
            body: queryBody(limit, offset, filters),
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_suggest_keywords",
    {
      title: "Apple Ads: Suggest Keywords",
      description:
        "Ask Apple for keyword suggestions for an app or a seed term. The research tool: use it " +
        'before creating keywords, and pair it with apple_ads_get_report at level "search_term" ' +
        "to see which real searches already reach you.",
      inputSchema: {
        adamId: entityIdArg.describe("The App Store app id to suggest keywords for."),
        adAccountId: adAccountIdArg,
        limit: limitArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async ({ adamId, adAccountId, limit, savePath }) =>
      wrapSaved(savePath, async () => {
        const account = await resolveAccount(adAccountId);
        // The recommendations family takes filter conditions, not top-level
        // fields, and promotedObjectId/promotedObjectType are REQUIRED. Values
        // are always string arrays, even for one value — found by a 400 that
        // said "Filters are required and cannot be empty".
        return summarizeResponse(
          await client.post("/suggestions/keywords/query", {
            adAccountId: account,
            body: {
              pagination: { offset: 0, pageSize: limit },
              filters: [
                { field: "promotedObjectId", operator: "EQUALS", value: [String(adamId)] },
                { field: "promotedObjectType", operator: "EQUALS", value: ["APPSTORE_APP"] },
              ],
            },
          }),
        );
      }),
  );

  if (!allowWrites) return;

  server.registerTool(
    "apple_ads_create_keywords",
    {
      title: "Apple Ads: Create Keywords",
      description:
        "Add targeting keywords to an ad group, in bulk. SPENDS REAL MONEY: each keyword starts " +
        "bidding as soon as it and its ad group are ENABLED. Keywords are created ENABLED by " +
        "Apple — pause the ad group first if you want to stage them. Check for duplicates with " +
        "apple_ads_list_keywords: Apple rejects the whole batch if one already exists.",
      inputSchema: {
        adGroupId: entityIdArg.describe("The ad group to add these keywords to."),
        keywords: z
          .array(
            z.object({
              text: z.string().min(1).describe("The search term to bid on."),
              matchType: matchTypeArg,
              bid: budgetArg
                .optional()
                .describe("Bid per tap in MAJOR units. Omit to inherit the ad group default."),
            }),
          )
          .min(1)
          .max(1000)
          .describe("The keywords to create. Apple accepts up to 1000 per call."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      wrap(async () => {
        // Per keyword, before anything is sent — so one bad bid in a batch of
        // 500 costs nothing rather than being discovered in the invoice.
        for (const kw of args.keywords) assertBid(config, kw.bid);
        const account = await resolveAccount(args.adAccountId);
        const currency = args.keywords.some((kw) => kw.bid !== undefined)
          ? await resolveCurrency(account)
          : undefined;

        // Apple's bulk envelope: one {correlationId, data} per item, not a bare
        // array (that answers "Invalid or missing value for field [null]").
        const created = await client.post("/keywords/bulk-create", {
          adAccountId: account,
          body: {
            items: args.keywords.map((kw, i) => ({
              correlationId: i + 1,
              data: {
                adGroupId: args.adGroupId,
                text: kw.text,
                matchType: kw.matchType,
                ...(kw.bid !== undefined ? { bid: toMoney(kw.bid, currency) } : {}),
              },
            })),
          },
        });

        const { succeeded, failed } = bulkItemsOf(created);
        return {
          created: succeeded,
          count: succeeded.length,
          ...(failed.length > 0 ? { failed } : {}),
          note:
            "Keywords are created ENABLED. They begin bidding as soon as their ad group and " +
            "campaign are also ENABLED.",
        };
      }),
  );

  server.registerTool(
    "apple_ads_update_keywords",
    {
      title: "Apple Ads: Update Keywords",
      description:
        "Change the bid or status of existing keywords, in bulk. AFFECTS LIVE SPENDING " +
        "immediately: a raised bid costs more per tap from the next auction. Ids come from " +
        "apple_ads_list_keywords.",
      inputSchema: {
        updates: z
          .array(
            z.object({
              id: entityIdArg,
              bid: budgetArg.optional().describe("New bid per tap, in MAJOR units."),
              status: z.enum(["ENABLED", "PAUSED"]).optional().describe("New status."),
            }),
          )
          .min(1)
          .max(1000)
          .describe(
            "The keyword changes to apply. Each entry needs the keyword id and its ad group.",
          ),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) =>
      wrap(async () => {
        for (const u of args.updates) assertBid(config, u.bid);
        const account = await resolveAccount(args.adAccountId);
        const currency = args.updates.some((u) => u.bid !== undefined)
          ? await resolveCurrency(account)
          : undefined;

        const updated = await client.post("/keywords/bulk-update", {
          adAccountId: account,
          body: {
            items: args.updates.map((u, i) => ({
              correlationId: i + 1,
              data: {
                id: u.id,
                ...(u.bid !== undefined ? { bid: toMoney(u.bid, currency) } : {}),
                ...(u.status ? { status: u.status } : {}),
              },
            })),
          },
        });

        const { succeeded, failed } = bulkItemsOf(updated);
        return {
          updated: succeeded,
          count: succeeded.length,
          ...(failed.length > 0 ? { failed } : {}),
        };
      }),
  );

  server.registerTool(
    "apple_ads_delete_keywords",
    {
      title: "Apple Ads: Delete Keywords",
      description:
        "Permanently delete keywords. IRREVERSIBLE, and their reporting history goes with them. " +
        "Prefer apple_ads_update_keywords with status PAUSED, which stops the spending and keeps " +
        "the record of what the keyword did. Apple has no bulk delete, so this issues one request " +
        "per id and reports each outcome.",
      inputSchema: {
        keywordIds: z.array(entityIdArg).min(1).max(200).describe("Keyword ids to delete."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ keywordIds, adAccountId }) =>
      wrap(async () => {
        const account = await resolveAccount(adAccountId);
        const outcome = await deleteEach(client, "/keywords", keywordIds, account);
        return { ...outcome, requested: keywordIds.length };
      }),
  );

  server.registerTool(
    "apple_ads_create_negative_keywords",
    {
      title: "Apple Ads: Create Negative Keywords",
      description:
        "Add negative keywords to an ad group, so those searches stop triggering the ad. This " +
        "REDUCES spending rather than causing it, and is the usual fix when " +
        'apple_ads_get_report at level "search_term" shows budget going to irrelevant queries.',
      inputSchema: {
        adGroupId: entityIdArg.describe("The ad group to add these negative keywords to."),
        keywords: z
          .array(
            z.object({
              text: z.string().min(1).describe("The search term to exclude."),
              matchType: z
                .enum(["EXACT", "BROAD", "PHRASE"])
                .default("EXACT")
                .describe("EXACT blocks just this term; BROAD blocks related searches too."),
            }),
          )
          .min(1)
          .max(1000)
          .describe("The terms to exclude. Apple accepts up to 1000 per call."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      wrap(async () => {
        const account = await resolveAccount(args.adAccountId);
        const created = await client.post("/negative-keywords/bulk-create", {
          adAccountId: account,
          body: {
            items: args.keywords.map((kw, i) => ({
              correlationId: i + 1,
              data: { adGroupId: args.adGroupId, text: kw.text, matchType: kw.matchType },
            })),
          },
        });
        const { succeeded, failed } = bulkItemsOf(created);
        return {
          created: succeeded,
          count: succeeded.length,
          ...(failed.length > 0 ? { failed } : {}),
        };
      }),
  );

  server.registerTool(
    "apple_ads_delete_negative_keywords",
    {
      title: "Apple Ads: Delete Negative Keywords",
      description:
        "Remove negative keywords, so those searches can trigger the ad again. This can INCREASE " +
        "spending. Irreversible in the sense that the exclusion is gone; recreate it to restore.",
      inputSchema: {
        keywordIds: z
          .array(entityIdArg)
          .min(1)
          .max(200)
          .describe("Negative keyword ids to remove."),
        adAccountId: adAccountIdArg,
        confirm: confirmArg,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ keywordIds, adAccountId }) =>
      wrap(async () => {
        const account = await resolveAccount(adAccountId);
        const outcome = await deleteEach(client, "/negative-keywords", keywordIds, account);
        return {
          ...outcome,
          requested: keywordIds.length,
          note: "Removing an exclusion lets those searches trigger the ad again, which can raise spend.",
        };
      }),
  );
};
