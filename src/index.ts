import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig, saveConfig } from "./config.js";
import { collectTask, readCollectedSection } from "./inbox.js";
import { readLedgerSummary } from "./ledger.js";
import { packTask } from "./packer.js";
import { resolveDesktopExecutable } from "./platform.js";
import { runHandoffTask } from "./runner.js";
import { truncateUtf8 } from "./security.js";

// Guardrail: NEVER allow accidental console.log to pollute MCP stdio JSON-RPC stream.
console.log = (...args: unknown[]) => {
  process.stderr.write(`[gemini-handoff] ${args.map(String).join(" ")}\n`);
};

// Crash-protection: capture unhandled errors cleanly so host MCP connection never crashes unexpectedly.
process.on("uncaughtException", (err) => {
  process.stderr.write(`[gemini-handoff] uncaughtException: ${err.stack || err.message}\n`);
});
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[gemini-handoff] unhandledRejection: ${String(reason)}\n`);
});

function formatToolResponse(payload: unknown, maxBytes: number, isError = false) {
  const json = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  const safeText = truncateUtf8(json, maxBytes);
  return {
    isError,
    content: [{ type: "text" as const, text: safeText }],
  };
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: "gemini-handoff",
    version: "0.1.0",
  });

  // 1. handoff_config
  server.tool(
    "handoff_config",
    "Get or update gemini-handoff plugin settings: enable/disable, mode (ask | manual | off), transport (desktop_auto | web_auto | gemini_cli | api | clipboard), Gemini desktop app path, CLI command, API model, and timeout.",
    {
      action: z.enum(["get", "set"]).default("get"),
      enabled: z.boolean().optional(),
      mode: z.enum(["ask", "manual", "off"]).optional(),
      transport: z.enum(["desktop_auto", "web_auto", "gemini_cli", "api", "clipboard"]).optional(),
      desktopAppPath: z.string().optional(),
      autoLaunchDesktop: z.boolean().optional(),
      defaultModelHint: z.string().optional(),
      cliCommand: z.string().optional(),
      apiModel: z.string().optional(),
      desktopTimeoutSec: z.number().int().min(15).max(600).optional(),
    },
    async (args) => {
      const cfg = loadConfig();
      try {
        if (args.action === "set") {
          const updated = saveConfig({
            ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
            ...(args.mode !== undefined ? { mode: args.mode } : {}),
            ...(args.transport !== undefined ? { transport: args.transport } : {}),
            ...(args.desktopAppPath !== undefined
              ? { desktopAppPath: args.desktopAppPath }
              : {}),
            ...(args.autoLaunchDesktop !== undefined
              ? { autoLaunchDesktop: args.autoLaunchDesktop }
              : {}),
            ...(args.defaultModelHint !== undefined
              ? { defaultModelHint: args.defaultModelHint }
              : {}),
            ...(args.cliCommand !== undefined ? { cliCommand: args.cliCommand } : {}),
            ...(args.apiModel !== undefined ? { apiModel: args.apiModel } : {}),
            ...(args.desktopTimeoutSec !== undefined
              ? { desktopTimeoutSec: args.desktopTimeoutSec }
              : {}),
          });
          const resolvedExe = resolveDesktopExecutable(updated.desktopAppPath);
          return formatToolResponse(
            {
              status: "updated",
              config: updated,
              desktopExecutableDetected: resolvedExe,
            },
            updated.limits.maxResponseBytes
          );
        }

        const resolvedExe = resolveDesktopExecutable(cfg.desktopAppPath);
        return formatToolResponse(
          {
            status: "ok",
            config: cfg,
            desktopExecutableDetected: resolvedExe,
          },
          cfg.limits.maxResponseBytes
        );
      } catch (err) {
        return formatToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          cfg.limits.maxResponseBytes,
          true
        );
      }
    }
  );

  // 2. handoff_run (primary zero-touch automated handoff)
  server.tool(
    "handoff_run",
    "One-shot zero-copy-paste handoff: reads local files directly from disk, dispatches to Gemini via configured transport (desktop_auto | web_auto | gemini_cli | api | clipboard), waits for the reply, saves full output to .handoff/inbox/, and returns ONLY a compact <=4KB summary + code section index.",
    {
      title: z.string().min(2).max(120),
      goal: z.string().min(10).max(4000),
      workspaceRoot: z.string().optional(),
      filePaths: z.array(z.string()).max(20).optional(),
      recommendedModel: z.string().max(80).optional(),
      expectedFormat: z
        .enum(["markdown", "code_blocks", "unified_diff", "json"])
        .optional(),
      constraints: z.array(z.string()).max(15).optional(),
      transport: z.enum(["desktop_auto", "web_auto", "gemini_cli", "api", "clipboard"]).optional(),
    },
    async (args) => {
      const cfg = loadConfig();
      try {
        const result = await runHandoffTask(args, cfg);
        return formatToolResponse(result, cfg.limits.maxResponseBytes);
      } catch (err) {
        return formatToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          cfg.limits.maxResponseBytes,
          true
        );
      }
    }
  );

  // 3. handoff_pack (manual / custom dispatch fallback)
  server.tool(
    "handoff_pack",
    "Zero-token-relay task packer: reads specified local files directly from disk (bypassing Antigravity context), applies size guardrails, writes to .handoff/outbox, copies to clipboard, and optionally launches Gemini Desktop.",
    {
      title: z.string().min(2).max(120),
      goal: z.string().min(10).max(4000),
      workspaceRoot: z.string().optional(),
      filePaths: z.array(z.string()).max(20).optional(),
      recommendedModel: z.string().max(80).optional(),
      expectedFormat: z
        .enum(["markdown", "code_blocks", "unified_diff", "json"])
        .optional(),
      constraints: z.array(z.string()).max(15).optional(),
      copyToClipboard: z.boolean().optional(),
      launchDesktop: z.boolean().optional(),
    },
    async (args) => {
      const cfg = loadConfig();
      try {
        const result = await packTask(args, cfg);
        return formatToolResponse(result, cfg.limits.maxResponseBytes);
      } catch (err) {
        return formatToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          cfg.limits.maxResponseBytes,
          true
        );
      }
    }
  );

  // 3. handoff_collect
  server.tool(
    "handoff_collect",
    "Collects Gemini Desktop/Web reply from clipboard or inbox file, saves full raw reply locally, and returns ONLY a compact summary + structured code section index (strictly capped to protect Antigravity token budget).",
    {
      taskId: z.string().min(3).max(64),
      source: z.enum(["clipboard", "file", "text"]).optional(),
      rawText: z.string().optional(),
      workspaceRoot: z.string().optional(),
    },
    async (args) => {
      const cfg = loadConfig();
      try {
        const result = await collectTask(args, cfg);
        return formatToolResponse(result, cfg.limits.maxResponseBytes);
      } catch (err) {
        return formatToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          cfg.limits.maxResponseBytes,
          true
        );
      }
    }
  );

  // 4. handoff_read_section
  server.tool(
    "handoff_read_section",
    "Reads a single parsed code block or diff section (e.g. S1, S2) from a collected handoff task on demand, avoiding loading unnecessary prose into Antigravity.",
    {
      taskId: z.string().min(3).max(64),
      sectionId: z.string().min(2).max(16),
      workspaceRoot: z.string().optional(),
    },
    async (args) => {
      const cfg = loadConfig();
      try {
        const result = readCollectedSection(args, cfg);
        // Section reads get their own bounded budget (larger than summary cap, still hard-capped)
        return formatToolResponse(result, cfg.limits.maxSectionReadBytes + 1024);
      } catch (err) {
        return formatToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          cfg.limits.maxResponseBytes,
          true
        );
      }
    }
  );

  // 5. handoff_stats
  server.tool(
    "handoff_stats",
    "Shows cumulative Token ROI ledger statistics (input tokens bypassed, output tokens compressed, estimated net tokens saved) and recent handoff tasks.",
    {
      limit: z.number().int().min(1).max(50).optional(),
    },
    async (args) => {
      const cfg = loadConfig();
      try {
        const summary = readLedgerSummary(args.limit ?? 10);
        return formatToolResponse(summary, cfg.limits.maxResponseBytes);
      } catch (err) {
        return formatToolResponse(
          { error: err instanceof Error ? err.message : String(err) },
          cfg.limits.maxResponseBytes,
          true
        );
      }
    }
  );

  return server;
}

async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[gemini-handoff] MCP server connected via stdio.\n");
}

// Run only when invoked directly as entrypoint
function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const resolvedArg = pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;
    const resolvedSelf = pathToFileURL(fs.realpathSync(new URL(import.meta.url))).href;
    return resolvedArg === resolvedSelf;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectExecution()) {
  main().catch((err) => {
    process.stderr.write(`[gemini-handoff] Fatal startup error: ${String(err)}\n`);
    process.exitCode = 1;
  });
}
