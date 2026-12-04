import fs from "node:fs";
import path from "node:path";
import { getHandoffHomeDir, HandoffConfig } from "./config.js";
import { appendLedger } from "./ledger.js";
import { launchDesktopApp, writeClipboard } from "./platform.js";
import {
  assertPathWithinRoot,
  estimateTokens,
  generateTaskId,
  isLikelyBinary,
  sanitizeTaskId,
  truncateUtf8,
} from "./security.js";

export type ExpectedFormat = "markdown" | "code_blocks" | "unified_diff" | "json";

export interface PackTaskInput {
  taskId?: string;
  title: string;
  goal: string;
  workspaceRoot?: string;
  filePaths?: string[];
  recommendedModel?: string;
  expectedFormat?: ExpectedFormat;
  constraints?: string[];
  copyToClipboard?: boolean;
  launchDesktop?: boolean;
}

export interface PackedFileReport {
  path: string;
  bytes: number;
  truncated: boolean;
  skippedReason?: string;
}

export interface PackTaskResult {
  taskId: string;
  outboxPath: string;
  recommendedModel: string;
  packedBytes: number;
  estimatedInputTokensBypassed: number;
  filesIncluded: PackedFileReport[];
  filesSkipped: PackedFileReport[];
  clipboardCopied: boolean;
  clipboardError?: string;
  desktopLaunched: boolean;
  desktopMessage: string;
  nextStep: string;
}

export function resolveStorageBase(workspaceRoot?: string): string {
  if (workspaceRoot && workspaceRoot.trim()) {
    return path.join(path.resolve(workspaceRoot), ".handoff");
  }
  return getHandoffHomeDir();
}

function buildOutputContract(taskId: string, format: ExpectedFormat): string {
  const formatGuidance: Record<ExpectedFormat, string> = {
    markdown:
      "Provide clear, structured Markdown deliverables. Put any reusable code or configs inside fenced code blocks with `file=relative/path` on the opening fence when applicable.",
    code_blocks:
      "Return each deliverable file in its own fenced code block with `file=relative/path/to/file.ext` on the opening fence (e.g. ```ts file=src/example.ts).",
    unified_diff:
      "Return changes as standard unified diff blocks inside ```diff file=relative/path/to/file.ext fenced blocks.",
    json: "Return the structured machine-readable payload inside a single ```json fenced block.",
  };

  return [
    "## Output Contract (Important for Automated Handoff)",
    `Task ID: \`${taskId}\``,
    "1. Start your reply with a concise summary wrapped EXACTLY between these tags (max ~15 lines):",
    "```",
    "<<<HANDOFF_SUMMARY>>>",
    "- Key decisions / deliverables",
    "- Files created or modified (if any)",
    "- Risks or open questions",
    "<<<END_SUMMARY>>>",
    "```",
    `2. ${formatGuidance[format]}`,
    "3. Keep explanations concise and avoid repeating the input files verbatim.",
  ].join("\n");
}

export async function packTask(
  input: PackTaskInput,
  config: HandoffConfig
): Promise<PackTaskResult> {
  if (!config.enabled || config.mode === "off") {
    throw new Error(
      "gemini-handoff is currently disabled (mode=off). Enable it via handoff_config first."
    );
  }

  const title = input.title.trim();
  const goal = input.goal.trim();
  if (!title || !goal) {
    throw new Error("Both `title` and `goal` must be non-empty.");
  }

  const taskId = input.taskId ? sanitizeTaskId(input.taskId) : generateTaskId(title);
  const recommendedModel = input.recommendedModel?.trim() || config.defaultModelHint;
  const expectedFormat: ExpectedFormat = input.expectedFormat ?? "code_blocks";

  const filesIncluded: PackedFileReport[] = [];
  const filesSkipped: PackedFileReport[] = [];
  const fileSections: string[] = [];

  const requestedFiles = input.filePaths ?? [];
  if (requestedFiles.length > config.limits.maxFilesPerTask) {
    throw new Error(
      `Too many files requested (${requestedFiles.length}). Max allowed is ${config.limits.maxFilesPerTask}.`
    );
  }

  let usedContextBytes = 0;
  const maxContextBudget = Math.max(2_000, config.limits.maxPackBytes - 4_000);

  if (requestedFiles.length > 0) {
    if (!input.workspaceRoot || !input.workspaceRoot.trim()) {
      throw new Error(
        "`workspaceRoot` is required when `filePaths` are provided (security guardrail)."
      );
    }
    const rootDir = path.resolve(input.workspaceRoot);

    for (const relPath of requestedFiles) {
      let absPath: string;
      try {
        absPath = assertPathWithinRoot(rootDir, relPath);
      } catch (err) {
        filesSkipped.push({
          path: relPath,
          bytes: 0,
          truncated: false,
          skippedReason: String(err),
        });
        continue;
      }

      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        filesSkipped.push({
          path: relPath,
          bytes: 0,
          truncated: false,
          skippedReason: "File not found or not a regular file",
        });
        continue;
      }

      const rawBuf = fs.readFileSync(absPath);
      if (isLikelyBinary(rawBuf)) {
        filesSkipped.push({
          path: relPath,
          bytes: rawBuf.byteLength,
          truncated: false,
          skippedReason: "Binary file skipped",
        });
        continue;
      }

      const remaining = maxContextBudget - usedContextBytes;
      if (remaining <= 256) {
        filesSkipped.push({
          path: relPath,
          bytes: rawBuf.byteLength,
          truncated: false,
          skippedReason: `Pack byte budget (${config.limits.maxPackBytes}B) exhausted`,
        });
        continue;
      }

      const perFileLimit = Math.min(config.limits.maxFileBytes, remaining);
      const rawText = rawBuf.toString("utf8");
      const clipped = truncateUtf8(rawText, perFileLimit);
      const truncated = clipped.length < rawText.length;
      const clippedBytes = Buffer.byteLength(clipped, "utf8");
      usedContextBytes += clippedBytes;

      const normalizedRel = path.relative(rootDir, absPath).replace(/\\/g, "/");
      const ext = path.extname(normalizedRel).replace(/^\./, "") || "text";
      fileSections.push(`### File: \`${normalizedRel}\`\n\`\`\`${ext}\n${clipped}\n\`\`\``);
      filesIncluded.push({
        path: normalizedRel,
        bytes: clippedBytes,
        truncated,
      });
    }
  }

  const constraintsBlock =
    input.constraints && input.constraints.length > 0
      ? "## Constraints\n" + input.constraints.map((c) => `- ${c}`).join("\n")
      : "";

  const packetParts = [
    `# Antigravity Handoff Task: ${title}`,
    `- **Task ID**: \`${taskId}\``,
    `- **Recommended Model**: ${recommendedModel}`,
    "",
    "## Goal",
    goal,
    constraintsBlock ? `\n${constraintsBlock}` : "",
    fileSections.length > 0 ? `\n## Local Context Files\n\n${fileSections.join("\n\n")}` : "",
    "",
    buildOutputContract(taskId, expectedFormat),
  ].filter((part) => part !== "");

  const fullPacket = truncateUtf8(packetParts.join("\n"), config.limits.maxPackBytes);
  const packedBytes = Buffer.byteLength(fullPacket, "utf8");

  const storageBase = resolveStorageBase(input.workspaceRoot);
  const outboxDir = path.join(storageBase, "outbox");
  fs.mkdirSync(outboxDir, { recursive: true });
  const outboxPath = path.join(outboxDir, `${taskId}.md`);
  fs.writeFileSync(outboxPath, fullPacket, "utf8");

  const shouldCopy = input.copyToClipboard ?? true;
  let clipboardCopied = false;
  let clipboardError: string | undefined;
  if (shouldCopy) {
    const clipRes = await writeClipboard(fullPacket);
    clipboardCopied = clipRes.ok;
    clipboardError = clipRes.error;
  }

  const shouldLaunch = input.launchDesktop ?? config.autoLaunchDesktop;
  const launchRes = shouldLaunch
    ? launchDesktopApp(config.desktopAppPath)
    : { launched: false, message: "Desktop auto-launch skipped by request/config." };

  const estimatedInputTokensBypassed = estimateTokens(fileSections.join("\n"));

  appendLedger({
    timestamp: new Date().toISOString(),
    taskId,
    phase: "pack",
    title,
    recommendedModel,
    filesCount: filesIncluded.length,
    rawBytes: packedBytes,
    returnedBytes: 0,
    estimatedRawTokens: estimateTokens(fullPacket),
    estimatedReturnedTokens: 0,
    estimatedTokensSaved: estimatedInputTokensBypassed,
  });

  const nextStep = clipboardCopied
    ? `Task copied to clipboard. In Gemini Desktop (${recommendedModel}), paste (Ctrl+V) and send. When finished, copy the reply and tell Antigravity to collect task "${taskId}".`
    : `Clipboard unavailable. Open "${outboxPath}", paste into Gemini Desktop (${recommendedModel}), and copy the reply back for task "${taskId}".`;

  return {
    taskId,
    outboxPath,
    recommendedModel,
    packedBytes,
    estimatedInputTokensBypassed,
    filesIncluded,
    filesSkipped,
    clipboardCopied,
    clipboardError,
    desktopLaunched: launchRes.launched,
    desktopMessage: launchRes.message,
    nextStep,
  };
}
