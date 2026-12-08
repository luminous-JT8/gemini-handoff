import fs from "node:fs";
import { HandoffConfig, HandoffTransport } from "./config.js";
import { collectTask, CollectResult } from "./inbox.js";
import { ExpectedFormat, packTask, PackTaskResult } from "./packer.js";
import { writeLiveStatus } from "./status.js";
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
  const startedAt = new Date().toISOString();
  const effectiveTransport = input.transport ?? config.transport;

  writeLiveStatus({
    phase: "packing",
    title: input.title,
    transport: effectiveTransport,
    startedAt,
    message: `正在零中转直读打包任务「${input.title}」...`,
  });

  let packed: PackTaskResult;
  try {
    // 1. 磁盘直读打包（不经由 Antigravity 上下文中转）
    packed = await packTask(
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
  } catch (err) {
    writeLiveStatus({
      phase: "error",
      title: input.title,
      transport: effectiveTransport,
      startedAt,
      message: `打包失败：${err instanceof Error ? err.message : String(err)}`,
    });
    throw err;
  }

  const promptText = fs.readFileSync(packed.outboxPath, "utf8");

  writeLiveStatus({
    phase: "dispatching",
    taskId: packed.taskId,
    title: input.title,
    transport: effectiveTransport,
    startedAt,
    message: `已打包 ${packed.filesIncluded.length} 个文件（绕过 ~${packed.estimatedInputTokensBypassed} tokens），正在通过 ${effectiveTransport} 投递并等待 Gemini 回复...`,
  });

  // 2. 通过混合传输引擎自动投递并等待回复
  const dispatch = await dispatchViaTransport({
    promptText,
    taskId: packed.taskId,
    recommendedModel: packed.recommendedModel,
    config,
    transportOverride: input.transport,
  });

  // 3. 自动回收集成并压缩摘要
  if (dispatch.automated && dispatch.replyText) {
    writeLiveStatus({
      phase: "collecting",
      taskId: packed.taskId,
      title: input.title,
      transport: dispatch.transportUsed,
      startedAt,
      message: "已自动捕获 Gemini 回复，正在提取压缩摘要与代码块索引...",
    });

    const collection = await collectTask(
      {
        taskId: packed.taskId,
        source: "text",
        rawText: dispatch.replyText,
        workspaceRoot: input.workspaceRoot,
      },
      config
    );

    const totalSaved =
      packed.estimatedInputTokensBypassed + collection.estimatedOutputTokensSaved;

    writeLiveStatus({
      phase: "completed",
      taskId: packed.taskId,
      title: input.title,
      transport: dispatch.transportUsed,
      startedAt,
      tokensSaved: totalSaved,
      sectionsCount: collection.sections.length,
      message: `任务完成！本次净节省 ~${totalSaved} tokens，提取 ${collection.sections.length} 个代码块。`,
    });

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

  writeLiveStatus({
    phase: "fallback",
    taskId: packed.taskId,
    title: input.title,
    transport: dispatch.transportUsed,
    startedAt,
    message: dispatch.fallbackReason
      ? `已安全降级至手动剪贴板：${dispatch.fallbackReason.slice(0, 120)}`
      : "已写入剪贴板与 Outbox，等待手动回收。",
  });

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
