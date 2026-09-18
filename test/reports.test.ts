import { describe, expect, it, vi } from "vitest";

import { assertReportWindow } from "#/tools/reports";
import { CREDS, connect, jsonResponse } from "#test/helpers";

const NOW = new Date("2026-09-18T00:00:00Z");

describe("assertReportWindow", () => {
  it("accepts a sane daily window", () => {
    expect(() =>
      assertReportWindow("campaign", "2026-08-01", "2026-09-01", "DAILY", "ORTZ", NOW),
    ).not.toThrow();
  });

  it("rejects a reversed range", () => {
    expect(() =>
      assertReportWindow("campaign", "2026-09-01", "2026-08-01", undefined, "ORTZ", NOW),
    ).toThrow(/is after end/);
  });

  /** Apple's documented windows, each of which the API answers with an opaque error. */
  it("enforces the 7-day window for HOURLY", () => {
    expect(() =>
      assertReportWindow("campaign", "2026-08-01", "2026-09-01", "HOURLY", "ORTZ", NOW),
    ).toThrow(/within the last 7 days/);
  });

  it("enforces the 90-day window for DAILY", () => {
    expect(() =>
      assertReportWindow("campaign", "2026-01-01", "2026-09-01", "DAILY", "ORTZ", NOW),
    ).toThrow(/within the last 90 days/);
  });

  it("enforces the 14-day settling period for WEEKLY", () => {
    expect(() =>
      assertReportWindow("campaign", "2026-08-01", "2026-09-17", "WEEKLY", "ORTZ", NOW),
    ).toThrow(/at least 14 days in the past/);
  });

  it("enforces the 90-day settling period for MONTHLY", () => {
    expect(() =>
      assertReportWindow("campaign", "2026-01-01", "2026-09-01", "MONTHLY", "ORTZ", NOW),
    ).toThrow(/at least 90 days in the past/);
  });

  it("rejects HOURLY for search terms and ads, which Apple does not support", () => {
    for (const level of ["search_term", "ad"] as const) {
      expect(() =>
        assertReportWindow(level, "2026-09-15", "2026-09-17", "HOURLY", "ORTZ", NOW),
      ).toThrow(/not supported/);
    }
  });

  it("rejects UTC for search term reports", () => {
    expect(() =>
      assertReportWindow("search_term", "2026-09-01", "2026-09-10", "DAILY", "UTC", NOW),
    ).toThrow(/do not support the UTC timezone/);
  });

  it("imposes no window when granularity is omitted", () => {
    expect(() =>
      assertReportWindow("campaign", "2020-01-01", "2026-09-01", undefined, "ORTZ", NOW),
    ).not.toThrow();
  });
});

const emptyReport = () =>
  jsonResponse({
    result: { rows: [], summary: { grandTotal: { impressions: 0 } } },
    pagination: { offset: 0, pageSize: 50, totalCount: 0 },
  });

describe("apple_ads_get_report", () => {
  it("routes each level to its own endpoint", async () => {
    const cases = [
      ["campaign", "campaigns"],
      ["ad_group", "adgroups"],
      ["keyword", "keywords"],
      ["search_term", "searchterms"],
      ["ad", "ads"],
    ] as const;

    for (const [level, segment] of cases) {
      const fetchMock = vi.fn(async () => emptyReport());
      const t = await connect(CREDS, fetchMock);
      await t.call("apple_ads_get_report", {
        level,
        startDate: "2026-09-01",
        endDate: "2026-09-10",
      });
      expect(t.urls()[0]).toBe(`https://api.ads.apple.com/v1/reports/apps/${segment}/query`);
    }
  });

  it("omits granularity by default, so Apple returns totals", async () => {
    const fetchMock = vi.fn(async () => emptyReport());
    const t = await connect(CREDS, fetchMock);
    await t.call("apple_ads_get_report", {
      level: "campaign",
      startDate: "2026-09-01",
      endDate: "2026-09-10",
    });

    const body = t.bodyAt(0) as { timeRange: Record<string, unknown> };
    expect(body.timeRange.granularity).toBeUndefined();
    expect(body.timeRange).toMatchObject({
      start: "2026-09-01",
      end: "2026-09-10",
      timeZone: "ORTZ",
    });
  });

  /** The window check runs locally, so a bad range costs no request at all. */
  it("refuses an out-of-range window without calling Apple", async () => {
    const fetchMock = vi.fn(async () => emptyReport());
    const t = await connect(CREDS, fetchMock);

    const res = await t.call("apple_ads_get_report", {
      level: "campaign",
      startDate: "2020-01-01",
      endDate: "2026-09-10",
      granularity: "DAILY",
    });

    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("within the last 90 days");
    expect(t.callCount()).toBe(0);
  });

  it("passes campaign and ad group filters through", async () => {
    const fetchMock = vi.fn(async () => emptyReport());
    const t = await connect(CREDS, fetchMock);
    await t.call("apple_ads_get_report", {
      level: "keyword",
      startDate: "2026-09-01",
      endDate: "2026-09-10",
      campaignId: 11,
      adGroupId: 22,
    });

    expect((t.bodyAt(0) as { filters: unknown[] }).filters).toEqual([
      { field: "campaignId", operator: "EQUALS", value: 11 },
      { field: "adGroupId", operator: "EQUALS", value: 22 },
    ]);
  });
});
