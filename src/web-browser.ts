import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { getHandoffHomeDir } from "./config.js";

export const GEMINI_WEB_URL = "https://gemini.google.com/app";

/** 返回独立持久化浏览器 Profile 目录，与日常浏览器彻底隔离 */
export function getWebProfileDir(): string {
  const dir = path.join(getHandoffHomeDir(), "web-profile");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 探测本机已安装的 Chrome 或 Edge 可执行文件路径 */
export function findSystemChromium(): string | null {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || "";
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      path.join(localApp, "Google\\Chrome\\Application\\chrome.exe"),
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    );
  } else {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/microsoft-edge");
  }
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

/** 150ms 快速探测本地代理端口是否处于监听状态 */
function isTcpReachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(150);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

/** 自动探测可用代理（环境变量优先，其次读取 Windows 注册表 ProxyServer 并校验端口可达） */
export async function detectLocalProxy(): Promise<string | undefined> {
  const envProxy = (process.env.GEMINI_HANDOFF_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
  if (envProxy) return envProxy;
  if (process.platform !== "win32") return undefined;
  try {
    const out = execFileSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings", "/v", "ProxyServer"], { encoding: "utf8", timeout: 1500, windowsHide: true });
    const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/i);
    if (!m) return undefined;
    const raw = m[1].includes("=") ? m[1].split(";").find((s) => /^https?=/i.test(s))?.split("=")[1] : m[1];
    if (!raw) return undefined;
    const urlStr = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    const u = new URL(urlStr);
    const port = Number(u.port || 80);
    if (await isTcpReachable(u.hostname, port)) return urlStr;
  } catch {}
  return undefined;
}

/**
 * 弹出独立浏览器窗口打开 Gemini 网页端供首次登录。
 * 用户登录完成后关闭窗口，登录态会自动持久化在 ~/.gemini-handoff/web-profile。
 */
export function launchWebLoginWindow(): { ok: boolean; browserPath?: string; profileDir: string; message: string } {
  const browserPath = findSystemChromium();
  const profileDir = getWebProfileDir();
  if (!browserPath) {
    return { ok: false, profileDir, message: "未检测到本机 Chrome 或 Edge，请先安装其中之一。" };
  }
  const args = [
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    GEMINI_WEB_URL,
  ];
  const child = spawn(browserPath, args, { detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
  return {
    ok: true,
    browserPath,
    profileDir,
    message: "已弹出独立浏览器窗口，请登录 Google 账号并进入 Gemini 对话页后关闭该窗口，之后即可全程后台无感运行。",
  };
}
