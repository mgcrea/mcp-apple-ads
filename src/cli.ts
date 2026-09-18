#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { ZodError } from "zod";

import { BUILD_INFO } from "#/build-info";
import { isConfigured, loadConfig, setupInstructions } from "#/config";
import { createServer } from "#/server";

// Everything goes to stderr: stdout is the MCP protocol channel, and a stray
// log line there corrupts the stream.
const stderrLogger = {
  debug: (...args: unknown[]) => {
    if (process.env.APPLE_ADS_DEBUG) console.error("[apple-ads-mcp]", ...args);
  },
  warn: (...args: unknown[]) => console.error("[apple-ads-mcp]", ...args),
  error: (...args: unknown[]) => console.error("[apple-ads-mcp]", ...args),
};

/** Show a config mistake as its field messages, not 40 frames of zod internals. */
const describeFatal = (err: unknown): string => {
  if (err instanceof ZodError) {
    return err.issues
      .map((issue) => {
        const path = issue.path.join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("\n");
  }
  return err instanceof Error ? err.message : String(err);
};

const main = async (): Promise<void> => {
  stderrLogger.warn(
    `${BUILD_INFO.name}@${BUILD_INFO.version} (git ${BUILD_INFO.gitCommit} ${BUILD_INFO.gitCommitDate}, node ${process.version})`,
  );
  const config = loadConfig();
  const { server } = createServer({ config, logger: stderrLogger });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const ceilings = [
    config.maxDailyBudget === undefined ? undefined : `maxDailyBudget=${config.maxDailyBudget}`,
    config.maxBid === undefined ? undefined : `maxBid=${config.maxBid}`,
  ].filter(Boolean);
  stderrLogger.warn(
    `apple-ads-mcp connected (credentials=${isConfigured(config) ? "set" : "MISSING"}, ` +
      `writes=${config.allowWrites ? "ENABLED" : "disabled"}, ` +
      `adAccount=${config.adAccountId ?? "auto"}` +
      `${ceilings.length > 0 ? `, ${ceilings.join(", ")}` : ""})`,
  );
  if (config.allowWrites && ceilings.length === 0) {
    stderrLogger.warn(
      "writes are ENABLED with no spending ceiling. Consider APPLE_ADS_MAX_DAILY_BUDGET and " +
        "APPLE_ADS_MAX_BID — on this API a write is a purchase order.",
    );
  }
  for (const line of setupInstructions(config)) stderrLogger.warn(line);

  const shutdown = (signal: string): void => {
    stderrLogger.warn(`received ${signal}, shutting down`);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
};

main().catch((err: unknown) => {
  console.error(`[apple-ads-mcp] fatal: ${describeFatal(err)}`);
  process.exit(1);
});
