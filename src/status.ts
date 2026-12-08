import fs from "node:fs";
import path from "node:path";
import { getHandoffHomeDir, HandoffTransport } from "./config.js";

/** 灵动岛实时运行状态枚举 */
export type LivePhase =
  | "idle"
  | "packing"
  | "dispatching"
  | "waiting_reply"
  | "collecting"
  | "completed"
  | "fallback"
  | "error";

export interface LiveStatus {
  phase: LivePhase;
  taskId?: string;
  title?: string;
  transport?: HandoffTransport;
  message: string;
  startedAt?: string;
  updatedAt: string;
  tokensSaved?: number;
  sectionsCount?: number;
}

function getStatusPath(): string {
  return path.join(getHandoffHomeDir(), "status.json");
}

/** 原子写入当前实时任务状态，供侧栏灵动岛面板实时渲染流光与提示 */
export function writeLiveStatus(status: Omit<LiveStatus, "updatedAt">): void {
  try {
    const homeDir = getHandoffHomeDir();
    fs.mkdirSync(homeDir, { recursive: true });
    const payload: LiveStatus = {
      ...status,
      updatedAt: new Date().toISOString(),
    };
    const statusPath = getStatusPath();
    const tmpPath = `${statusPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, statusPath);
  } catch (err) {
    process.stderr.write(`[gemini-handoff] Failed to write live status: ${String(err)}\n`);
  }
}
