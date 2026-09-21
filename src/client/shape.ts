// The context-window layer. Apple's envelopes are built for generated clients,
// not for models: passed through whole they cost a large multiple of the tokens
// the content is worth, and they hide a string-typed currency amount that a
// model will happily do arithmetic on.
//
// List tools return the summarized form plus the pagination block; get_* tools
// return the full object, because that is the point of a get.

type Rec = Record<string, unknown>;

export const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Apple's offset pagination block: `{offset, pageSize, totalCount}`. */
export type Pagination = { offset?: number; pageSize?: number; totalCount?: number };

export const paginationOf = (response: unknown): Pagination | undefined => {
  if (!isRecord(response) || !isRecord(response.pagination)) return undefined;
  const { offset, pageSize, totalCount } = response.pagination;
  return {
    ...(typeof offset === "number" ? { offset } : {}),
    ...(typeof pageSize === "number" ? { pageSize } : {}),
    ...(typeof totalCount === "number" ? { totalCount } : {}),
  };
};

/** The `result` of a single-object response, money already shaped. */
export const resultOf = (response: unknown): unknown =>
  shapeMoney(isRecord(response) && "result" in response ? response.result : response);

/**
 * The rows of a query response, money already shaped.
 *
 * Two envelopes: most lists answer `{result: [...]}`, but the insight
 * endpoints (search-term popularity, impression share) answer
 * `{result: {rows: [...]}}` — a container, like the reports. Apple's SDK
 * models the second as `*ResultContainer`. Read as the first it yields zero
 * rows and no error, which reads as "no data for that market" — found live,
 * when a query for France came back empty and the raw body held 60 rows.
 */
export const resultsOf = (response: unknown): unknown[] => {
  const result = isRecord(response) ? response.result : undefined;
  if (Array.isArray(result)) return shapeMoney(result) as unknown[];
  if (isRecord(result) && Array.isArray(result.rows)) return shapeMoney(result.rows) as unknown[];
  return [];
};

/**
 * Whether this page is only part of the collection, and by how much.
 *
 * Apple puts the full count in `pagination.totalCount` and quietly caps `result`
 * at `pageSize`. Nothing in the rows says they are a subset, so a caller reading
 * a full page concludes the collection is what it can see — and then reports
 * something as absent because it fell off the end.
 *
 * Ported from mcp-appstore-connect, where the same gap made a capped build list
 * read as "half the upload never landed". The failure is worse here: a capped
 * keyword page read as "this ad group has no keywords" leads to adding keywords
 * that already exist, which costs money rather than just time.
 */
export const incompletePage = (
  returned: number,
  pagination: Pagination | undefined,
): Rec | undefined => {
  const total = pagination?.totalCount;
  const offset = pagination?.offset ?? 0;
  if (typeof total !== "number") return undefined;
  const missing = total - (offset + returned);
  if (missing <= 0) return undefined;
  return {
    returned,
    total,
    missing,
    note:
      `This page holds ${returned} of ${total} (offset ${offset}); ${missing} did not fit. Do NOT ` +
      `read anything as absent because it is not here — raise \`limit\`, narrow the filter, or ` +
      `page on with \`offset\`.`,
  };
};

/**
 * Summarize a query response: the rows, the pagination block, and an
 * `incomplete` note when the page is a subset.
 */
export const summarizeResponse = (response: unknown): Rec => {
  const data = resultsOf(response);
  const pagination = paginationOf(response);
  const incomplete = incompletePage(data.length, pagination);
  return {
    data,
    ...(pagination ? { pagination } : {}),
    ...(incomplete ? { incomplete } : {}),
  };
};

/** The `{offset, pageSize}` to pass to fetch the next page, or undefined at the end. */
export const nextPage = (pagination: Pagination | undefined): Rec | undefined => {
  const { offset = 0, pageSize, totalCount } = pagination ?? {};
  if (typeof pageSize !== "number" || typeof totalCount !== "number") return undefined;
  const next = offset + pageSize;
  return next < totalCount ? { offset: next, pageSize } : undefined;
};

/**
 * Flatten `GET /acls` into the `{id, name, orgId, roles}` rows a caller wants.
 *
 * `/acls` is the one endpoint that does NOT follow the `{result: [...]}` shape
 * every other list uses. It answers
 *
 *   {"result": {"acls": [{"roles": ["API Campaign Manager"],
 *                         "adAccount": {"id": …, "name": …, "orgId": …}}]}}
 *
 * — an object wrapping a named array, with the account nested a level down and
 * the roles beside it rather than on it. Apple's own SDK types declare the
 * `AclAdAccount` member but leave the response wrapper empty, so nothing static
 * reveals this; it took a live call. Read as an ordinary list it yields zero
 * rows, and zero rows here reads as "this key can reach no ad account" — a
 * wrong and very discouraging answer to give someone whose setup is fine.
 */
export const aclAccountsOf = (response: unknown): Rec[] => {
  const result = isRecord(response) ? response.result : undefined;
  const acls = isRecord(result) && Array.isArray(result.acls) ? result.acls : undefined;
  // Tolerate a flat array too, in case Apple ever normalises this endpoint.
  const rows = acls ?? (Array.isArray(result) ? result : []);
  return rows.filter(isRecord).map((entry) => {
    const account = isRecord(entry.adAccount) ? entry.adAccount : entry;
    return {
      id: account.id,
      name: account.name,
      orgId: account.orgId,
      ...(entry.roles !== undefined ? { roles: entry.roles } : {}),
    };
  });
};

/**
 * Split a bulk operation's per-item results into the objects that were created
 * and the items that were refused.
 *
 * The bulk endpoints (`/keywords/bulk-create`, `bulk-update`, the negative
 * keyword pair) answer `{result: [{result: <object>, correlationId, operation,
 * success}]}` — one envelope per item, nested one level deeper than an ordinary
 * list. Read with `resultsOf` that yields the envelopes, not the keywords, and a
 * failed item hides among the successes. Surfaced as two lists so a partial
 * outcome is a statement rather than something to notice.
 */
export const bulkItemsOf = (response: unknown): { succeeded: unknown[]; failed: Rec[] } => {
  const items = isRecord(response) && Array.isArray(response.result) ? response.result : [];
  const succeeded: unknown[] = [];
  const failed: Rec[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (item.success === false) {
      failed.push({ correlationId: item.correlationId, error: item.error ?? item });
    } else {
      succeeded.push(shapeMoney(item.result ?? item));
    }
  }
  return { succeeded, failed };
};

/** Apple's `Money`: an amount as a STRING, with up to two decimal places. */
const isMoney = (value: unknown): value is { amount: string; currency?: string | null } => {
  if (!isRecord(value)) return false;
  if (typeof value.amount !== "string") return false;
  return Object.keys(value).every((k) => k === "amount" || k === "currency");
};

/**
 * Turn every `Money` in a payload into a numeric amount, and unwrap the
 * single-key `{value: Money}` envelopes Apple wraps budgets and bids in.
 *
 * A string-typed currency amount is the kind of field a model reads straight
 * past and then does arithmetic on — `"50.00" * 2` is not 100. Converting on the
 * way out is cheaper than hoping every caller remembers. The currency travels
 * with the number rather than being dropped, because a bare 50 is not a budget.
 *
 * Writing goes the other way through `toMoney`, which is the only place an
 * amount becomes a string again.
 */
export const shapeMoney = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(shapeMoney);
  if (!isRecord(value)) return value;

  if (isMoney(value)) {
    const amount = Number(value.amount);
    return {
      amount: Number.isFinite(amount) ? amount : value.amount,
      ...(value.currency ? { currency: value.currency } : {}),
    };
  }

  const out: Rec = {};
  for (const [key, raw] of Object.entries(value)) {
    // `{value: Money}` carries no information the key does not already give.
    if (isRecord(raw) && Object.keys(raw).length === 1 && isMoney(raw.value)) {
      out[key] = shapeMoney(raw.value);
      continue;
    }
    out[key] = shapeMoney(raw);
  }
  return out;
};

/**
 * Build Apple's `Money` from a number in major units.
 *
 * `.toFixed(2)` and not `String(n)`: Apple accepts at most two decimal places,
 * and a JS number serialised directly can carry more (0.1 + 0.2) or fewer (50.1
 * for 50.10). This is the money equivalent of the micro-units trap the X server
 * guards — a wrong amount is not something anyone catches by reading it back.
 */
export const toMoney = (amount: number, currency?: string): Rec => ({
  amount: amount.toFixed(2),
  ...(currency ? { currency } : {}),
});
