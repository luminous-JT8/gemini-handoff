import fs from "node:fs";
import path from "node:path";
import { HandoffConfig } from "./config.js";
import { appendLedger } from "./ledger.js";
import { resolveStorageBase } from "./packer.js";
import { readClipboard } from "./platform.js";
import {
  assertPathWithinRoot,
  estimateTokens,
  sanitizeTaskId,
  truncateUtf8,
} from "./security.js";

export interface ParsedSectionMeta {
  sectionId: string;
  language: string;
  targetFile?: string;
  targetFileSafe?: boolean;
  lineCount: number;
  bytes: number;
}

export interface ParsedSectionFull extends ParsedSectionMeta {
  content: string;
}

export interface CollectInput {
  taskId: string;
  source?: "clipboard" | "file" | "text";
  rawText?: string;
  workspaceRoot?: string;
}

export interface CollectResult {
  taskId: string;
  inboxPath: string;
  rawBytes: number;
  summary: string;
  sections: ParsedSectionMeta[];
  estimatedRawTokens: number;
  estimatedReturnedTokens: number;
  estimatedOutputTokensSaved: number;
  hint: string;
}

export interface ReadSectionInput {
  taskId: string;
  sectionId: string;
  workspaceRoot?: string;
}

export interface ReadSectionResult {
  taskId: string;
  sectionId: string;
  language: string;
  targetFile?: string;
  targetFileSafe?: boolean;
  bytes: number;
  truncated: boolean;
  content: string;
}

const SUMMARY_RE = /<<<HANDOFF_SUMMARY>>>([\s\S]*?)<<<END_SUMMARY>>>/i;
const FENCE_RE = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g;

export function parseHandoffResponse(
  rawText: string,
  workspaceRoot?: string
): { summary: string; sections: ParsedSectionFull[] } {
  const summaryMatch = rawText.match(SUMMARY_RE);
  let summary = summaryMatch ? summaryMatch[1].trim() : "";

  const sections: ParsedSectionFull[] = [];
  let idx = 0;
  let match: RegExpExecArray | null;
  FENCE_RE.lastIndex = 0;

  while ((match = FENCE_RE.exec(rawText)) !== null) {
    const info = (match[1] ?? "").trim();
    const body = match[2] ?? "";
    // Skip the contract's own summary wrapper example if echoed
    if (body.includes("<<<HANDOFF_SUMMARY>>>")) continue;

    idx++;
    const tokens = info.split(/\s+/).filter(Boolean);
    const language = tokens[0] && !tokens[0].includes("=") ? tokens[0] : "text";
    let targetFile: string | undefined;
    for (const tok of tokens) {
      const m = tok.match(/^(?:file|path)=(.+)$/i);
      if (m) {
        targetFile = m[1].replace(/^["']|["']$/g, "");
        break;
      }
    }

    let targetFileSafe: boolean | undefined;
    if (targetFile && workspaceRoot) {
      try {
        assertPathWithinRoot(workspaceRoot, targetFile);
        targetFileSafe = true;
      } catch {
        targetFileSafe = false;
      }
    }

    sections.push({
      sectionId: `S${idx}`,
      language,
      targetFile,
      targetFileSafe,
      lineCount: body ? body.split(/\r?\n/).length : 0,
      bytes: Buffer.byteLength(body, "utf8"),
      content: body,
    });
  }

  if (!summary) {
    // Strip code blocks to produce a clean prose preview fallback
    const proseOnly = rawText.replace(FENCE_RE, "[code block omitted]").trim();
    summary = truncateUtf8(proseOnly, 1_200, "\n...[summary truncated; full reply saved in inbox]");
  } else {
    summary = truncateUtf8(summary, 1_500, "\n...[summary truncated]");
  }

  return { summary, sections };
}

export async function collectTask(
  input: CollectInput,
  config: HandoffConfig
): Promise<CollectResult> {
  const taskId = sanitizeTaskId(input.taskId);
  const source = input.source ?? "clipboard";
  const storageBase = resolveStorageBase(input.workspaceRoot);
  const inboxDir = path.join(storageBase, "inbox");
  fs.mkdirSync(inboxDir, { recursive: true });
  const inboxPath = path.join(inboxDir, `${taskId}.md`);

  let rawText = "";
  if (source === "text") {
    rawText = input.rawText ?? "";
  } else if (source === "file") {
    if (!fs.existsSync(inboxPath)) {
      throw new Error(`Inbox file not found at "${inboxPath}".`);
    }
    rawText = fs.readFileSync(inboxPath, "utf8");
  } else {
    const clip = await readClipboard();
    if (!clip.ok) {
      throw new Error(`Failed to read clipboard: ${clip.error ?? "unknown error"}`);
    }
    rawText = clip.text;
  }

  if (!rawText.trim()) {
    throw new Error(
      `No content found from source="${source}". Copy Gemini's reply first or save it to "${inboxPath}".`
    );
  }

  // Always persist the full raw reply locally so nothing is ever lost
  fs.writeFileSync(inboxPath, rawText, "utf8");

  const { summary, sections } = parseHandoffResponse(rawText, input.workspaceRoot);
  const sectionMetas: ParsedSectionMeta[] = sections.map(
    ({ content: _content, ...meta }) => meta
  );

  // Save parsed index alongside inbox for fast on-demand section reads
  const indexPath = path.join(inboxDir, `${taskId}.sections.json`);
  fs.writeFileSync(indexPath, JSON.stringify(sections, null, 2), "utf8");

  const rawBytes = Buffer.byteLength(rawText, "utf8");
  const compactPreview = JSON.stringify({ summary, sections: sectionMetas });
  const returnedBytes = Math.min(
    Buffer.byteLength(compactPreview, "utf8"),
    config.limits.maxResponseBytes
  );
  const estimatedRawTokens = estimateTokens(rawText);
  const estimatedReturnedTokens = estimateTokens(compactPreview);
  const estimatedOutputTokensSaved = Math.max(0, estimatedRawTokens - estimatedReturnedTokens);

  appendLedger({
    timestamp: new Date().toISOString(),
    taskId,
    phase: "collect",
    rawBytes,
    returnedBytes,
    estimatedRawTokens,
    estimatedReturnedTokens,
    estimatedTokensSaved: estimatedOutputTokensSaved,
  });

  return {
    taskId,
    inboxPath,
    rawBytes,
    summary,
    sections: sectionMetas,
    estimatedRawTokens,
    estimatedReturnedTokens,
    estimatedOutputTokensSaved,
    hint:
      sectionMetas.length > 0
        ? `Full reply saved locally (${rawBytes}B). Use handoff_read_section with sectionId (e.g. "S1") to fetch only the code blocks you need.`
        : `Full reply saved locally (${rawBytes}B). No fenced code blocks detected.`,
  };
}

export function readCollectedSection(
  input: ReadSectionInput,
  config: HandoffConfig
): ReadSectionResult {
  const taskId = sanitizeTaskId(input.taskId);
  const storageBase = resolveStorageBase(input.workspaceRoot);
  const indexPath = path.join(storageBase, "inbox", `${taskId}.sections.json`);

  if (!fs.existsSync(indexPath)) {
    throw new Error(
      `No parsed sections found for task "${taskId}". Run handoff_collect first.`
    );
  }

  const sections = JSON.parse(fs.readFileSync(indexPath, "utf8")) as ParsedSectionFull[];
  const found = sections.find(
    (s) => s.sectionId.toUpperCase() === input.sectionId.trim().toUpperCase()
  );
  if (!found) {
    const available = sections.map((s) => s.sectionId).join(", ") || "none";
    throw new Error(
      `Section "${input.sectionId}" not found for task "${taskId}". Available: ${available}`
    );
  }

  const clipped = truncateUtf8(found.content, config.limits.maxSectionReadBytes);
  const truncated = clipped.length < found.content.length;

  return {
    taskId,
    sectionId: found.sectionId,
    language: found.language,
    targetFile: found.targetFile,
    targetFileSafe: found.targetFileSafe,
    bytes: Buffer.byteLength(clipped, "utf8"),
    truncated,
    content: clipped,
  };
}
