import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { isContextFree, type AppleAdsClient } from "#/client/appleads";
import { PreconditionError, WritesDisabledError } from "#/client/errors";
import type { ToolContext } from "#/tools/index";
import { adAccountIdArg, savePathArg, wrapSaved } from "#/tools/util";

/**
 * Reject anything that is not a plain, rooted path under the API.
 *
 * Traversal is the obvious one; the `//` check matters too, because a
 * protocol-relative path would otherwise send the bearer token to whatever host
 * followed it.
 */
export const assertSafePath = (path: string): void => {
  if (!path.startsWith("/")) {
    throw new PreconditionError(
      `path must start with "/" and is relative to the API root (e.g. "/campaigns/query"), not a ` +
        `full URL. Got: ${path}`,
      { path },
    );
  }
  if (path.startsWith("//")) {
    throw new PreconditionError(
      `path must not start with "//" — that is a protocol-relative URL, which would send your ` +
        `credentials to another host.`,
      { path },
    );
  }
  if (path.split("?")[0]!.split("/").includes("..")) {
    throw new PreconditionError(`path must not contain ".." segments. Got: ${path}`, { path });
  }
};

export const registerRequestTool = (
  server: McpServer,
  client: AppleAdsClient,
  ctx: ToolContext,
): void => {
  const { allowWrites, config, resolveAccount } = ctx;
  const methods = allowWrites ? (["GET", "POST", "PUT", "DELETE"] as const) : (["GET"] as const);

  const ceilings =
    config.maxDailyBudget !== undefined || config.maxBid !== undefined
      ? " NOTE: the APPLE_ADS_MAX_DAILY_BUDGET / APPLE_ADS_MAX_BID ceilings do NOT apply on this " +
        "path — it bypasses them by construction, so a body you pass here can set any amount."
      : "";

  server.registerTool(
    "apple_ads_request",
    {
      title: "Apple Ads: Raw API Request",
      description:
        "Call any Apple Ads Platform API endpoint that no dedicated tool wraps — Maps " +
        "advertising (/business-brands/*), asset upload, recommendations, location targeting, " +
        "change history. The ad-account context header is injected for you. You get no argument " +
        "validation, no response shaping and no safety checks: prefer a dedicated tool where one " +
        "exists." +
        (allowWrites
          ? " Writes are ENABLED, so this can create, change and delete live advertising objects." +
            ceilings
          : " Writes are DISABLED: only GET is permitted. Set APPLE_ADS_ALLOW_WRITES=1 to allow mutations."),
      inputSchema: {
        method: z.enum(methods).default("GET").describe("HTTP method."),
        path: z
          .string()
          .min(1)
          .describe(
            'Path relative to the API root, e.g. "/recommendations/daily-budgets/query". Not a ' +
              "full URL.",
          ),
        body: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("JSON body, for POST and PUT. Most Apple Ads queries are POST with a body."),
        adAccountId: adAccountIdArg,
        savePath: savePathArg,
      },
      annotations: { readOnlyHint: !allowWrites, destructiveHint: allowWrites },
    },
    async ({ method, path, body, adAccountId, savePath }) =>
      wrapSaved(savePath, async () => {
        assertSafePath(path);
        // Belt and braces: the enum above already excludes these when writes are
        // off, but a tool definition is not an enforcement point.
        if (!allowWrites && method !== "GET") {
          throw new WritesDisabledError(`${method} ${path}`);
        }
        // `/acls` and `/me` take no context, and resolving one reads `/acls` —
        // so resolving here would make the two diagnostic endpoints unreachable
        // precisely when the ad-account list is what is broken.
        const account = isContextFree(path) ? undefined : await resolveAccount(adAccountId);
        return client.request(method, path, {
          ...(account !== undefined ? { adAccountId: account } : {}),
          ...(body !== undefined ? { body } : {}),
        });
      }),
  );
};
