import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import { PreconditionError } from "#/client/errors";
import { REPORT_PATHS, summarizeReport, type ReportLevel } from "#/client/report-shape";
import { summarizeResponse } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import {
  adAccountIdArg,
  entityIdArg,
  limitArg,
  offsetArg,
  reportSavePathArg,
  savePathArg,
  wrapSaved,
} from "#/tools/util";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const dateArg = (what: string) => z.string().regex(DATE, "Dates are YYYY-MM-DD.").describe(what);

const daysAgo = (date: string, today: Date): number =>
  Math.floor((today.getTime() - new Date(`${date}T00:00:00Z`).getTime()) / 86_400_000);

/**
 * Apple's granularity windows, checked locally.
 *
 * Every one of these is a documented constraint that the API answers with an
 * opaque INVALID_PARAMETER. Checking here means a too-wide window fails
 * instantly and says which bound it broke and what to do — the same reasoning as
 * the 7-day check in mcp-x's ads analytics tool.
 */
export const assertReportWindow = (
  level: ReportLevel,
  start: string,
  end: string,
  granularity: string | undefined,
  timeZone: string,
  now: Date = new Date(),
): void => {
  if (start > end) {
    throw new PreconditionError(`start (${start}) is after end (${end}).`, { start, end });
  }

  if (level === "search_term" && timeZone === "UTC") {
    throw new PreconditionError(
      `Search term reports do not support the UTC timezone. Pass timeZone: "ORTZ" (the ad ` +
        `account's own timezone), which is the only value Apple accepts for this level.`,
      { level, timeZone },
    );
  }

  if (granularity === undefined) return;

  if (granularity === "HOURLY" && (level === "search_term" || level === "ad")) {
    throw new PreconditionError(
      `HOURLY granularity is not supported for ${level} reports. Use DAILY, or drop granularity ` +
        `entirely for totals.`,
      { level, granularity },
    );
  }

  const startAge = daysAgo(start, now);
  const endAge = daysAgo(end, now);

  if (granularity === "HOURLY" && startAge > 7) {
    throw new PreconditionError(
      `HOURLY granularity needs a start date within the last 7 days; ${start} is ${startAge} days ` +
        `ago. Use DAILY for a longer window.`,
      { granularity, start, daysAgo: startAge },
    );
  }
  if (granularity === "DAILY" && startAge > 90) {
    throw new PreconditionError(
      `DAILY granularity needs a start date within the last 90 days; ${start} is ${startAge} days ` +
        `ago. Use WEEKLY or MONTHLY for a longer window.`,
      { granularity, start, daysAgo: startAge },
    );
  }
  if (granularity === "WEEKLY") {
    if (startAge > 365) {
      throw new PreconditionError(
        `WEEKLY granularity needs a start date within the last 365 days; ${start} is ${startAge} ` +
          `days ago.`,
        { granularity, start, daysAgo: startAge },
      );
    }
    if (endAge < 14) {
      throw new PreconditionError(
        `WEEKLY granularity needs an end date at least 14 days in the past; ${end} is ${endAge} ` +
          `days ago. Apple has not finalised more recent weeks.`,
        { granularity, end, daysAgo: endAge },
      );
    }
  }
  if (granularity === "MONTHLY" && endAge < 90) {
    throw new PreconditionError(
      `MONTHLY granularity needs an end date at least 90 days in the past; ${end} is ${endAge} ` +
        `days ago.`,
      { granularity, end, daysAgo: endAge },
    );
  }
};

export const registerReportTools = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { resolveAccount } = ctx;

  /**
   * One tool for five endpoints.
   *
   * `/reports/apps/{campaigns,adgroups,keywords,searchterms,ads}/query` take a
   * byte-identical request body and differ only in the path and in which
   * metadata comes back. Five tools would spend four extra copies of a ~4 KB
   * schema — `groupBy` alone has eight enum values and `filters[].operator`
   * fourteen — to say nothing the `level` argument does not already say.
   */
  server.registerTool(
    "apple_ads_get_report",
    {
      title: "Apple Ads: Get Report",
      description:
        "The performance numbers: impressions, taps, installs, spend, and the rates between " +
        "them, for any level of the account. This is where spend and conversion live — the list " +
        "tools return configuration only. Returns TOTALS per row by default, which answers most " +
        "questions; per-period rows are opt-in and much larger. For a wide report, pass savePath " +
        "and read the file rather than raising maxRows.",
      inputSchema: {
        level: z
          .enum(["campaign", "ad_group", "keyword", "search_term", "ad"])
          .describe(
            'What each row is. "search_term" reports the real queries people typed, which is ' +
              'where wasted spend shows up; "keyword" reports what you bid on.',
          ),
        startDate: dateArg("First day of the range, YYYY-MM-DD."),
        endDate: dateArg("Last day of the range, inclusive, YYYY-MM-DD."),
        granularity: z
          .enum(["HOURLY", "DAILY", "WEEKLY", "MONTHLY"])
          .optional()
          .describe(
            "Omit for totals over the whole range — the default, and much smaller. Apple's " +
              "windows: HOURLY needs a start within 7 days (and is unavailable for search_term " +
              "and ad), DAILY within 90 days, WEEKLY within 365 days with an end 14+ days old, " +
              "MONTHLY with an end 90+ days old.",
          ),
        timeZone: z
          .enum(["ORTZ", "UTC"])
          .default("ORTZ")
          .describe(
            "ORTZ is the ad account's own timezone and is required for search_term reports.",
          ),
        campaignId: entityIdArg.optional().describe("Restrict the report to one campaign."),
        adGroupId: entityIdArg.optional().describe("Restrict the report to one ad group."),
        includeGranular: z
          .boolean()
          .default(false)
          .describe(
            "Include the per-period rows as well as the totals. Off by default because this is " +
              "the expensive part: a 90-day DAILY report over 200 keywords is ~18,000 metric " +
              "objects. Requires granularity to be set to mean anything.",
          ),
        fullMetadata: z
          .boolean()
          .default(false)
          .describe(
            "Return every metadata field per row instead of the identifying subset. Needed for " +
              "the targeting projection; costs a lot of tokens on a wide report.",
          ),
        maxRows: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(500)
          .describe("Cap on rows INLINED in the response. Never trims a file written to savePath."),
        limit: limitArg.describe("Rows to request from Apple (1-1000)."),
        offset: offsetArg,
        adAccountId: adAccountIdArg,
        savePath: reportSavePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const level = args.level as ReportLevel;
      // Local, before the request: a bad window then fails instantly with the
      // fix in hand rather than as an opaque INVALID_PARAMETER.
      assertReportWindow(level, args.startDate, args.endDate, args.granularity, args.timeZone);

      const filters = [
        ...(args.campaignId !== undefined
          ? [{ field: "campaignId", operator: "EQUALS", value: args.campaignId }]
          : []),
        ...(args.adGroupId !== undefined
          ? [{ field: "adGroupId", operator: "EQUALS", value: args.adGroupId }]
          : []),
      ];

      let raw: unknown;
      return wrapSaved(
        args.savePath,
        async () => {
          const account = await resolveAccount(args.adAccountId);
          raw = await client.post(REPORT_PATHS[level], {
            adAccountId: account,
            body: {
              pagination: { offset: args.offset, pageSize: args.limit },
              ...(filters.length > 0 ? { filters } : {}),
              timeRange: {
                start: args.startDate,
                end: args.endDate,
                timeZone: args.timeZone,
                ...(args.granularity ? { granularity: args.granularity } : {}),
              },
              options: { includeRows: ["GRAND_TOTAL"] },
            },
          });
          return summarizeReport(raw, {
            level,
            includeGranular: args.includeGranular,
            fullMetadata: args.fullMetadata,
            maxRows: args.maxRows,
          });
        },
        // The saved file is Apple's full response, never the trimmed copy —
        // which is the whole reason savePath beats raising maxRows.
        () => raw,
      );
    },
  );

  server.registerTool(
    "apple_ads_get_impression_share",
    {
      title: "Apple Ads: Get Impression Share",
      description:
        "How often your app appeared for a search term relative to how often it could have — the " +
        "measure of headroom. Use it to tell 'this keyword is exhausted' from 'this keyword is " +
        "underfunded'. Separate from apple_ads_get_report because it needs an app, not a campaign.",
      inputSchema: {
        adamIds: z
          .array(z.number().int().positive())
          .min(1)
          .describe("App Store app ids to report on — yours, and optionally competitors'."),
        startDate: dateArg("First day of the range, YYYY-MM-DD."),
        endDate: dateArg("Last day of the range, inclusive, YYYY-MM-DD."),
        countries: z
          .array(z.string().length(2))
          .optional()
          .describe("ISO 3166-1 alpha-2 country codes to restrict to."),
        limit: limitArg,
        offset: offsetArg,
        adAccountId: adAccountIdArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      wrapSaved(args.savePath, async () => {
        const account = await resolveAccount(args.adAccountId);
        return summarizeResponse(
          await client.post("/insights/apps/impression-share/query", {
            adAccountId: account,
            body: {
              pagination: { offset: args.offset, pageSize: args.limit },
              filters: [
                { field: "adamId", operator: "IN", value: args.adamIds },
                ...(args.countries
                  ? [{ field: "countryOrRegion", operator: "IN", value: args.countries }]
                  : []),
              ],
              timeRange: { start: args.startDate, end: args.endDate },
            },
          }),
        );
      }),
  );

  server.registerTool(
    "apple_ads_get_search_term_popularity",
    {
      title: "Apple Ads: Get Search Term Popularity",
      description:
        "The most-searched terms on the App Store, ranked, per country and genre — Apple's own " +
        "demand data (terms with 500+ searches). The discovery side of keyword research: run it " +
        "for your app's genre and market to see what people actually type, then pair with " +
        "apple_ads_suggest_keywords. MONTHLY refreshes on the 5th; WEEKLY_SUN_SAT on Mondays.",
      inputSchema: {
        startDate: dateArg("First day of the range, YYYY-MM-DD. For MONTHLY, the 1st of a month."),
        endDate: dateArg(
          "Last day of the range, YYYY-MM-DD. For MONTHLY, the last day of a month.",
        ),
        granularity: z
          .enum(["MONTHLY", "WEEKLY_SUN_SAT"])
          .default("MONTHLY")
          .describe("MONTHLY is a calendar-month snapshot; WEEKLY_SUN_SAT a Sunday-Saturday week."),
        countries: z
          .array(z.string().length(2))
          .optional()
          .describe('ISO 3166-1 alpha-2 country codes, e.g. ["FR"]. Strongly recommended.'),
        // Apple's own closed list, returned in the 400 when a value is wrong.
        // Note there is no NAVIGATION or DEVELOPER_TOOLS: a hiking-maps app
        // ranks under TRAVEL or SPORTS, a developer tool under
        // PRODUCTIVITY_UTILITIES.
        genre: z
          .enum([
            "BUSINESS",
            "EDUCATION",
            "ENTERTAINMENT",
            "FINANCE",
            "FOOD_DRINK",
            "GAMES",
            "HEALTH_FITNESS",
            "LIFESTYLE",
            "NEW_PUBLICATION",
            "PHOTO_VIDEO",
            "PRODUCTIVITY_UTILITIES",
            "SHOPPING",
            "SOCIAL_NETWORKING",
            "SPORTS",
            "TRAVEL",
          ])
          .optional()
          .describe(
            "App Store genre to rank within. Apple's list is coarser than the store's " +
              "categories: no Navigation (use TRAVEL or SPORTS), no Developer Tools (use " +
              "PRODUCTIVITY_UTILITIES).",
          ),
        terms: z
          .array(z.string().min(1))
          .optional()
          .describe("Restrict to these search terms, to check demand for a candidate list."),
        limit: limitArg,
        offset: offsetArg,
        adAccountId: adAccountIdArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      wrapSaved(args.savePath, async () => {
        const account = await resolveAccount(args.adAccountId);
        const filters = [
          ...(args.countries
            ? [{ field: "countryOrRegion", operator: "IN", value: args.countries }]
            : []),
          ...(args.genre ? [{ field: "genre", operator: "EQUALS", value: [args.genre] }] : []),
          ...(args.terms ? [{ field: "searchTerm", operator: "IN", value: args.terms }] : []),
        ];
        return summarizeResponse(
          await client.post("/insights/apps/search-term-popularity/query", {
            adAccountId: account,
            body: {
              pagination: { offset: args.offset, pageSize: args.limit },
              ...(filters.length > 0 ? { filters } : {}),
              // timeZone is fixed to UTC upstream and not configurable.
              timeRange: {
                start: args.startDate,
                end: args.endDate,
                granularity: args.granularity,
              },
            },
          }),
        );
      }),
  );
};
