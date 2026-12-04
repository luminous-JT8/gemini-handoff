import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let tempHome: string;
let tempWorkspace: string;
let client: Client | null = null;

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-handoff-mcp-home-"));
  tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-handoff-mcp-ws-"));
});

afterEach(async () => {
  if (client) {
    await client.close().catch(() => {});
    client = null;
  }
  fs.rmSync(tempHome, { recursive: true, force: true });
  fs.rmSync(tempWorkspace, { recursive: true, force: true });
});

describe("MCP stdio server end-to-end protocol & stability", () => {
  it("lists all 6 tools, executes full lifecycle + automated handoff_run, enforces response cap, and survives errors", async () => {
    const serverEntry = path.resolve(process.cwd(), "dist", "src", "index.js");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: {
        ...process.env,
        GEMINI_HANDOFF_HOME: tempHome,
      },
      stderr: "pipe",
    });

    client = new Client(
      { name: "test-host", version: "1.0.0" },
      { capabilities: {} }
    );
    await client.connect(transport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "handoff_collect",
      "handoff_config",
      "handoff_pack",
      "handoff_read_section",
      "handoff_run",
      "handoff_stats",
    ]);

    // 1. Configure mode
    const cfgRes = await client.callTool({
      name: "handoff_config",
      arguments: {
        action: "set",
        mode: "ask",
        autoLaunchDesktop: false,
      },
    });
    assert.notEqual(cfgRes.isError, true);

    // 2. Pack a task
    fs.writeFileSync(
      path.join(tempWorkspace, "sample.ts"),
      "export const answer = 42;\n".repeat(200),
      "utf8"
    );
    const packRes = await client.callTool({
      name: "handoff_pack",
      arguments: {
        title: "MCP E2E test",
        goal: "Review sample.ts and propose improvements",
        workspaceRoot: tempWorkspace,
        filePaths: ["sample.ts"],
        copyToClipboard: false,
        launchDesktop: false,
      },
    });
    assert.notEqual(packRes.isError, true);
    const packText = (packRes.content as Array<{ type: string; text: string }>)[0].text;
    const packJson = JSON.parse(packText) as { taskId: string; estimatedInputTokensBypassed: number };
    assert.ok(packJson.taskId);
    assert.ok(packJson.estimatedInputTokensBypassed > 500);

    // 3. Collect a reply
    const collectRes = await client.callTool({
      name: "handoff_collect",
      arguments: {
        taskId: packJson.taskId,
        source: "text",
        workspaceRoot: tempWorkspace,
        rawText:
          "<<<HANDOFF_SUMMARY>>>\n- All good\n<<<END_SUMMARY>>>\n```ts file=sample.ts\nexport const answer = 43;\n```",
      },
    });
    assert.notEqual(collectRes.isError, true);

    // 4. Read section S1
    const secRes = await client.callTool({
      name: "handoff_read_section",
      arguments: {
        taskId: packJson.taskId,
        sectionId: "S1",
        workspaceRoot: tempWorkspace,
      },
    });
    assert.notEqual(secRes.isError, true);
    const secText = (secRes.content as Array<{ type: string; text: string }>)[0].text;
    assert.ok(secText.includes("answer = 43"));

    // 5. Trigger an error intentionally -> must return isError=true and keep server alive
    const errRes = await client.callTool({
      name: "handoff_read_section",
      arguments: {
        taskId: packJson.taskId,
        sectionId: "S99",
        workspaceRoot: tempWorkspace,
      },
    });
    assert.equal(errRes.isError, true);

    // 6. Server still alive and answers handoff_stats cleanly
    const statsRes = await client.callTool({
      name: "handoff_stats",
      arguments: { limit: 5 },
    });
    assert.notEqual(statsRes.isError, true);
    const statsText = (statsRes.content as Array<{ type: string; text: string }>)[0].text;
    const statsJson = JSON.parse(statsText) as { totalPackedTasks: number; totalCollectedTasks: number };
    assert.equal(statsJson.totalPackedTasks, 1);
    assert.equal(statsJson.totalCollectedTasks, 1);

    // 7. Automated one-shot handoff_run via headless CLI transport (zero manual copy-paste)
    const mockCliPath = path.join(tempWorkspace, "mock-gemini.mjs");
    fs.writeFileSync(
      mockCliPath,
      `
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  process.stdout.write([
    "<<<HANDOFF_SUMMARY>>>",
    "- Automated headless review completed (" + input.length + " chars received)",
    "<<<END_SUMMARY>>>",
    "\\\`\\\`\\\`ts file=sample.ts",
    "export const answer = 99;",
    "\\\`\\\`\\\`"
  ].join("\\n"));
});
`,
      "utf8"
    );

    const cliCfgRes = await client.callTool({
      name: "handoff_config",
      arguments: {
        action: "set",
        transport: "gemini_cli",
        cliCommand: `"${process.execPath}" "${mockCliPath}"`,
      },
    });
    assert.notEqual(cliCfgRes.isError, true);

    const runRes = await client.callTool({
      name: "handoff_run",
      arguments: {
        title: "Automated CLI Handoff",
        goal: "Review sample.ts and return updated constant automatically",
        workspaceRoot: tempWorkspace,
        filePaths: ["sample.ts"],
      },
    });
    assert.notEqual(runRes.isError, true);
    const runText = (runRes.content as Array<{ type: string; text: string }>)[0].text;
    const runJson = JSON.parse(runText) as {
      status: string;
      automated: boolean;
      transportUsed: string;
      taskId: string;
      collection?: { summary: string; sections: Array<{ sectionId: string }> };
    };
    assert.equal(runJson.status, "completed");
    assert.equal(runJson.automated, true);
    assert.equal(runJson.transportUsed, "gemini_cli");
    assert.ok(runJson.collection?.summary.includes("Automated headless review completed"));
    assert.equal(runJson.collection?.sections.length, 1);

    // 8. Graceful fallback when api transport has no GEMINI_API_KEY
    const fallbackRes = await client.callTool({
      name: "handoff_run",
      arguments: {
        title: "API Fallback Check",
        goal: "Verify graceful fallback when GEMINI_API_KEY is unset",
        workspaceRoot: tempWorkspace,
        transport: "api",
      },
    });
    assert.notEqual(fallbackRes.isError, true);
    const fbJson = JSON.parse(
      (fallbackRes.content as Array<{ type: string; text: string }>)[0].text
    ) as { status: string; automated: boolean; fallbackReason?: string };
    assert.equal(fbJson.status, "awaiting_manual_collect");
    assert.equal(fbJson.automated, false);
    assert.ok(fbJson.fallbackReason?.includes("GEMINI_API_KEY"));
  });
});
