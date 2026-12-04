import fs from "node:fs";
import { HandoffConfig, HandoffTransport } from "./config.js";
import { collectTask, CollectResult } from "./inbox.js";
import { ExpectedFormat, packTask, PackTaskResult } from "./packer.js";
import { dispatchViaTransport } from "./transports.js";

export interface RunHandoffInput {
  taskId?: string;
  title: string;
  goal: string;
  workspaceRoot?: string;
  filePaths?: string[];
  recommendedModel?: string;
  expectedFormat?: ExpectedFormat;
  constraints?: string[];
  transport?: HandoffTransport;
}

export interface RunHandoffResult {
  status: "completed" | "awaiting_manual_collect";
  taskId: string;
  transportUsed: HandoffTransport;
  automated: boolean;
  outboxPath: string;
  packedBytes: number;
  estimatedInputTokensBypassed: number;
  filesIncludedCount: number;
  filesSkippedCount: number;
  // Populated when automated === true (zero manual copy-paste!)
  collection?: CollectResult;
  // Populated when automated === false (manual fallback)
  fallbackReason?: string;
  nextStep: string;
}

export async function runHandoffTask(
  input: RunHandoffInput,
  config: HandoffConfig
): Promise<RunHandoffResult> {
  // 1. Zero-token-relay pack directly from disk (no clipboard/launch side effects yet)
  const packed: PackTaskResult = await packTask(
    {
      taskId: input.taskId,
      title: input.title,
      goal: input.goal,
      workspaceRoot: input.workspaceRoot,
      filePaths: input.filePaths,
      recommendedModel: input.recommendedModel,
      expectedFormat: input.expectedFormat,
      constraints: input.constraints,
      copyToClipboard: false,
      launchDesktop: false,
    },
    config
  );

  const promptText = fs.readFileSync(packed.outboxPath, "utf8");

  // 2. Dispatch via configured transport (desktop_auto | gemini_cli | api | clipboard)
  const dispatch = await dispatchViaTransport({
    promptText,
    taskId: packed.taskId,
    recommendedModel: packed.recommendedModel,
    config,
    transportOverride: input.transport,
  });

  // 3. If automated reply arrived, collect & compress immediately!
  if (dispatch.automated && dispatch.replyText) {
    const collection = await collectTask(
      {
        taskId: packed.taskId,
        source: "text",
        rawText: dispatch.replyText,
        workspaceRoot: input.workspaceRoot,
      },
      config
    );

    return {
      status: "completed",
      taskId: packed.taskId,
      transportUsed: dispatch.transportUsed,
      automated: true,
      outboxPath: packed.outboxPath,
      packedBytes: packed.packedBytes,
      estimatedInputTokensBypassed: packed.estimatedInputTokensBypassed,
      filesIncludedCount: packed.filesIncluded.length,
      filesSkippedCount: packed.filesSkipped.length,
      collection,
      nextStep:
        collection.sections.length > 0
          ? `Automated handoff completed via ${dispatch.transportUsed}. Use handoff_read_section with sectionId (e.g. "S1") to pull only the code blocks you need.`
          : `Automated handoff completed via ${dispatch.transportUsed}. Full reply saved at "${collection.inboxPath}".`,
    };
  }

  return {
    status: "awaiting_manual_collect",
    taskId: packed.taskId,
    transportUsed: dispatch.transportUsed,
    automated: false,
    outboxPath: packed.outboxPath,
    packedBytes: packed.packedBytes,
    estimatedInputTokensBypassed: packed.estimatedInputTokensBypassed,
    filesIncludedCount: packed.filesIncluded.length,
    filesSkippedCount: packed.filesSkipped.length,
    fallbackReason: dispatch.fallbackReason,
    nextStep: dispatch.clipboardCopied
      ? `Fallback to manual clipboard: prompt is in clipboard & "${packed.outboxPath}". Paste into Gemini, copy the reply, then call handoff_collect(taskId="${packed.taskId}").`
      : `Prompt saved to "${packed.outboxPath}". Run it in Gemini and call handoff_collect(taskId="${packed.taskId}").`,
  };
}
