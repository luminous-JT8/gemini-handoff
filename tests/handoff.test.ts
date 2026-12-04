import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { loadConfig, saveConfig } from "../src/config.js";
import { collectTask, readCollectedSection } from "../src/inbox.js";
import { readLedgerSummary } from "../src/ledger.js";
import { packTask } from "../src/packer.js";
import { resolveDesktopExecutable } from "../src/platform.js";
import { assertPathWithinRoot, truncateUtf8 } from "../src/security.js";

let tempHome: string;
let tempWorkspace: string;
const prevHome = process.env.GEMINI_HANDOFF_HOME;

beforeEach(() => {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-handoff-home-"));
  tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-handoff-ws-"));
  process.env.GEMINI_HANDOFF_HOME = tempHome;
});

afterEach(() => {
  if (prevHome === undefined) {
    delete process.env.GEMINI_HANDOFF_HOME;
  } else {
    process.env.GEMINI_HANDOFF_HOME = prevHome;
  }
  fs.rmSync(tempHome, { recursive: true, force: true });
  fs.rmSync(tempWorkspace, { recursive: true, force: true });
});

describe("config & crash resilience", () => {
  it("toggles mode (ask / manual / off) and recovers from corrupted config JSON", () => {
    const def = loadConfig();
    assert.equal(def.enabled, true);
    assert.equal(def.mode, "ask");

    const off = saveConfig({ mode: "off" });
    assert.equal(off.enabled, false);
    assert.equal(off.mode, "off");

    const manual = saveConfig({ mode: "manual", desktopAppPath: "F:\\Gemini\\App" });
    assert.equal(manual.enabled, true);
    assert.equal(manual.mode, "manual");
    assert.equal(manual.desktopAppPath, "F:\\Gemini\\App");

    // Corrupt config file deliberately -> must not throw
    fs.writeFileSync(path.join(tempHome, "config.json"), "{broken json", "utf8");
    const recovered = loadConfig();
    assert.equal(recovered.enabled, true);
    assert.equal(recovered.mode, "ask");
  });
});

describe("security guardrails", () => {
  it("blocks path traversal outside workspace root", () => {
    assert.throws(() => assertPathWithinRoot(tempWorkspace, "../outside.txt"));
    assert.throws(() => assertPathWithinRoot(tempWorkspace, "../../etc/passwd"));
    const ok = assertPathWithinRoot(tempWorkspace, "src/app.ts");
    assert.equal(ok, path.resolve(tempWorkspace, "src/app.ts"));
  });

  it("truncates multi-byte UTF-8 text safely without exceeding byte limit", () => {
    const chinese = "反重力任务交接测试".repeat(500);
    const clipped = truncateUtf8(chinese, 300);
    assert.ok(Buffer.byteLength(clipped, "utf8") <= 300);
    assert.ok(clipped.includes("TRUNCATED_BY_GUARDRAIL"));
  });

  it("resolves Gemini.exe when desktopAppPath points to an install folder", () => {
    const fakeAppDir = path.join(tempWorkspace, "GeminiApp");
    fs.mkdirSync(fakeAppDir, { recursive: true });
    const fakeExe = path.join(fakeAppDir, "Gemini.exe");
    fs.writeFileSync(fakeExe, "stub", "utf8");

    assert.equal(resolveDesktopExecutable(fakeAppDir), fakeExe);
    assert.equal(resolveDesktopExecutable(fakeExe), fakeExe);
    assert.equal(resolveDesktopExecutable(path.join(tempWorkspace, "missing")), null);
  });
});

describe("zero-token-relay pack, collect & ROI ledger", () => {
  it("packs local files directly from disk, skips binary & traversal paths, and records ROI", async () => {
    const srcDir = path.join(tempWorkspace, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const bigCode = `export const data = "${"x".repeat(12_000)}";\n`;
    fs.writeFileSync(path.join(srcDir, "module.ts"), bigCode, "utf8");
    fs.writeFileSync(path.join(srcDir, "bin.dat"), Buffer.from([0, 1, 2, 0, 255]));

    const cfg = loadConfig();
    const packRes = await packTask(
      {
        title: "Design auth refactor",
        goal: "Propose a clean modular auth architecture based on src/module.ts",
        workspaceRoot: tempWorkspace,
        filePaths: ["src/module.ts", "src/bin.dat", "../escape.txt"],
        recommendedModel: "Gemini 2.5 Pro",
        expectedFormat: "code_blocks",
        copyToClipboard: false,
        launchDesktop: false,
      },
      cfg
    );

    assert.ok(fs.existsSync(packRes.outboxPath));
    assert.equal(packRes.filesIncluded.length, 1);
    assert.equal(packRes.filesIncluded[0].path, "src/module.ts");
    assert.equal(packRes.filesSkipped.length, 2);
    assert.ok(packRes.estimatedInputTokensBypassed > 2000);

    // Simulate a large verbose Gemini Desktop reply (~25KB)
    const verboseReply = [
      "Sure! Here is a detailed architectural design...",
      "<<<HANDOFF_SUMMARY>>>",
      "- Split auth into tokenService and sessionStore",
      "- Added src/auth/tokenService.ts",
      "<<<END_SUMMARY>>>",
      "",
      "Long explanation:\n" + "Detailed rationale paragraph. ".repeat(600),
      "",
      "```ts file=src/auth/tokenService.ts",
      "export function verifyToken(token: string): boolean {",
      "  return token.length > 10;",
      "}",
      "```",
      "",
      "```ts file=../../evil.ts",
      "console.log('should be flagged unsafe');",
      "```",
    ].join("\n");

    const collectRes = await collectTask(
      {
        taskId: packRes.taskId,
        source: "text",
        rawText: verboseReply,
        workspaceRoot: tempWorkspace,
      },
      cfg
    );

    assert.ok(fs.existsSync(collectRes.inboxPath));
    assert.equal(collectRes.sections.length, 2);
    assert.equal(collectRes.sections[0].targetFile, "src/auth/tokenService.ts");
    assert.equal(collectRes.sections[0].targetFileSafe, true);
    assert.equal(collectRes.sections[1].targetFileSafe, false);
    assert.ok(
      collectRes.estimatedOutputTokensSaved > 3000,
      `Expected >3000 output tokens saved, got ${collectRes.estimatedOutputTokensSaved}`
    );

    const section = readCollectedSection(
      {
        taskId: packRes.taskId,
        sectionId: "S1",
        workspaceRoot: tempWorkspace,
      },
      cfg
    );
    assert.equal(section.language, "ts");
    assert.ok(section.content.includes("verifyToken"));

    const stats = readLedgerSummary(10);
    assert.equal(stats.totalPackedTasks, 1);
    assert.equal(stats.totalCollectedTasks, 1);
    assert.ok(stats.estimatedNetTokensSaved > 5000);
  });

  it("refuses packing when plugin mode is off", async () => {
    const cfg = saveConfig({ mode: "off" });
    await assert.rejects(
      () =>
        packTask(
          {
            title: "Should fail",
            goal: "Attempt to pack while disabled",
            copyToClipboard: false,
            launchDesktop: false,
          },
          cfg
        ),
      /currently disabled/i
    );
  });
});
