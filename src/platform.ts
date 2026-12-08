import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const CLIPBOARD_TIMEOUT_MS = 5_000;
const CLIPBOARD_MAX_BUFFER = 10 * 1024 * 1024; // 10 MB

export interface ClipboardResult {
  ok: boolean;
  error?: string;
}

export interface ClipboardReadResult {
  ok: boolean;
  text: string;
  error?: string;
}

export interface LaunchResult {
  launched: boolean;
  resolvedPath?: string;
  message: string;
}

export function writeClipboard(text: string): Promise<ClipboardResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: ClipboardResult) => {
      if (!settled) {
        settled = true;
        resolve(res);
      }
    };

    const platform = process.platform;
    let cmd: string;
    let args: string[];
    let payload = text;

    if (platform === "win32") {
      // Base64-encode UTF-8 to avoid Windows console code-page corruption on CJK/emoji text
      payload = Buffer.from(text, "utf8").toString("base64");
      cmd = "powershell.exe";
      args = [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $str = [Text.Encoding]::UTF8.GetString($bytes); $ok = $false; for ($i = 0; $i -lt 5; $i++) { try { Set-Clipboard -Value $str -ErrorAction Stop; $ok = $true; break } catch { Start-Sleep -Milliseconds 120 } }; if (-not $ok) { Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetText($str) }",
      ];
    } else if (platform === "darwin") {
      cmd = "pbcopy";
      args = [];
    } else {
      cmd = "xclip";
      args = ["-selection", "clipboard"];
    }

    try {
      const child = spawn(cmd, args, {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
      });

      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ ok: false, error: "Clipboard write timed out." });
      }, CLIPBOARD_TIMEOUT_MS);

      child.stdin?.on("error", () => {
        // Handled via child close/error event
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        finish({ ok: false, error: err.message });
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          finish({ ok: true });
        } else {
          finish({
            ok: false,
            error: stderr.trim() || `Clipboard command exited with code ${code}`,
          });
        }
      });

      child.stdin?.end(payload, "utf8");
    } catch (err) {
      finish({ ok: false, error: String(err) });
    }
  });
}

export function readClipboard(): Promise<ClipboardReadResult> {
  return new Promise((resolve) => {
    const platform = process.platform;
    let cmd: string;
    let args: string[];

    if (platform === "win32") {
      cmd = "powershell.exe";
      args = [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
      ];
    } else if (platform === "darwin") {
      cmd = "pbpaste";
      args = [];
    } else {
      cmd = "xclip";
      args = ["-selection", "clipboard", "-o"];
    }

    execFile(
      cmd,
      args,
      {
        encoding: "utf8",
        timeout: CLIPBOARD_TIMEOUT_MS,
        maxBuffer: CLIPBOARD_MAX_BUFFER,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            text: "",
            error: stderr?.trim() || err.message,
          });
          return;
        }
        resolve({ ok: true, text: stdout ?? "" });
      }
    );
  });
}

/**
 * Resolves a configured Gemini desktop app path.
 * Supports pointing either directly to `Gemini.exe` or to its install folder (e.g. `F:\Gemini\App`).
 */
export function resolveDesktopExecutable(configuredPath: string): string | null {
  const trimmed = configuredPath.trim();
  if (!trimmed) return null;
  if (!fs.existsSync(trimmed)) return null;

  const stat = fs.statSync(trimmed);
  if (stat.isFile()) {
    return trimmed;
  }
  if (stat.isDirectory()) {
    const candidates = ["Gemini.exe", "GeminiAppLauncher.exe"];
    for (const name of candidates) {
      const candidate = path.join(trimmed, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Launches or brings up the configured Gemini desktop client without blocking the MCP server.
 */
export function launchDesktopApp(configuredPath: string): LaunchResult {
  if (!configuredPath.trim()) {
    return {
      launched: false,
      message: "No desktopAppPath configured. Task is ready in clipboard/outbox.",
    };
  }
  const exePath = resolveDesktopExecutable(configuredPath);
  if (!exePath) {
    return {
      launched: false,
      message: `Desktop executable not found at "${configuredPath}". Task is ready in clipboard/outbox.`,
    };
  }

  try {
    const child = spawn(exePath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return {
      launched: true,
      resolvedPath: exePath,
      message: `Launched/focused Gemini desktop client: ${exePath}`,
    };
  } catch (err) {
    return {
      launched: false,
      resolvedPath: exePath,
      message: `Failed to launch desktop client: ${String(err)}`,
    };
  }
}
