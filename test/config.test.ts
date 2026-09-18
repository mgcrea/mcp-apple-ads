import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isConfigured, loadConfig, resolvePrivateKey, setupInstructions } from "#/config";
import { ABSENT_CONFIG, CREDS } from "#test/helpers";

const tmpFile = (name: string, body: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "apple-ads-test-"));
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
};

describe("loadConfig", () => {
  it("defaults to the Platform API host", () => {
    expect(loadConfig({}, ABSENT_CONFIG).baseUrl).toBe("https://api.ads.apple.com/v1");
  });

  it("treats a missing config file as contributing nothing", () => {
    expect(loadConfig({}, ABSENT_CONFIG).clientId).toBeUndefined();
  });

  it("reads credentials from the environment", () => {
    const config = loadConfig(CREDS, ABSENT_CONFIG);
    expect(isConfigured(config)).toBe(true);
    expect(config.adAccountId).toBe("5555555");
    expect(config.adAccountSource).toBe("environment");
  });

  it("is not configured when only some credentials are set", () => {
    expect(isConfigured(loadConfig({ APPLE_ADS_CLIENT_ID: "x" }, ABSENT_CONFIG))).toBe(false);
  });

  /** Env beats file per field, so a one-off override works without editing the file. */
  it("prefers the environment over the config file, field by field", () => {
    const path = tmpFile(
      "config.json",
      JSON.stringify({ clientId: "from-file", teamId: "file-team", allowWrites: true }),
    );
    const config = loadConfig(
      { APPLE_ADS_CLIENT_ID: "from-env", APPLE_ADS_ALLOW_WRITES: "0" },
      path,
    );

    expect(config.clientId).toBe("from-env");
    expect(config.teamId).toBe("file-team");
    expect(config.allowWrites).toBe(false);
  });

  it("rejects an unknown key in the config file rather than ignoring it", () => {
    const path = tmpFile("config.json", JSON.stringify({ clientID: "typo" }));
    expect(() => loadConfig({}, path)).toThrow(/not valid/);
  });

  it("names the path when the config file is not JSON", () => {
    const path = tmpFile("config.json", "{nope");
    expect(() => loadConfig({}, path)).toThrow(new RegExp(path.replace(/[/\\]/g, "\\$&")));
  });

  it("parses the spending ceilings as numbers", () => {
    const config = loadConfig(
      { ...CREDS, APPLE_ADS_MAX_DAILY_BUDGET: "250.5", APPLE_ADS_MAX_BID: "3" },
      ABSENT_CONFIG,
    );
    expect(config.maxDailyBudget).toBe(250.5);
    expect(config.maxBid).toBe(3);
  });

  it("treats an empty env var as unset", () => {
    expect(loadConfig({ APPLE_ADS_CLIENT_ID: "  " }, ABSENT_CONFIG).clientId).toBeUndefined();
  });

  it("defaults writes to off", () => {
    expect(loadConfig(CREDS, ABSENT_CONFIG).allowWrites).toBe(false);
  });
});

describe("resolvePrivateKey", () => {
  it("reads an inline PEM", () => {
    expect(resolvePrivateKey({ APPLE_ADS_PRIVATE_KEY: "pem-body" })).toBe("pem-body");
  });

  it("reads a key file", () => {
    const path = tmpFile("key.pem", "file-pem-body");
    expect(resolvePrivateKey({ APPLE_ADS_PRIVATE_KEY_PATH: path })).toBe("file-pem-body");
  });

  it("refuses both within one source", () => {
    expect(() =>
      resolvePrivateKey({ APPLE_ADS_PRIVATE_KEY: "a", APPLE_ADS_PRIVATE_KEY_PATH: "/b" }),
    ).toThrow(/only one/);
  });

  /** An env inline key overriding a file path is not a conflict, just an override. */
  it("lets the environment override the config file", () => {
    expect(resolvePrivateKey({ APPLE_ADS_PRIVATE_KEY: "env" }, { privateKeyPath: "/x" })).toBe(
      "env",
    );
  });

  it("names the path when the key file cannot be read", () => {
    expect(() => resolvePrivateKey({ APPLE_ADS_PRIVATE_KEY_PATH: "/nope/key.pem" })).toThrow(
      /Could not read the private key/,
    );
  });

  /** Unconfigured is a state to report, not a reason to crash at startup. */
  it("returns undefined rather than throwing when nothing is set", () => {
    expect(resolvePrivateKey({})).toBeUndefined();
  });
});

describe("setupInstructions", () => {
  it("is empty once configured", () => {
    expect(setupInstructions(loadConfig(CREDS, ABSENT_CONFIG))).toEqual([]);
  });

  it("names exactly what is missing", () => {
    const text = setupInstructions(
      loadConfig({ APPLE_ADS_CLIENT_ID: "x", APPLE_ADS_TEAM_ID: "y" }, ABSENT_CONFIG),
    ).join(" ");

    expect(text).toContain("APPLE_ADS_KEY_ID");
    expect(text).toContain("APPLE_ADS_PRIVATE_KEY");
    expect(text).not.toContain("Missing: APPLE_ADS_CLIENT_ID");
  });

  /** The first wrong assumption anyone makes: that an existing .p8 will work. */
  it("warns that App Store Connect keys do not work here", () => {
    const text = setupInstructions(loadConfig({}, ABSENT_CONFIG)).join(" ");
    expect(text).toContain("NOT App Store Connect");
    expect(text).toContain("ads.apple.com");
  });

  /**
   * The Public Key field does not exist for an Account Admin — that role sees a
   * "Manage API Access" table instead. Someone signed in as Admin concludes the
   * feature is missing and goes looking in Apple Business Manager, whose
   * similar "Add API Account" flow issues a key that cannot work here.
   */
  it("warns that an Account Admin has no Public Key field", () => {
    const text = setupInstructions(loadConfig({}, ABSENT_CONFIG)).join(" ");
    expect(text).toContain("Account Admin has NO Public Key field");
    expect(text).toContain("User Management");
  });

  it("warns that a Business Manager key is not an Apple Ads key", () => {
    const text = setupInstructions(loadConfig({}, ABSENT_CONFIG)).join(" ");
    expect(text).toContain("BUSINESSAPI.");
  });
});
