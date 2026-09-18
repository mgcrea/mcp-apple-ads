/** One entry of the Apple Ads `error.errors` array. */
export type AppleAdsErrorDetail = {
  messageCode?: string;
  message?: string;
  field?: string;
};

export class AppleAdsApiError extends Error {
  override readonly name = "AppleAdsApiError";
  readonly status: number;
  readonly errors: AppleAdsErrorDetail[] | unknown;

  constructor(message: string, opts: { status: number; errors?: AppleAdsErrorDetail[] | unknown }) {
    super(message);
    this.status = opts.status;
    this.errors = opts.errors;
  }
}

/**
 * Raised when the OAuth 2.0 exchange itself fails, which is a different problem
 * from an API call failing and has a different fix — the credentials or the
 * registered public key, not a role or a parameter.
 */
export class AppleAdsAuthError extends Error {
  override readonly name = "AppleAdsAuthError";
  readonly status: number | undefined;

  constructor(message: string, opts: { status?: number } = {}) {
    super(message);
    this.status = opts.status;
  }
}

/** Thrown when a write tool is reached while APPLE_ADS_ALLOW_WRITES is off. */
export class WritesDisabledError extends Error {
  override readonly name = "WritesDisabledError";

  constructor(what: string) {
    super(
      `${what} is a write and APPLE_ADS_ALLOW_WRITES is not set, so this server is read-only. ` +
        `Set APPLE_ADS_ALLOW_WRITES=1 and restart to enable it. Writes on this API spend real ` +
        `advertising budget, which is why the gate exists.`,
    );
  }
}

/**
 * A local check failed before anything was sent. Carries the state it read, so
 * the answer travels with the refusal instead of requiring another round trip.
 */
export class PreconditionError extends Error {
  override readonly name = "PreconditionError";
  readonly details: unknown;

  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}

/**
 * A requested budget or bid exceeds the configured ceiling.
 *
 * Its own class rather than a PreconditionError because it is the one refusal
 * that means "this would have spent more than you said you were willing to
 * spend" — worth being greppable in a log, and worth naming the variable that
 * relaxes it.
 */
export class BudgetCeilingError extends Error {
  override readonly name = "BudgetCeilingError";
  readonly details: unknown;

  constructor(what: string, requested: number, ceiling: number, envVar: string) {
    super(
      `${what} of ${requested} exceeds the configured ceiling of ${ceiling} (${envVar}). ` +
        `Nothing was sent. Raise or unset ${envVar} if this is intended.`,
    );
    this.details = { what, requested, ceiling, envVar };
  }
}

/** The login can reach no ad account, or the API refused the context entirely. */
export class AdAccountAccessError extends Error {
  override readonly name = "AdAccountAccessError";
  readonly details: unknown;

  constructor(message: string, details?: unknown) {
    super(message);
    this.details = details;
  }
}
