import { describe, expect, it } from "vitest";

import { summarizeReport } from "#/client/report-shape";
import {
  aclAccountsOf,
  incompletePage,
  shapeMoney,
  summarizeResponse,
  toMoney,
} from "#/client/shape";

describe("shapeMoney", () => {
  it("turns Apple's string amount into a number, keeping the currency", () => {
    expect(shapeMoney({ bid: { amount: "1.50", currency: "USD" } })).toEqual({
      bid: { amount: 1.5, currency: "USD" },
    });
  });

  it("unwraps the {value: Money} envelope", () => {
    expect(shapeMoney({ dailyBudget: { value: { amount: "50.00", currency: "EUR" } } })).toEqual({
      dailyBudget: { amount: 50, currency: "EUR" },
    });
  });

  it("recurses through arrays and nested objects", () => {
    expect(shapeMoney([{ a: { b: { amount: "2.25" } } }])).toEqual([
      { a: { b: { amount: 2.25 } } },
    ]);
  });

  it("leaves non-money objects alone", () => {
    const input = { id: 1, name: "x", amount: 3 };
    expect(shapeMoney(input)).toEqual(input);
  });
});

describe("toMoney", () => {
  /**
   * The round trip that matters: 50.1 must leave as "50.10". Apple accepts at
   * most two decimals, and a wrong amount is not something anyone catches by
   * reading it back.
   */
  it("always serialises two decimal places", () => {
    expect(toMoney(50.1)).toEqual({ amount: "50.10" });
    expect(toMoney(50)).toEqual({ amount: "50.00" });
    expect(toMoney(0.1 + 0.2)).toEqual({ amount: "0.30" });
    expect(toMoney(1.5, "USD")).toEqual({ amount: "1.50", currency: "USD" });
  });

  it("round-trips through shapeMoney", () => {
    expect(shapeMoney(toMoney(50.1, "USD"))).toEqual({ amount: 50.1, currency: "USD" });
  });
});

describe("incompletePage", () => {
  it("says nothing when the page is the whole collection", () => {
    expect(incompletePage(3, { offset: 0, pageSize: 50, totalCount: 3 })).toBeUndefined();
  });

  /**
   * The failure this prevents: a capped keyword page read as "this ad group has
   * no keywords", which leads to adding keywords that already exist.
   */
  it("reports how much did not fit", () => {
    const result = incompletePage(50, { offset: 0, pageSize: 50, totalCount: 220 });
    expect(result).toMatchObject({ returned: 50, total: 220, missing: 170 });
    expect(String(result!.note)).toContain("Do NOT read anything as absent");
  });

  it("accounts for the offset", () => {
    expect(incompletePage(50, { offset: 200, pageSize: 50, totalCount: 220 })).toBeUndefined();
  });

  it("says nothing when Apple gives no total", () => {
    expect(incompletePage(10, { offset: 0, pageSize: 10 })).toBeUndefined();
  });
});

describe("summarizeResponse", () => {
  it("returns the rows, the pagination block and an incomplete note", () => {
    const result = summarizeResponse({
      result: [{ id: 1, bid: { amount: "1.00" } }],
      pagination: { offset: 0, pageSize: 1, totalCount: 9 },
    });
    expect(result.data).toEqual([{ id: 1, bid: { amount: 1 } }]);
    expect(result.pagination).toEqual({ offset: 0, pageSize: 1, totalCount: 9 });
    expect(result.incomplete).toMatchObject({ missing: 8 });
  });

  it("copes with an empty result", () => {
    expect(summarizeResponse({ result: null }).data).toEqual([]);
  });
});

/** 200 keywords x 90 daily buckets — the shape that eats a context window. */
const bigReport = () => ({
  result: {
    rows: Array.from({ length: 200 }, (_, i) => ({
      metadata: {
        id: i,
        text: `keyword ${i}`,
        matchType: "EXACT",
        campaignId: 1,
        adGroupId: 2,
        status: "ENABLED",
        displayStatus: "RUNNING",
        bid: { amount: "1.00", currency: "USD" },
        // The fields an allowlist has to drop:
        modificationTime: "2026-01-01T00:00:00Z",
        creationTime: "2026-01-01T00:00:00Z",
        deleted: false,
        adAccountId: 5555555,
        adGroup: { id: 2, name: "group", targeting: { age: {}, gender: {} } },
        countryOrRegion: "US",
        deviceClass: "IPHONE",
      },
      totalMetrics: {
        impressions: i,
        taps: 0,
        localSpend: { amount: "0.00", currency: "USD" },
        installs: 0,
        ttr: 0,
        cpt: 0,
      },
      granularMetrics: Array.from({ length: 90 }, () => ({
        date: "2026-01-01",
        impressions: 1,
        taps: 0,
        localSpend: { amount: "0.00", currency: "USD" },
        installs: 0,
        ttr: 0,
      })),
    })),
    summary: { grandTotal: { impressions: 19900, localSpend: { amount: "1234.50" } } },
  },
  pagination: { offset: 0, pageSize: 200, totalCount: 200 },
});

describe("summarizeReport", () => {
  it("returns totals only by default, and stays small", () => {
    const out = summarizeReport(bigReport(), { level: "keyword" });
    const bytes = JSON.stringify(out).length;

    expect(out.returned).toBe(200);
    expect((out.rows as Record<string, unknown>[])[0]!.granularMetrics).toBeUndefined();
    // The raw payload is ~1.5MB of JSON; the point is that this is not.
    expect(bytes).toBeLessThan(60_000);
    expect(bytes).toBeLessThan(JSON.stringify(bigReport()).length / 10);
  });

  it("trims metadata to the identifying fields", () => {
    const out = summarizeReport(bigReport(), { level: "keyword" });
    const first = (out.rows as Record<string, unknown>[])[0]!;
    expect(Object.keys(first.metadata as object).toSorted()).toEqual(
      [
        "adGroupId",
        "bid",
        "campaignId",
        "displayStatus",
        "id",
        "matchType",
        "status",
        "text",
      ].toSorted(),
    );
  });

  it("returns everything when fullMetadata is set", () => {
    const out = summarizeReport(bigReport(), { level: "keyword", fullMetadata: true });
    const first = (out.rows as Record<string, unknown>[])[0]!;
    expect(Object.keys(first.metadata as object)).toContain("modificationTime");
  });

  /**
   * Zero-valued metrics go, but impressions and localSpend stay — otherwise a
   * keyword that got no traffic is indistinguishable from one whose metrics
   * were trimmed away.
   */
  it("drops zero metrics but always states impressions and spend", () => {
    const out = summarizeReport(bigReport(), { level: "keyword" });
    const metrics = (out.rows as Record<string, unknown>[])[0]!.totalMetrics as Record<
      string,
      unknown
    >;
    expect(metrics.taps).toBeUndefined();
    expect(metrics.impressions).toBe(0);
    expect(metrics.localSpend).toEqual({ amount: 0, currency: "USD" });
  });

  it("includes the granular rows only when asked", () => {
    const out = summarizeReport(bigReport(), { level: "keyword", includeGranular: true });
    expect((out.rows as Record<string, unknown>[])[0]!.granularMetrics).toHaveLength(90);
  });

  it("keeps the summary, which is the cheapest useful field", () => {
    const out = summarizeReport(bigReport(), { level: "keyword" });
    expect(out.summary).toEqual({
      grandTotal: { impressions: 19900, localSpend: { amount: 1234.5 } },
    });
  });

  /** A silently shortened report is worse than a refused one. */
  it("reports truncation rather than hiding it", () => {
    const out = summarizeReport(bigReport(), { level: "keyword", maxRows: 10 });
    expect(out.returned).toBe(10);
    expect(out.truncated).toMatchObject({ returned: 10, available: 200 });
    expect(String((out.truncated as Record<string, unknown>).note)).toContain("savePath");
  });
});

describe("aclAccountsOf", () => {
  /**
   * Captured verbatim from a live GET /acls. `/acls` is the one endpoint that
   * does not use the `{result: [...]}` envelope, and nothing in Apple's SDK
   * types says so — read as an ordinary list it yields zero rows, which reads
   * as "you have no ad accounts" to someone whose setup is perfectly fine.
   */
  const LIVE_ACLS = {
    result: {
      acls: [
        {
          roles: ["API Campaign Manager"],
          adAccount: {
            id: 24246590,
            name: "Magenta Creations Search Ads Account_ads",
            orgId: 24246590,
          },
        },
      ],
    },
  };

  it("flattens the live /acls envelope", () => {
    expect(aclAccountsOf(LIVE_ACLS)).toEqual([
      {
        id: 24246590,
        name: "Magenta Creations Search Ads Account_ads",
        orgId: 24246590,
        roles: ["API Campaign Manager"],
      },
    ]);
  });

  it("does not silently return zero rows for a populated response", () => {
    expect(aclAccountsOf(LIVE_ACLS)).toHaveLength(1);
  });

  it("returns nothing for a genuinely empty ACL", () => {
    expect(aclAccountsOf({ result: { acls: [] } })).toEqual([]);
  });

  /** Tolerates a flat array, in case Apple ever normalises this endpoint. */
  it("also accepts a flat result array", () => {
    expect(aclAccountsOf({ result: [{ id: 1, name: "a", orgId: 2 }] })).toEqual([
      { id: 1, name: "a", orgId: 2 },
    ]);
  });
});

describe("resultsOf on the insight container envelope", () => {
  /**
   * Captured from a live search-term-popularity query. The insight endpoints
   * wrap rows in a container rather than returning an array; read as an
   * array they yield zero rows and no error, which looks like "no data".
   */
  const LIVE_POPULARITY = {
    result: {
      rows: [
        {
          month: "2026-08",
          countryOrRegion: "FR",
          genre: "TRAVEL",
          searchTerm: "uber",
          rankInGenre: 1,
          searchPopularityInGenre: 100,
          searchPopularity1to100: 87,
          searchPopularity1to5: 5,
        },
      ],
    },
  };

  it("reads rows out of a {result: {rows}} container", () => {
    expect(summarizeResponse(LIVE_POPULARITY).data).toEqual(LIVE_POPULARITY.result.rows);
  });

  it("still reads a plain {result: [...]} array", () => {
    expect(summarizeResponse({ result: [{ id: 1 }] }).data).toEqual([{ id: 1 }]);
  });
});
