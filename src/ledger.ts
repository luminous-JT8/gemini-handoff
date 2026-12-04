import fs from "node:fs";
import path from "node:path";
import { getHandoffHomeDir } from "./config.js";

export interface LedgerEntry {
  timestamp: string;
  taskId: string;
  phase: "pack" | "collect";
  title?: string;
  recommendedModel?: string;
  filesCount?: number;
  rawBytes: number;
  returnedBytes: number;
  estimatedRawTokens: number;
  estimatedReturnedTokens: number;
  estimatedTokensSaved: number;
}

export interface LedgerSummary {
  totalPackedTasks: number;
  totalCollectedTasks: number;
  totalInputTokensBypassed: number;
  totalOutputTokensCompressed: number;
  estimatedNetTokensSaved: number;
  recentEntries: LedgerEntry[];
}

function getLedgerPath(): string {
  return path.join(getHandoffHomeDir(), "ledger.jsonl");
}

export function appendLedger(entry: LedgerEntry): void {
  try {
    const homeDir = getHandoffHomeDir();
    fs.mkdirSync(homeDir, { recursive: true });
    fs.appendFileSync(getLedgerPath(), JSON.stringify(entry) + "\n", "utf8");
  } catch (err) {
    process.stderr.write(`[gemini-handoff] Failed to append ledger: ${String(err)}\n`);
  }
}

export function readLedgerSummary(limit = 10): LedgerSummary {
  const ledgerPath = getLedgerPath();
  if (!fs.existsSync(ledgerPath)) {
    return {
      totalPackedTasks: 0,
      totalCollectedTasks: 0,
      totalInputTokensBypassed: 0,
      totalOutputTokensCompressed: 0,
      estimatedNetTokensSaved: 0,
      recentEntries: [],
    };
  }

  const entries: LedgerEntry[] = [];
  try {
    const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as LedgerEntry);
      } catch {
        // Ignore malformed lines cleanly
      }
    }
  } catch (err) {
    process.stderr.write(`[gemini-handoff] Failed to read ledger: ${String(err)}\n`);
  }

  let totalPackedTasks = 0;
  let totalCollectedTasks = 0;
  let totalInputTokensBypassed = 0;
  let totalOutputTokensCompressed = 0;

  for (const e of entries) {
    if (e.phase === "pack") {
      totalPackedTasks++;
      totalInputTokensBypassed += Math.max(0, e.estimatedTokensSaved);
    } else if (e.phase === "collect") {
      totalCollectedTasks++;
      totalOutputTokensCompressed += Math.max(0, e.estimatedTokensSaved);
    }
  }

  return {
    totalPackedTasks,
    totalCollectedTasks,
    totalInputTokensBypassed,
    totalOutputTokensCompressed,
    estimatedNetTokensSaved: totalInputTokensBypassed + totalOutputTokensCompressed,
    recentEntries: entries.slice(-Math.max(1, Math.min(limit, 50))),
  };
}
