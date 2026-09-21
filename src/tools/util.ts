import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

import { z } from "zod";

import type { AppleAdsClient } from "#/client/appleads";
import {
  AdAccountAccessError,
  AppleAdsApiError,
  AppleAdsAuthError,
  BudgetCeilingError,
  PreconditionError,
  WritesDisabledError,
} from "#/client/errors";
import { aclAccountsOf, isRecord, resultOf } from "#/client/shape";
import type { Config } from "#/config";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/**
 * Compact, not pretty-printed. `null, 2` adds 19-41% to every response — worst
 * on wide lists of short-keyed objects, which are exactly the replies already
 * big enough to hurt. Files written to disk for humans stay pretty.
 */
export const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data ?? { ok: true }) }],
});

export const fail = (message: string, extra?: unknown): ToolResult => ({
  content: [
    {
      type: "text",
      text: JSON.stringify({ error: message, ...(extra ? { details: extra } : {}) }),
    },
  ],
  isError: true,
});

/** Render a thrown value as a tool error, preserving Apple Ads detail. */
export const toFailure = (err: unknown): ToolResult => {
  if (err instanceof AppleAdsApiError)
    return fail(err.message, { status: err.status, errors: err.errors });
  if (err instanceof AppleAdsAuthError) return fail(err.message, { status: err.status });
  if (err instanceof WritesDisabledError) return fail(err.message);
  if (err instanceof Error) {
    const details = (err as Error & { details?: unknown }).details;
    return fail(err.message, details);
  }
  return fail("Unknown error", err);
};

/** Run a tool body, JSON-formatting the result and turning errors into a tool error. */
export const wrap = async <T>(fn: () => Promise<T>): Promise<ToolResult> => {
  try {
    return ok(await fn());
  } catch (err) {
    return toFailure(err);
  }
};

export type SavedFile = { path: string; bytes: number; content: "json" };

/** Write a file where the caller asked, and report what landed. */
export const saveToPath = async (
  path: string,
  data: string,
  what = "result",
): Promise<{ path: string; bytes: number }> => {
  if (!isAbsolute(path)) {
    throw new PreconditionError(
      `\`savePath\` must be an absolute path (got "${path}") — this server's working directory ` +
        `is not necessarily yours.`,
      { savePath: path },
    );
  }
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new PreconditionError(
      `Could not write the ${what} to ${path} (${code ?? "unknown error"}). If this MCP server ` +
        `runs in Docker the path must be INSIDE the container — mount the folder and pass the ` +
        `container path. Omitting savePath returns the ${what} inline instead.`,
      { savePath: path, code },
    );
  }
  return { path, bytes: Buffer.byteLength(data, "utf8") };
};

/**
 * The `savePath` every read tool takes, described once.
 *
 * Offered uniformly, and that uniformity is the point: the failure it fixes is
 * an agent not reaching for the feature, so "which reads can save?" has to
 * answer "all of them".
 */
export const savePathArg = z
  .string()
  .optional()
  .describe(
    "Absolute path to also write this result to, as pretty-printed JSON. Use it rather than " +
      "copying values out of the response into a file by hand. Parent directories are created.",
  );

/**
 * The longer form for reports, where the distinction actually bites: `maxRows`
 * trims what is INLINED, never what is saved.
 */
export const reportSavePathArg = z
  .string()
  .optional()
  .describe(
    "Absolute path to also write this report to, as pretty-printed JSON. The saved file holds " +
      "the FULL report — `maxRows` and `includeGranular` trim only the copy inlined in this " +
      "response, never the file. For a 90-day daily report, save it and read the file with a " +
      "script rather than raising maxRows.",
  );

/** Like `wrap`, plus: when `savePath` is set, write the payload and hand back a receipt. */
export const wrapSaved = async <T>(
  savePath: string | undefined,
  fn: () => Promise<T>,
  full?: (payload: T) => unknown,
): Promise<ToolResult> =>
  wrap(async () => {
    const payload = await fn();
    if (savePath === undefined) return payload;
    const text = `${JSON.stringify(full ? full(payload) : payload, null, 2)}\n`;
    const saved: SavedFile = { ...(await saveToPath(savePath, text)), content: "json" };
    return isRecord(payload) ? { ...payload, saved } : { data: payload, saved };
  });

// ───────────────────────────────────────────────────────────── arg atoms ────

export const adAccountIdArg = z
  .string()
  .min(1)
  .optional()
  .describe(
    "The ad account to act on. Omit it when you have exactly one or APPLE_ADS_AD_ACCOUNT_ID is " +
      "set — it is resolved automatically. List them with apple_ads_list_accounts.",
  );

export const adamIdArg = z
  .number()
  .int()
  .positive()
  .describe(
    "The App Store app id (adamId), e.g. 1234567890. Identical to the app's `id` in App Store " +
      "Connect (from app_store_connect_list_apps, if that server is loaded) and to the digits in " +
      "its App Store URL — NOT its bundle id.",
  );

export const entityIdArg = z
  .number()
  .int()
  .positive()
  .describe("The numeric id of the entity, as returned by the matching list tool.");

export const limitArg = z
  .number()
  .int()
  .min(1)
  .max(1000)
  .default(50)
  .describe("How many records to return (1-1000). Apple's own maximum page size is 5000.");

export const offsetArg = z
  .number()
  .int()
  .nonnegative()
  .default(0)
  .describe("Rows to skip, for paging. The response's `pagination` block says how many exist.");

/**
 * On `confirm`: every write carries it, not only the destructive ones.
 *
 * A deliberate departure from the house default, where `create` is treated as
 * harmless. It is not harmless here — a campaign created ENABLED starts buying
 * impressions the moment the call returns.
 */
export const confirmArg = z
  .literal(true)
  .describe(
    "Must be true. Explicit acknowledgement that this changes a live Apple Ads campaign and can " +
      "spend real advertising budget.",
  );

export const activateArg = z
  .boolean()
  .default(false)
  .describe(
    "Create this ENABLED instead of PAUSED. Defaults to false, which is the safe path: a PAUSED " +
      "entity spends nothing until you activate it with apple_ads_set_entity_status. Set true " +
      "only when you intend spending to start the moment this call returns.",
  );

/**
 * Budgets and bids are taken as numbers in MAJOR units and converted by
 * `toMoney`, so a caller never writes the string form Apple wants. An amount
 * with the wrong number of decimal places is not something anyone catches by
 * reading it back.
 */
export const budgetArg = z
  .number()
  .positive()
  .max(1_000_000)
  .describe(
    "Amount in MAJOR currency units — 50 means 50.00. Do NOT pass a string; this server " +
      "serialises to Apple's two-decimal form for you.",
  );

// ────────────────────────────────────────────────────────── money ceilings ────

/**
 * Refuse a budget or bid above the configured ceiling, BEFORE anything is sent.
 *
 * The check is local on purpose: the point is that no request is issued, so a
 * mistyped budget costs nothing at all rather than being corrected after the
 * fact. Unset ceilings mean "no limit", which is the default.
 */
export const assertWithinCeiling = (
  what: string,
  requested: number | undefined,
  ceiling: number | undefined,
  envVar: string,
): void => {
  if (requested === undefined || ceiling === undefined) return;
  if (requested > ceiling) throw new BudgetCeilingError(what, requested, ceiling, envVar);
};

export const assertBudget = (config: Config, requested: number | undefined): void =>
  assertWithinCeiling(
    "Daily budget",
    requested,
    config.maxDailyBudget,
    "APPLE_ADS_MAX_DAILY_BUDGET",
  );

export const assertBid = (config: Config, requested: number | undefined): void =>
  assertWithinCeiling("Bid", requested, config.maxBid, "APPLE_ADS_MAX_BID");

// ────────────────────────────────────────────────────── currency resolver ────

export type CurrencyResolver = (adAccountId: string) => Promise<string>;

/**
 * The currency every amount must be denominated in, read from the ad account.
 *
 * Not an argument, because it is not a choice: Apple rejects any other value
 * with NOT_SAME_CURRENCY_AS_ORG_CURRENCY, and OMITTING it is worse — the
 * request passes validation and then fails server-side with a bare HTML 500,
 * which took a live account to diagnose. Read once per account and memoised.
 */
export const createCurrencyResolver = (client: AppleAdsClient): CurrencyResolver => {
  const memo = new Map<string, string>();
  return async (adAccountId: string): Promise<string> => {
    const known = memo.get(adAccountId);
    if (known) return known;
    const account = resultOf(await client.get(`/ad-accounts/${adAccountId}`, { adAccountId }));
    const currency =
      isRecord(account) && typeof account.currency === "string" ? account.currency : undefined;
    if (!currency) {
      throw new PreconditionError(
        `Ad account ${adAccountId} reports no currency, so no amount can be denominated. This ` +
          `usually means the account has no payment method yet — finish setup at ads.apple.com.`,
        { adAccountId, account },
      );
    }
    memo.set(adAccountId, currency);
    return currency;
  };
};

// ─────────────────────────────────────────────────────── account resolver ────

export type AccountResolver = (explicit?: string) => Promise<string>;

/**
 * Resolve which ad account a call is about: what the caller said, then the
 * configured default, then — once per process — Apple's ACL list.
 *
 * The multi-account branch refuses rather than guessing. Anyone running ads for
 * more than one app hits it immediately, and silently picking the first account
 * would create campaigns against the wrong one — a mistake that spends real
 * money and is invisible in the response. Same reasoning as the resolver in
 * mcp-x, which this follows.
 */
export const createAccountResolver = (client: AppleAdsClient, config: Config): AccountResolver => {
  let memo: string | undefined;

  return async (explicit?: string): Promise<string> => {
    if (explicit) return explicit;
    if (config.adAccountId) return config.adAccountId;
    if (memo) return memo;

    const accounts = aclAccountsOf(await client.get("/acls"));

    if (accounts.length === 0) {
      throw new AdAccountAccessError(
        "This login can reach no ad account, so there is nothing to act on. Either the Apple Ads " +
          "account has not granted this API key a role, or the key belongs to a different org. " +
          "Check apple_ads_auth_status for the setup steps.",
      );
    }

    if (accounts.length > 1) {
      const listed = accounts
        .filter(isRecord)
        .map((a) => ({ id: a.id, name: a.name, orgId: a.orgId }));
      throw new PreconditionError(
        `This login can reach ${accounts.length} ad accounts, so there is no safe default. Pass ` +
          `adAccountId explicitly, or set APPLE_ADS_AD_ACCOUNT_ID.`,
        { accounts: listed },
      );
    }

    const only = accounts[0];
    const id = isRecord(only) && only.id !== undefined ? String(only.id) : undefined;
    if (!id) {
      throw new AdAccountAccessError(
        "Apple returned an ad account with no id, so it cannot be addressed.",
        {
          received: only,
        },
      );
    }
    memo = id;
    return id;
  };
};
