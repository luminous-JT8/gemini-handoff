import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 默认插件配置 */
export const DEFAULT_CONFIG = {
  enabled: true, mode: "ask", transport: "desktop_auto", desktopAppPath: "",
  autoLaunchDesktop: true, defaultModelHint: "Gemini 2.5 Pro / Thinking",
  cliCommand: "gemini", apiModel: "gemini-2.5-pro", desktopTimeoutSec: 90,
  limits: { maxFilesPerTask: 20, maxFileBytes: 40_000, maxPackBytes: 120_000, maxResponseBytes: 4_000, maxSectionReadBytes: 24_000 },
};

export function getHomeDir() {
  const envHome = process.env.GEMINI_HANDOFF_HOME?.trim();
  return envHome ? path.resolve(envHome) : path.join(os.homedir(), ".gemini-handoff");
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

/** 读取全局配置 */
export function loadConfig() {
  const cfgPath = path.join(getHomeDir(), "config.json");
  try {
    if (!fs.existsSync(cfgPath)) return structuredClone(DEFAULT_CONFIG);
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return { ...DEFAULT_CONFIG, ...parsed, limits: { ...DEFAULT_CONFIG.limits, ...(parsed.limits || {}) } };
  } catch { return structuredClone(DEFAULT_CONFIG); }
}

/** 保存并联动 enabled 与 mode */
export function saveConfig(patch) {
  const cur = loadConfig();
  const next = { ...cur, ...patch, limits: { ...cur.limits, ...(patch.limits || {}) } };
  if (patch.mode === "off") next.enabled = false;
  else if (patch.mode && patch.enabled === undefined) next.enabled = true;
  else if (patch.enabled === false) next.mode = "off";
  else if (patch.enabled === true && next.mode === "off") next.mode = "ask";
  atomicWriteJson(path.join(getHomeDir(), "config.json"), next);
  return next;
}

/** 读取灵动岛实时运行状态 */
export function readLiveStatus() {
  const statusPath = path.join(getHomeDir(), "status.json");
  const idle = { phase: "idle", message: "待机中 · 等待外包任务", updatedAt: new Date().toISOString() };
  try {
    if (!fs.existsSync(statusPath)) return idle;
    return { ...idle, ...JSON.parse(fs.readFileSync(statusPath, "utf8")) };
  } catch { return idle; }
}

/** 重置灵动岛状态为待机 */
export function resetLiveStatus() {
  const next = { phase: "idle", message: "待机中 · 等待外包任务", updatedAt: new Date().toISOString() };
  atomicWriteJson(path.join(getHomeDir(), "status.json"), next);
  return next;
}

/** 探测本地 Gemini 桌面端可执行文件 */
export function resolveDesktopExecutable(configuredPath) {
  const trimmed = String(configuredPath || "").trim();
  if (!trimmed || !fs.existsSync(trimmed)) return null;
  try {
    const stat = fs.statSync(trimmed);
    if (stat.isFile()) return trimmed;
    if (stat.isDirectory()) {
      for (const name of ["Gemini.exe", "GeminiAppLauncher.exe"]) {
        const c = path.join(trimmed, name);
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
      }
    }
  } catch {}
  return null;
}

/** 弹出独立持久化浏览器窗口供首次登录网页端 Gemini */
export function launchWebLoginWindow() {
  const profileDir = path.join(getHomeDir(), "web-profile");
  fs.mkdirSync(profileDir, { recursive: true });
  const localApp = process.env.LOCALAPPDATA || "";
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    path.join(localApp, "Google\\Chrome\\Application\\chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  const exe = candidates.find((p) => p && fs.existsSync(p));
  if (!exe) return { ok: false, message: "未检测到本机 Chrome 或 Edge" };
  const child = spawn(exe, [`--user-data-dir=${profileDir}`, "--no-first-run", "--no-default-browser-check", "https://gemini.google.com/app"], { detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
  return { ok: true, message: "已弹出独立浏览器窗口，请登录 Google 账号后关闭窗口" };
}

/** 读取累计 Token 节省账本与最近记录 */
export function readStats(limit = 6) {
  const ledgerPath = path.join(getHomeDir(), "ledger.jsonl");
  const s = { totalPackedTasks: 0, totalCollectedTasks: 0, totalInputTokensBypassed: 0, totalOutputTokensCompressed: 0, estimatedNetTokensSaved: 0, recentEntries: [] };
  if (!fs.existsSync(ledgerPath)) return s;
  try {
    const entries = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    for (const e of entries) {
      if (e.phase === "pack") { s.totalPackedTasks++; s.totalInputTokensBypassed += Math.max(0, e.estimatedTokensSaved || 0); }
      else if (e.phase === "collect") { s.totalCollectedTasks++; s.totalOutputTokensCompressed += Math.max(0, e.estimatedTokensSaved || 0); }
    }
    s.estimatedNetTokensSaved = s.totalInputTokensBypassed + s.totalOutputTokensCompressed;
    s.recentEntries = entries.slice(-limit).reverse();
  } catch {}
  return s;
}
