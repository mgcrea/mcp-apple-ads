import { describe, expect, it, vi } from "vitest";

import { CREDS, connect, jsonResponse, queryResponse } from "#test/helpers";

/** The read surface, registered whenever credentials exist. */
const READ_TOOLS = [
  "apple_ads_auth_status",
  "apple_ads_get_ad_group",
  "apple_ads_get_app",
  "apple_ads_get_campaign",
  "apple_ads_get_impression_share",
  "apple_ads_get_report",
  "apple_ads_get_search_term_popularity",
  "apple_ads_list_accounts",
  "apple_ads_list_ad_groups",
  "apple_ads_list_ads",
  "apple_ads_list_budgets",
  "apple_ads_list_campaigns",
  "apple_ads_list_creatives",
  "apple_ads_list_keywords",
  "apple_ads_list_negative_keywords",
  "apple_ads_list_product_pages",
  "apple_ads_request",
  "apple_ads_search_apps",
  "apple_ads_suggest_keywords",
].toSorted();

/** The write surface, registered only when APPLE_ADS_ALLOW_WRITES is on. */
const WRITE_TOOLS = [
  "apple_ads_create_ad",
  "apple_ads_create_ad_group",
  "apple_ads_create_campaign",
  "apple_ads_create_keywords",
  "apple_ads_create_negative_keywords",
  "apple_ads_delete_ad",
  "apple_ads_delete_ad_group",
  "apple_ads_delete_campaign",
  "apple_ads_delete_keywords",
  "apple_ads_delete_negative_keywords",
  "apple_ads_set_entity_status",
  "apple_ads_update_ad_group",
  "apple_ads_update_budget",
  "apple_ads_update_campaign",
  "apple_ads_update_keywords",
].toSorted();

const WRITES = { ...CREDS, APPLE_ADS_ALLOW_WRITES: "1" };

describe("registration", () => {
  /**
   * `toEqual` on the whole list, not `toContain`. Adding a tool then becomes a
   * deliberate act with a visible diff, rather than something that lands with
   * nobody having decided the listing should grow.
   */
  it("registers only auth_status when there are no credentials", async () => {
    const t = await connect({});
    expect(await t.toolNames()).toEqual(["apple_ads_auth_status"]);
  });

  it("registers the read surface when configured, and no writes", async () => {
    const t = await connect(CREDS);
    expect(await t.toolNames()).toEqual(READ_TOOLS);
  });

  it("registers reads and writes when APPLE_ADS_ALLOW_WRITES is on", async () => {
    const t = await connect(WRITES);
    expect(await t.toolNames()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].toSorted());
  });

  /**
   * The point of the gate: a write tool with writes off is absent, not refused.
   * An absent tool cannot be called by mistake, and its schema costs nothing.
   */
  it("hides every write tool when writes are disabled", async () => {
    const t = await connect(CREDS);
    const names = await t.toolNames();
    for (const write of WRITE_TOOLS) expect(names).not.toContain(write);
  });

  /**
   * Pinned because the failure is silent and total: a server that exits on a
   * missing credential shows up as "Connection closed" with stderr swallowed,
   * so the one message explaining the problem never reaches anyone.
   */
  it("survives with no credentials and explains itself", async () => {
    const t = await connect({});
    const res = await t.call("apple_ads_auth_status");
    expect(res.isToolError).toBeFalsy();
    expect(res.configured).toBe(false);
    expect((res.setup as string[]).join(" ")).toContain("APPLE_ADS_CLIENT_ID");
    // The trap this names: the two Apple consoles issue different keys.
    expect((res.setup as string[]).join(" ")).toContain("NOT App Store Connect");
  });
});

describe("tool contracts", () => {
  it("gives every tool a service-prefixed title", async () => {
    const t = await connect(WRITES);
    for (const tool of await t.tools()) {
      expect(tool.title ?? "", tool.name).toMatch(/^Apple Ads: /);
    }
  });

  it("gives every tool annotations", async () => {
    const t = await connect(WRITES);
    for (const tool of await t.tools()) {
      expect(tool.annotations, tool.name).toBeDefined();
    }
  });

  it("describes every input field", async () => {
    const t = await connect(WRITES);
    for (const tool of await t.tools()) {
      const props = (tool.inputSchema?.properties ?? {}) as Record<
        string,
        { description?: string }
      >;
      for (const [field, schema] of Object.entries(props)) {
        expect(schema.description, `${tool.name}.${field}`).toBeTruthy();
      }
    }
  });

  it("marks reads readOnly and deletes destructive", async () => {
    const t = await connect(WRITES);
    for (const tool of await t.tools()) {
      const a = tool.annotations as { readOnlyHint?: boolean; destructiveHint?: boolean };
      if (READ_TOOLS.includes(tool.name) && tool.name !== "apple_ads_request") {
        expect(a.readOnlyHint, tool.name).toBe(true);
      }
      if (tool.name.includes("_delete_")) expect(a.destructiveHint, tool.name).toBe(true);
    }
  });

  /**
   * Every write carries `confirm`, including the creates. A deliberate
   * departure from the house default, where create is treated as harmless: a
   * campaign created ENABLED starts buying impressions as the call returns.
   */
  it("requires confirm on every write tool", async () => {
    const t = await connect(WRITES);
    for (const name of WRITE_TOOLS) {
      const tool = await t.tool(name);
      const props = (tool?.inputSchema?.properties ?? {}) as Record<string, unknown>;
      expect(Object.keys(props), name).toContain("confirm");
    }
  });

  it("offers savePath on every read tool", async () => {
    const t = await connect(CREDS);
    for (const name of READ_TOOLS) {
      if (name === "apple_ads_auth_status") continue; // takes no arguments at all
      const tool = await t.tool(name);
      const props = (tool?.inputSchema?.properties ?? {}) as Record<string, unknown>;
      expect(Object.keys(props), name).toContain("savePath");
    }
  });
});

describe("request shape", () => {
  it("scopes calls to the ad account with the X-Ap-Context header", async () => {
    const fetchMock = vi.fn(async () => queryResponse([]));
    const t = await connect(CREDS, fetchMock);
    await t.call("apple_ads_list_campaigns", {});

    expect(t.urls()[0]).toBe("https://api.ads.apple.com/v1/campaigns/query");
    // Pinned byte-for-byte, trailing semicolon included: the format is the most
    // likely thing to be wrong here and a 403 from a missing context reads as a
    // permissions problem, which sends people to the wrong place entirely.
    expect(t.headersAt(0)["X-Ap-Context"]).toBe("adAccountId=5555555;");
    expect(t.headersAt(0).Authorization).toBe("Bearer test-token");
  });

  it("does not resolve an ad account for the context-free paths", async () => {
    // Regression: apple_ads_request resolved an account for every path, and
    // resolving reads /acls — so /acls and /me were unreachable exactly when
    // the ad-account list was the thing that was broken.
    const fetchMock = vi.fn(async () => jsonResponse({ result: { acls: [] } }));
    const t = await connect({ ...CREDS, APPLE_ADS_AD_ACCOUNT_ID: "" }, fetchMock);

    const res = await t.call("apple_ads_request", { path: "/acls" });
    expect(res.isToolError).toBeFalsy();
    expect(t.urls()).toEqual(["https://api.ads.apple.com/v1/acls"]);
    expect(t.headersAt(0)["X-Ap-Context"]).toBeUndefined();
  });

  it("sends no context header on /acls and /me", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ result: { acls: [{ adAccount: { id: 1, name: "acct" } }] } }),
    );
    const t = await connect(CREDS, fetchMock);
    await t.call("apple_ads_list_accounts", {});

    expect(t.urls().toSorted()).toEqual([
      "https://api.ads.apple.com/v1/acls",
      "https://api.ads.apple.com/v1/me",
    ]);
    for (let i = 0; i < 2; i += 1) {
      expect(t.headersAt(i)["X-Ap-Context"]).toBeUndefined();
    }
  });

  it("pages with offset and pageSize in the query body", async () => {
    const fetchMock = vi.fn(async () => queryResponse([]));
    const t = await connect(CREDS, fetchMock);
    await t.call("apple_ads_list_keywords", { adGroupId: 42, limit: 25, offset: 50 });

    expect(t.bodyAt(0)).toEqual({
      pagination: { offset: 50, pageSize: 25 },
      filters: [{ field: "adGroupId", operator: "EQUALS", value: 42 }],
    });
  });
});

describe("money safety", () => {
  /**
   * The assertion that matters is callCount() === 0: the ceiling check runs
   * BEFORE the request, so a mistyped budget costs nothing at all rather than
   * being corrected after the money is committed.
   */
  it("refuses a budget over the ceiling without issuing a request", async () => {
    const fetchMock = vi.fn(async () => queryResponse([]));
    const t = await connect({ ...WRITES, APPLE_ADS_MAX_DAILY_BUDGET: "100" }, fetchMock);

    const res = await t.call("apple_ads_create_campaign", {
      name: "Test",
      adamId: 1234567890,
      dailyBudget: 500,
      countries: ["US"],
      confirm: true,
    });

    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("APPLE_ADS_MAX_DAILY_BUDGET");
    expect(t.callCount()).toBe(0);
  });

  it("refuses a keyword bid over the ceiling without issuing a request", async () => {
    const fetchMock = vi.fn(async () => queryResponse([]));
    const t = await connect({ ...WRITES, APPLE_ADS_MAX_BID: "2" }, fetchMock);

    const res = await t.call("apple_ads_create_keywords", {
      adGroupId: 1,
      keywords: [
        { text: "cheap", bid: 1 },
        { text: "expensive", bid: 9 },
      ],
      confirm: true,
    });

    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("APPLE_ADS_MAX_BID");
    expect(t.callCount()).toBe(0);
  });

  /** Creates read the ad account's currency first: request 0 is that GET, the POST is request 1. */
  const accountThen = (create: unknown) =>
    vi.fn(async (url: string) =>
      String(url).includes("/ad-accounts/")
        ? jsonResponse({ result: { id: 5555555, currency: "EUR" } })
        : jsonResponse(create),
    );

  it("allows a budget within the ceiling", async () => {
    const fetchMock = accountThen({ result: { id: 1, name: "Test" } });
    const t = await connect({ ...WRITES, APPLE_ADS_MAX_DAILY_BUDGET: "100" }, fetchMock);

    const res = await t.call("apple_ads_create_campaign", {
      name: "Test",
      adamId: 1234567890,
      dailyBudget: 50,
      countries: ["US"],
      confirm: true,
    });

    expect(res.isToolError).toBeFalsy();
    expect(t.callCount()).toBe(2);
    expect(t.urls()[0]).toBe("https://api.ads.apple.com/v1/ad-accounts/5555555");
  });

  /**
   * Created PAUSED unless asked otherwise. One boolean, and it is the best
   * safety property available: a mis-set budget should not be discovered from
   * the invoice.
   */
  it("creates campaigns PAUSED, in the account's currency, as a two-decimal string", async () => {
    const fetchMock = accountThen({ result: { id: 1 } });
    const t = await connect(WRITES, fetchMock);

    const res = await t.call("apple_ads_create_campaign", {
      name: "Test",
      adamId: 1234567890,
      dailyBudget: 50.1,
      countries: ["US", "FR"],
      confirm: true,
    });

    const body = t.bodyAt(1) as Record<string, unknown>;
    expect(body.status).toBe("PAUSED");
    // 50.1 must go out as "50.10", never as the JS number 50.1 — and in the
    // org's currency, read from the account rather than asked for.
    expect(body.dailyBudget).toEqual({ value: { amount: "50.10", currency: "EUR" } });
    expect(body.promotedObjectId).toBe("1234567890");
    // The three things Apple requires that its SDK types call optional.
    expect(body.bidStrategy).toEqual({ bidStrategyType: "MANUAL_CPT", bidStrategyGoal: "TAP" });
    expect(body.targeting).toEqual({
      countryOrRegion: { include: ["US", "FR"] },
      supplySource: { include: ["APPSTORE"] },
      supplyPlacement: { include: ["APPSTORE_SEARCH_RESULTS"] },
    });
    expect(String(res.note)).toContain("PAUSED");
  });

  it("creates ENABLED only when activate is true", async () => {
    const fetchMock = accountThen({ result: { id: 1 } });
    const t = await connect(WRITES, fetchMock);

    await t.call("apple_ads_create_campaign", {
      name: "Test",
      adamId: 1,
      dailyBudget: 10,
      countries: ["US"],
      activate: true,
      confirm: true,
    });

    expect((t.bodyAt(1) as Record<string, unknown>).status).toBe("ENABLED");
  });

  it("rejects a write with confirm omitted", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ result: {} }));
    const t = await connect(WRITES, fetchMock);

    const res = await t.call("apple_ads_delete_campaign", { campaignId: 1 });
    expect(res.isToolError).toBe(true);
    expect(t.callCount()).toBe(0);
  });
});

describe("bulk keyword tools", () => {
  /** Captured from the live bulk-create that built the Balise pilot. */
  const LIVE_BULK = {
    result: [
      {
        result: {
          id: 2321620795,
          adGroupId: 2151251474,
          text: "carte ign",
          matchType: "EXACT",
          bid: { amount: "0.5", currency: "EUR" },
          status: "ENABLED",
        },
        correlationId: 1,
        operation: "CREATE",
        success: true,
      },
      {
        result: {
          id: 2321620796,
          adGroupId: 2151251474,
          text: "ign",
          matchType: "EXACT",
          bid: { amount: "0.5", currency: "EUR" },
          status: "ENABLED",
        },
        correlationId: 2,
        operation: "CREATE",
        success: true,
      },
    ],
  };

  it("sends Apple's {items: [{correlationId, data}]} envelope and flattens the per-item results", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(LIVE_BULK));
    const t = await connect(WRITES, fetchMock);
    const res = await t.call("apple_ads_create_keywords", {
      adGroupId: 2151251474,
      keywords: [{ text: "carte ign" }, { text: "ign" }],
      confirm: true,
    });

    // No bids, so no currency lookup: the bulk-create is the only request.
    expect(t.urls()).toEqual(["https://api.ads.apple.com/v1/keywords/bulk-create"]);
    expect(t.bodyAt(0)).toEqual({
      items: [
        {
          correlationId: 1,
          data: { adGroupId: 2151251474, text: "carte ign", matchType: "EXACT" },
        },
        { correlationId: 2, data: { adGroupId: 2151251474, text: "ign", matchType: "EXACT" } },
      ],
    });
    expect(res.count).toBe(2);
    // The keyword objects themselves, not the envelopes — with money shaped.
    expect((res.created as Record<string, unknown>[])[0]).toMatchObject({
      id: 2321620795,
      text: "carte ign",
      bid: { amount: 0.5, currency: "EUR" },
    });
    expect(res.failed).toBeUndefined();
  });

  it("reports refused items separately rather than hiding them among successes", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        result: [
          { result: { id: 1, text: "ok" }, correlationId: 1, success: true },
          { correlationId: 2, success: false, error: { code: "DUPLICATE_KEYWORD" } },
        ],
      }),
    );
    const t = await connect(WRITES, fetchMock);
    const res = await t.call("apple_ads_create_keywords", {
      adGroupId: 1,
      keywords: [{ text: "ok" }, { text: "dup" }],
      confirm: true,
    });
    expect(res.count).toBe(1);
    expect(res.failed).toEqual([{ correlationId: 2, error: { code: "DUPLICATE_KEYWORD" } }]);
  });
});

describe("apple_ads_request", () => {
  it("narrows to GET when writes are disabled", async () => {
    const t = await connect(CREDS);
    const tool = await t.tool("apple_ads_request");
    const props = (tool?.inputSchema?.properties ?? {}) as Record<string, { enum?: string[] }>;
    expect(props.method?.enum).toEqual(["GET"]);
    expect(tool?.description).toContain("Writes are DISABLED");
  });

  it("allows mutations when writes are enabled", async () => {
    const t = await connect(WRITES);
    const tool = await t.tool("apple_ads_request");
    const props = (tool?.inputSchema?.properties ?? {}) as Record<string, { enum?: string[] }>;
    expect(props.method?.enum).toEqual(["GET", "POST", "PUT", "DELETE"]);
  });

  it("says the budget ceilings do not apply on the raw path", async () => {
    const t = await connect({ ...WRITES, APPLE_ADS_MAX_DAILY_BUDGET: "100" });
    const tool = await t.tool("apple_ads_request");
    expect(tool?.description).toContain("do NOT apply");
  });

  it("refuses traversal and protocol-relative paths", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    const t = await connect(CREDS, fetchMock);

    for (const path of ["../secrets", "//evil.example.com/x", "/a/../../b"]) {
      const res = await t.call("apple_ads_request", { path });
      expect(res.isToolError, path).toBe(true);
    }
    expect(t.callCount()).toBe(0);
  });

  it("injects the ad-account context on the raw path too", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ result: [] }));
    const t = await connect(CREDS, fetchMock);
    await t.call("apple_ads_request", { path: "/change-history/query" });
    expect(t.headersAt(0)["X-Ap-Context"]).toBe("adAccountId=5555555;");
  });
});

describe("errors", () => {
  it("explains a 403 as an ad-account context problem, not a credential one", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: {} }, { status: 403 }));
    const t = await connect(CREDS, fetchMock);
    const res = await t.call("apple_ads_list_campaigns", {});

    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("ad-account context");
    expect(String(res.error)).toContain("apple_ads_auth_status");
  });

  it("surfaces Apple's own error detail", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        { error: { errors: [{ messageCode: "INVALID_PARAMETER", message: "bad pageSize" }] } },
        { status: 400 },
      ),
    );
    const t = await connect(CREDS, fetchMock);
    const res = await t.call("apple_ads_list_campaigns", {});
    expect(String(res.error)).toContain("INVALID_PARAMETER: bad pageSize");
  });

  /**
   * Refuses rather than guessing. Anyone running ads for more than one app hits
   * this, and picking the first account silently would create campaigns against
   * the wrong one — invisible in the response, and it spends real money.
   */
  it("refuses to guess when several ad accounts are reachable", async () => {
    const fetchMock = vi.fn(async () =>
      queryResponse([
        { id: 1, name: "Client A" },
        { id: 2, name: "Client B" },
      ]),
    );
    const noDefault = { ...CREDS, APPLE_ADS_AD_ACCOUNT_ID: "" };
    const t = await connect(noDefault, fetchMock);

    const res = await t.call("apple_ads_list_campaigns", {});
    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("2 ad accounts");
    expect(String(res.error)).toContain("APPLE_ADS_AD_ACCOUNT_ID");
  });
});
