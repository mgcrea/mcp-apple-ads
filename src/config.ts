import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

/**
 * Apple's own default, from `DEFAULT_BASE_URL` in the first-party SDK
 * (`@apple/apple-ads-platform`). Note the trailing slash is dropped here — this
 * client joins paths with a leading `/`.
 */
export const DEFAULT_BASE_URL = "https://api.ads.apple.com/v1";

/**
 * The OAuth 2.0 token host. Identical to the JWT `aud` claim, which is why
 * Apple's SDK derives one from the other rather than configuring both.
 */
export const DEFAULT_AUTH_BASE_URL = "https://appleid.apple.com";

const ConfigSchema = z
  .object({
    baseUrl: z.url().default(DEFAULT_BASE_URL),
    authBaseUrl: z.url().default(DEFAULT_AUTH_BASE_URL),
    clientId: z.string().min(1).optional(),
    teamId: z.string().min(1).optional(),
    keyId: z.string().min(1).optional(),
    privateKey: z.string().min(1).optional(),
    adAccountId: z.string().min(1).optional(),
    /**
     * Where `adAccountId` came from. Exists so "I changed the env var and
     * nothing happened" is diagnosable from apple_ads_auth_status rather than by
     * bisecting the config — the same reasoning as `vendorNumberSource` in
     * mcp-appstore-connect.
     */
    adAccountSource: z.enum(["environment", "file"]).optional(),
    allowWrites: z.boolean().default(false),
    /**
     * Ceilings, in MAJOR currency units, on any budget or bid a write tool may
     * set. Unset means no ceiling. These are a real safety control, not a
     * nicety: on this API a write is a purchase order.
     */
    maxDailyBudget: z.number().positive().optional(),
    maxBid: z.number().positive().optional(),
    maxRetries: z.number().int().nonnegative().max(10).default(3),
    debug: z.boolean().default(false),
  })
  .strict()
  .superRefine((_cfg, _ctx) => {
    // Deliberately NOT an error when no credentials are set. An MCP server that
    // exits on startup shows up in the client as a bare "Connection closed",
    // with stderr swallowed — so the one message that would have explained the
    // problem never reaches anyone. Report it through apple_ads_auth_status instead.
  });

export type Config = z.infer<typeof ConfigSchema>;

/**
 * The config file's own schema. `.strict()` so a typo'd key is an error that
 * names itself, rather than a setting that silently does nothing.
 */
const FileConfigSchema = z
  .object({
    clientId: z.string().min(1).optional(),
    teamId: z.string().min(1).optional(),
    keyId: z.string().min(1).optional(),
    privateKey: z.string().min(1).optional(),
    privateKeyPath: z.string().min(1).optional(),
    adAccountId: z.string().min(1).optional(),
    allowWrites: z.boolean().optional(),
    maxDailyBudget: z.number().positive().optional(),
    maxBid: z.number().positive().optional(),
    maxRetries: z.number().int().nonnegative().max(10).optional(),
    baseUrl: z.url().optional(),
  })
  .strict();

export type FileConfig = z.infer<typeof FileConfigSchema>;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Maps "" to undefined, so an empty env var means "unset" rather than "empty". */
const trimmed = (value: string | undefined): string | undefined => {
  const t = value?.trim();
  return t ? t : undefined;
};

const parseBool = (value: string | undefined): boolean | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  return ["1", "true", "yes", "on"].includes(t.toLowerCase());
};

const parseIntOpt = (value: string | undefined): number | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  const n = Number(t);
  return Number.isInteger(n) ? n : undefined;
};

const parseFloatOpt = (value: string | undefined): number | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
};

const expandTilde = (path: string): string =>
  path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

const resolveConfigPath = (env: NodeJS.ProcessEnv): string => {
  const explicit = trimmed(env.APPLE_ADS_CONFIG);
  if (explicit) return expandTilde(explicit);
  const base = trimmed(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
  return join(expandTilde(base), "apple-ads", "config.json");
};

/**
 * This file sits next to a path to a private key, so being readable by other
 * users is worth saying out loud. A warning and not an error: refusing to start
 * would be a worse trade for someone on a single-user machine.
 */
const warnIfGroupReadable = (path: string): void => {
  if (process.platform === "win32") return; // mode bits mean nothing here
  try {
    if (statSync(path).mode & 0o077) {
      process.stderr.write(
        `[apple-ads] ${path} is readable by other users. Run: chmod 600 ${path}\n`,
      );
    }
  } catch {
    // Not worth failing startup over; the read below reports anything that matters.
  }
};

/**
 * Read the config file, treating "absent" as "contributes nothing". Every other
 * failure throws and names the path, so a malformed file is never mistaken for
 * a missing one — that confusion sends you hunting for credentials that were
 * sitting right there.
 */
const readConfigFile = (path: string): FileConfig => {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Could not read the config file (${path}): ${message(err)}`, { cause: err });
  }

  warnIfGroupReadable(path);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`The config file (${path}) is not valid JSON: ${message(err)}`, { cause: err });
  }

  const result = FileConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new Error(`The config file (${path}) is not valid: ${issues}`);
  }
  return result.data;
};

/**
 * Resolve the EC private key from an inline PEM (handy for Docker/CI secrets) or
 * a file path. Exactly one must be set.
 *
 * Whichever source names a key wins outright: an inline PEM in the environment
 * is not a conflict with a `privateKeyPath` in the config file, it simply
 * overrides it. Only naming both *within one source* is a genuine ambiguity.
 *
 * NOTE this is NOT an App Store Connect `.p8`, nor an Apple Business Manager
 * key. Apple Ads keys are generated locally with openssl and only the PUBLIC
 * half is registered at ads.apple.com, so a lost key is regenerable. Three
 * Apple consoles issue similar-looking EC keys and none of them interoperate.
 */
export const resolvePrivateKey = (
  env: NodeJS.ProcessEnv,
  file: FileConfig = {},
): string | undefined => {
  const fromEnv = {
    inline: trimmed(env.APPLE_ADS_PRIVATE_KEY),
    path: trimmed(env.APPLE_ADS_PRIVATE_KEY_PATH),
    inlineLabel: "APPLE_ADS_PRIVATE_KEY (inline PEM)",
    pathLabel: "APPLE_ADS_PRIVATE_KEY_PATH (file path)",
  };
  const fromFile = {
    inline: file.privateKey,
    path: file.privateKeyPath,
    inlineLabel: "privateKey (inline PEM)",
    pathLabel: "privateKeyPath (file path)",
  };
  const source = (fromEnv.inline ?? fromEnv.path) ? fromEnv : fromFile;

  if (source.inline && source.path) {
    throw new Error(`Set only one of ${source.inlineLabel} or ${source.pathLabel}, not both.`);
  }
  if (source.inline) return source.inline;
  if (source.path) {
    const path = expandTilde(source.path);
    try {
      return readFileSync(path, "utf8");
    } catch (err) {
      throw new Error(`Could not read the private key (${path}): ${message(err)}`, { cause: err });
    }
  }
  // Deliberately not a throw. A missing key means "unconfigured", which the
  // server reports through apple_ads_auth_status; exiting here would surface in
  // the client as a bare "Connection closed" with this explanation swallowed.
  return undefined;
};

/**
 * Environment first, config file second, **per field** — not whole-source.
 * Docker and CI inject the environment and must keep working untouched, while a
 * one-off `APPLE_ADS_ALLOW_WRITES=0` still has to override a file that says
 * `true`. Merging field by field is the only rule that gives both.
 */
export const loadConfig = (
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = resolveConfigPath(env),
): Config => {
  const file = readConfigFile(configPath);
  const envAccount = trimmed(env.APPLE_ADS_AD_ACCOUNT_ID);
  return ConfigSchema.parse({
    baseUrl: trimmed(env.APPLE_ADS_API_URL) ?? file.baseUrl,
    authBaseUrl: trimmed(env.APPLE_ADS_AUTH_URL),
    clientId: trimmed(env.APPLE_ADS_CLIENT_ID) ?? file.clientId,
    teamId: trimmed(env.APPLE_ADS_TEAM_ID) ?? file.teamId,
    keyId: trimmed(env.APPLE_ADS_KEY_ID) ?? file.keyId,
    privateKey: resolvePrivateKey(env, file),
    adAccountId: envAccount ?? file.adAccountId,
    adAccountSource: envAccount ? "environment" : file.adAccountId ? "file" : undefined,
    allowWrites: parseBool(env.APPLE_ADS_ALLOW_WRITES) ?? file.allowWrites,
    maxDailyBudget: parseFloatOpt(env.APPLE_ADS_MAX_DAILY_BUDGET) ?? file.maxDailyBudget,
    maxBid: parseFloatOpt(env.APPLE_ADS_MAX_BID) ?? file.maxBid,
    maxRetries: parseIntOpt(env.APPLE_ADS_MAX_RETRIES) ?? file.maxRetries,
    debug: parseBool(env.APPLE_ADS_DEBUG),
  });
};

/**
 * All four credential fields are needed to mint a client secret, so "configured"
 * is all-or-nothing rather than per-field. A partial set is the common failure
 * and setupInstructions() names exactly which piece is missing.
 */
export const isConfigured = (config: Config): boolean =>
  Boolean(config.clientId && config.teamId && config.keyId && config.privateKey);

/** Returned by apple_ads_auth_status and printed to stderr at startup. */
export const setupInstructions = (config: Config): string[] => {
  if (isConfigured(config)) return [];

  const missing = [
    config.clientId ? undefined : "APPLE_ADS_CLIENT_ID",
    config.teamId ? undefined : "APPLE_ADS_TEAM_ID",
    config.keyId ? undefined : "APPLE_ADS_KEY_ID",
    config.privateKey ? undefined : "APPLE_ADS_PRIVATE_KEY (or APPLE_ADS_PRIVATE_KEY_PATH)",
  ].filter((v): v is string => v !== undefined);

  return [
    `Not configured. Missing: ${missing.join(", ")}.`,
    "These are Apple Ads credentials, NOT App Store Connect ones — a .p8 from " +
      "appstoreconnect.apple.com will not work here.",
    "1. Generate an EC P-256 key pair locally:",
    "     openssl ecparam -genkey -name prime256v1 -noout -out apple-ads-private.pem",
    "     openssl ec -in apple-ads-private.pem -pubout -out apple-ads-public.pem",
    "2. At ads.apple.com go to Account Settings -> User Management and invite a user " +
      "with an API role (API Account Manager, or API Account Read Only for reads).",
    "   THE TRAP: an Account Admin has NO Public Key field — that role sees only a " +
      "'Manage API Access' table. You must invite an API-role user (yourself is fine) " +
      "and sign in AS that user before the field exists.",
    "3. Signed in as the API user, go to Account Settings -> API and paste the PUBLIC " +
      "key. Apple then prints clientId, teamId and keyId above the field.",
    "4. Set APPLE_ADS_CLIENT_ID, APPLE_ADS_TEAM_ID, APPLE_ADS_KEY_ID and " +
      "APPLE_ADS_PRIVATE_KEY_PATH (or APPLE_ADS_PRIVATE_KEY with the PEM inline), then restart.",
    "The private key never leaves your machine: only the public half is registered, so " +
      "a lost key is regenerable rather than unrecoverable.",
    "NOTE Apple Business Manager (business.apple.com) has a similar-looking 'Add API " +
      "Account' flow that hands you a downloadable private key. That is a DIFFERENT " +
      "service and its key will not authenticate here — its clientId starts BUSINESSAPI., " +
      "not SEARCHADS.",
    "Writes are off until APPLE_ADS_ALLOW_WRITES=1, and the API account's own access " +
      "level is the harder limit. Consider setting APPLE_ADS_MAX_DAILY_BUDGET and " +
      "APPLE_ADS_MAX_BID as spending ceilings.",
  ];
};
