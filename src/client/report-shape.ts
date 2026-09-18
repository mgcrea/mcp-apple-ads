import { incompletePage, isRecord, paginationOf, shapeMoney } from "#/client/shape";

type Rec = Record<string, unknown>;

export type ReportLevel = "campaign" | "ad_group" | "keyword" | "search_term" | "ad";

/** Path segment of the reporting endpoint for each level. */
export const REPORT_PATHS: Record<ReportLevel, string> = {
  campaign: "/reports/apps/campaigns/query",
  ad_group: "/reports/apps/adgroups/query",
  keyword: "/reports/apps/keywords/query",
  search_term: "/reports/apps/searchterms/query",
  ad: "/reports/apps/ads/query",
};

/**
 * What identifies a row, per level.
 *
 * An allowlist rather than a pass-through because the metadata is the bulk of a
 * report. `AppsReportingCampaign` alone carries 29 fields — including a nested
 * `targeting` projection, a `promotedObject` block and three `systemStatus*`
 * arrays — repeated on every row, none of which answers "what did this cost and
 * what did it return". `fullMetadata: true` opts back in for the cases that
 * genuinely need the targeting projection.
 */
const METADATA_FIELDS: Record<ReportLevel, string[]> = {
  campaign: ["id", "name", "status", "displayStatus", "adChannelType", "countryOrRegion"],
  ad_group: ["id", "name", "campaignId", "status", "displayStatus", "countryOrRegion"],
  keyword: ["id", "text", "matchType", "bid", "adGroupId", "campaignId", "status", "displayStatus"],
  search_term: ["searchTermText", "searchTermSource", "keyword", "adGroupId", "campaignId"],
  ad: ["id", "name", "campaignId", "adGroupId", "status", "displayStatus"],
};

/**
 * Always reported even when zero.
 *
 * Everything else is dropped when zero — a paused keyword is otherwise 23
 * numeric fields of nothing, repeated per row. But "zero impressions" has to
 * stay a statement rather than an absence, or a reader cannot tell a keyword
 * that got no traffic from one whose metrics were trimmed.
 */
const ALWAYS_KEEP = new Set(["date", "impressions", "localSpend"]);

const isZero = (value: unknown): boolean =>
  value === 0 ||
  (isRecord(value) && typeof value.amount === "number" && value.amount === 0) ||
  (isRecord(value) && value.amount === "0") ||
  (isRecord(value) && value.amount === "0.00");

/** Drop zero-valued metrics, keeping the few that must always be stated. */
const trimMetrics = (metrics: unknown): unknown => {
  if (!isRecord(metrics)) return metrics;
  const shaped = shapeMoney(metrics) as Rec;
  const out: Rec = {};
  for (const [key, value] of Object.entries(shaped)) {
    if (ALWAYS_KEEP.has(key) || !isZero(value)) out[key] = value;
  }
  return out;
};

const pickMetadata = (metadata: unknown, level: ReportLevel, full: boolean): unknown => {
  if (!isRecord(metadata)) return metadata;
  if (full) return shapeMoney(metadata);
  const out: Rec = {};
  for (const field of METADATA_FIELDS[level]) {
    if (metadata[field] !== undefined) out[field] = shapeMoney(metadata[field]);
  }
  return out;
};

export type SummarizeReportOptions = {
  level: ReportLevel;
  /** Include the per-period rows. Off by default — this is the context bomb. */
  includeGranular?: boolean;
  /** Return every metadata field instead of the identifying subset. */
  fullMetadata?: boolean;
  /** Cap on rows inlined in the result. */
  maxRows?: number;
};

/**
 * Shape a reporting response for a model to read.
 *
 * The thing this defends against: a 90-day DAILY report over 200 keywords is
 * ~18,000 metric objects of 23 numeric fields each, and every one of them
 * arrives whether or not anyone asked. Totals answer almost every real question
 * ("what did this cost, what did it return"), so totals are the default and the
 * per-period rows are opt-in and capped.
 *
 * Truncation is always reported. A silently shortened report is worse than a
 * refused one, because the numbers still look like an answer.
 */
export const summarizeReport = (response: unknown, opts: SummarizeReportOptions): Rec => {
  const { level, includeGranular = false, fullMetadata = false, maxRows = 500 } = opts;

  const container = isRecord(response) ? response.result : undefined;
  const allRows = isRecord(container) && Array.isArray(container.rows) ? container.rows : [];
  const kept = allRows.slice(0, maxRows);

  const rows = kept.map((row) => {
    if (!isRecord(row)) return row;
    const out: Rec = {
      ...(row.metadata !== undefined
        ? { metadata: pickMetadata(row.metadata, level, fullMetadata) }
        : {}),
      ...(row.totalMetrics !== undefined ? { totalMetrics: trimMetrics(row.totalMetrics) } : {}),
      ...(row.insights !== undefined ? { insights: shapeMoney(row.insights) } : {}),
    };
    if (includeGranular && Array.isArray(row.granularMetrics)) {
      out.granularMetrics = row.granularMetrics.map(trimMetrics);
    }
    return out;
  });

  const pagination = paginationOf(response);
  const summary =
    isRecord(container) && isRecord(container.summary)
      ? (shapeMoney(container.summary) as Rec)
      : undefined;

  const truncated = allRows.length > kept.length;
  const incomplete = incompletePage(allRows.length, pagination);

  return {
    rows,
    returned: rows.length,
    ...(summary ? { summary } : {}),
    ...(pagination ? { pagination } : {}),
    ...(truncated
      ? {
          truncated: {
            returned: kept.length,
            available: allRows.length,
            note:
              `Apple returned ${allRows.length} rows; ${kept.length} are inlined here. Raise ` +
              `\`maxRows\`, or pass \`savePath\` to write the FULL report to disk — the file is ` +
              `never trimmed.`,
          },
        }
      : {}),
    ...(incomplete ? { incomplete } : {}),
    notes: [
      "Metrics that were zero are omitted, except impressions and localSpend.",
      ...(includeGranular
        ? []
        : ["Totals only. Pass includeGranular: true for per-period rows (much larger)."]),
      ...(fullMetadata
        ? []
        : ["Metadata is trimmed to identifying fields. Pass fullMetadata: true for everything."]),
    ],
  };
};
