import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HandoffConfig, HandoffTransport } from "./config.js";
import { launchDesktopApp, resolveDesktopExecutable, writeClipboard } from "./platform.js";
import { dispatchViaWebAuto } from "./web-transport.js";

export interface TransportDispatchInput {
  promptText: string;
  taskId: string;
  recommendedModel: string;
  config: HandoffConfig;
  transportOverride?: HandoffTransport;
}

export interface TransportDispatchResult {
  transportUsed: HandoffTransport;
  automated: boolean;
  replyText?: string;
  clipboardCopied: boolean;
  desktopLaunched: boolean;
  fallbackReason?: string;
  diagnostics: string[];
}

const REPLY_START = "<<<GEMINI_HANDOFF_REPLY_B64>>>";
const REPLY_END = "<<<END_GEMINI_HANDOFF_REPLY_B64>>>";

function buildWindowsUiaScript(exePath: string, timeoutSec: number): string {
  const escapedExe = exePath.replace(/'/g, "''");
  return `
$ErrorActionPreference = 'Stop'

# MUST enable Per-Monitor V2 DPI awareness BEFORE loading UIAutomationClient or WinForms!
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition '
using System;
using System.Runtime.InteropServices;
public static class HandoffWin32 {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  public static bool EnablePerMonitorDpi() {
    try { return SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { return false; }
  }
  public static void ForceForeground(IntPtr hWnd) {
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    if (fg == hWnd) return;
    uint dummy;
    uint fgThread = GetWindowThreadProcessId(fg, out dummy);
    uint curThread = GetCurrentThreadId();
    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, true);
    BringWindowToTop(hWnd);
    SetForegroundWindow(hWnd);
    if (fgThread != curThread) AttachThreadInput(curThread, fgThread, false);
  }
}
'
$script:DpiOk = [HandoffWin32]::EnablePerMonitorDpi()

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

function Find-GeminiWindow {
  # Strictly match the Gemini Desktop process — never match Antigravity/IDE/browser windows whose title happens to mention "Gemini"
  $procs = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessName -match '^Gemini($|App)' -and $_.MainWindowHandle -ne 0
  }
  foreach ($p in $procs) {
    if ($p.MainWindowHandle -ne [IntPtr]::Zero) {
      return $p.MainWindowHandle
    }
  }
  return [IntPtr]::Zero
}

function Invoke-OrClick($el) {
  try {
    $inv = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    if ($inv) {
      $inv.Invoke()
      return $true
    }
  } catch {}
  try {
    $rect = $el.Current.BoundingRectangle
    if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
      $cx = [int]($rect.Left + $rect.Width / 2)
      $cy = [int]($rect.Top + $rect.Height / 2)
      [HandoffWin32]::SetCursorPos($cx, $cy) | Out-Null
      Start-Sleep -Milliseconds 60
      [HandoffWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [HandoffWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      return $true
    }
  } catch {}
  return $false
}

function Get-Buttons($root) {
  try {
    $cond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Button
    )
    $res = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    if ($null -eq $res) { return @() }
    return $res
  } catch {
    return @()
  }
}

function Start-NewGeminiChat($hwnd, $root) {
  # 优先在 UIA 按钮中查找「发起新对话 / 新对话 / New chat」并点击；找不到时使用官方快捷键 Ctrl+Shift+O
  $clicked = $false
  $btns = Get-Buttons $root
  for ($i = 0; $i -lt $btns.Count; $i++) {
    $b = $btns.Item($i)
    try {
      $n = $b.Current.Name
      if ($n -match '^(New chat|Start new chat|发起新对话|新对话|新建对话|开启新对话)' -and $b.Current.IsEnabled) {
        $rect = $b.Current.BoundingRectangle
        if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
          if (Invoke-OrClick $b) {
            $clicked = $true
            break
          }
        }
      }
    } catch {}
  }
  if (-not $clicked) {
    [HandoffWin32]::ForceForeground($hwnd)
    Start-Sleep -Milliseconds 200
    if ([HandoffWin32]::GetForegroundWindow() -eq $hwnd) {
      [System.Windows.Forms.SendKeys]::SendWait('^+o')
    }
  }
  Start-Sleep -Milliseconds 850
}

function Get-ResponseCopyButtons($root) {
  $btns = Get-Buttons $root
  $found = New-Object System.Collections.ArrayList
  for ($i = 0; $i -lt $btns.Count; $i++) {
    $b = $btns.Item($i)
    try {
      $n = $b.Current.Name
      # Match response-level Copy button while strictly excluding "Copy code" and "Copy prompt"
      if (
        ($n -match 'Copy response|复制回复|^(Copy|复制)$') -and
        ($n -notmatch 'code|prompt|代码|提示')
      ) {
        $rect = $b.Current.BoundingRectangle
        if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
          [void]$found.Add($b)
        }
      }
    } catch {}
  }
  return ,$found.ToArray()
}

function Copy-ViaTrustedActivation($hwnd, $root) {
  Set-Clipboard -Value '__GEMINI_HANDOFF_PENDING__'
  [HandoffWin32]::ForceForeground($hwnd)
  Start-Sleep -Milliseconds 300

  # 1. Scroll the chat pane to the very bottom first so the latest response action bar is inside the visible viewport
  try {
    $winRect = $root.Current.BoundingRectangle
    $savedPos = [System.Windows.Forms.Cursor]::Position
    $cxWin = [int]($winRect.Left + $winRect.Width * 0.6)
    $cyWin = [int]($winRect.Top + $winRect.Height * 0.5)
    [HandoffWin32]::SetCursorPos($cxWin, $cyWin) | Out-Null
    for ($s = 0; $s -lt 8; $s++) {
      [HandoffWin32]::mouse_event(0x0800, 0, 0, [uint32]4294966936, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 60
    }
    [HandoffWin32]::SetCursorPos($savedPos.X, $savedPos.Y) | Out-Null
    Start-Sleep -Milliseconds 400
  } catch {}

  # 2. Re-query Copy buttons AFTER scrolling so we never hold a stale/detached Chromium UIA reference
  $freshCopies = @(Get-ResponseCopyButtons $root)
  if ($freshCopies.Count -eq 0) {
    return $null
  }
  $btn = $freshCopies[$freshCopies.Count - 1]
  $script:LastCopyBtn = $btn

  try {
    $scroll = $btn.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern)
    if ($scroll) { $scroll.ScrollIntoView() }
  } catch {}
  Start-Sleep -Milliseconds 250

  # 3. Tier 1: Real physical-pixel mouse click on button center (dpiOk=True + fgMatch=True -> trusted Chromium gesture)
  try {
    $winRect = $root.Current.BoundingRectangle
    $rect = $btn.Current.BoundingRectangle
    if ($rect.Width -gt 0 -and $rect.Height -gt 0 -and $rect.Top -ge $winRect.Top -and $rect.Bottom -le $winRect.Bottom) {
      $savedPos = [System.Windows.Forms.Cursor]::Position
      $cx = [int]($rect.Left + $rect.Width / 2)
      $cy = [int]($rect.Top + $rect.Height / 2)
      [HandoffWin32]::ForceForeground($hwnd)
      [HandoffWin32]::SetCursorPos($cx, $cy) | Out-Null
      Start-Sleep -Milliseconds 80
      [HandoffWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      [HandoffWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 100
      [HandoffWin32]::SetCursorPos($savedPos.X, $savedPos.Y) | Out-Null
      Start-Sleep -Milliseconds 500
      $clip = Get-Clipboard -Raw
      if ($clip -and $clip.Trim() -ne '__GEMINI_HANDOFF_PENDING__') {
        return $clip
      }
    }
  } catch {}

  # 4. Tier 2: Re-query fresh button + Focus + ENTER fallback
  try {
    $retryCopies = @(Get-ResponseCopyButtons $root)
    if ($retryCopies.Count -gt 0) {
      $btn2 = $retryCopies[$retryCopies.Count - 1]
      $script:LastCopyBtn = $btn2
      $btn2.SetFocus()
      Start-Sleep -Milliseconds 150
      [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
      Start-Sleep -Milliseconds 500
      $clip = Get-Clipboard -Raw
      if ($clip -and $clip.Trim() -ne '__GEMINI_HANDOFF_PENDING__') {
        return $clip
      }
    }
  } catch {}

  return $null
}

function Has-StopButton($root) {
  $btns = Get-Buttons $root
  for ($i = 0; $i -lt $btns.Count; $i++) {
    $b = $btns.Item($i)
    try {
      $n = $b.Current.Name
      if ($n -match 'Stop generating|Stop response|停止生成|停止回答|^Stop$|^停止$') {
        $rect = $b.Current.BoundingRectangle
        if ($rect.Width -gt 0 -and $rect.Height -gt 0) {
          return $true
        }
      }
    } catch {}
  }
  return $false
}

$hwnd = Find-GeminiWindow
# Wait slightly longer after launch so Electron finishes rendering the webview & UIA tree
if ($hwnd -eq [IntPtr]::Zero -and '${escapedExe}') {
  Start-Process -FilePath '${escapedExe}' | Out-Null
  for ($w = 0; $w -lt 30; $w++) {
    Start-Sleep -Milliseconds 500
    $hwnd = Find-GeminiWindow
    if ($hwnd -ne [IntPtr]::Zero) { break }
  }
  if ($hwnd -ne [IntPtr]::Zero) {
    Start-Sleep -Seconds 2
  }
}

if ($hwnd -eq [IntPtr]::Zero) {
  Write-Error "UIA_NO_WINDOW: Could not find a visible Gemini Desktop window."
  exit 2
}

[HandoffWin32]::ForceForeground($hwnd)
Start-Sleep -Milliseconds 500

$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)

# 每次外包任务投递前先开启全新对话，避免混入旧会话上下文
Start-NewGeminiChat $hwnd $root
$root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)

# Strictly locate ControlType.Edit prompt input box (NEVER ControlType.Document, which matches the entire Gemini webview page!)
$editCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
  [System.Windows.Automation.ControlType]::Edit
)
$targetEdit = $null
for ($attempt = 0; $attempt -lt 12; $attempt++) {
  $edits = $null
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $edits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
  } catch {
    Start-Sleep -Milliseconds 700
    continue
  }
  if ($null -eq $edits) {
    Start-Sleep -Milliseconds 700
    continue
  }
  $fallbackEdit = $null
  $maxBottom = -1.0

  for ($i = 0; $i -lt $edits.Count; $i++) {
    $e = $edits.Item($i)
    try {
      $rect = $e.Current.BoundingRectangle
      if ($rect.Width -lt 40 -or $rect.Height -lt 16) { continue }
      $n = $e.Current.Name
      if ($n -match 'prompt|gemini|ask|message|提示|提问|输入') {
        $targetEdit = $e
        break
      }
      if ($rect.Bottom -gt $maxBottom) {
        $maxBottom = $rect.Bottom
        $fallbackEdit = $e
      }
    } catch {}
  }
  if ($targetEdit) { break }
  if ($fallbackEdit) { $targetEdit = $fallbackEdit; break }
  Start-Sleep -Milliseconds 700
}
if (-not $targetEdit) {
  Write-Error "UIA_NO_INPUT: Could not locate the Gemini prompt input box."
  exit 3
}

$copyBefore = @(Get-ResponseCopyButtons $root).Count

# Focus input, verify Gemini is truly the foreground window (NEVER paste into Antigravity or another app!), then paste & send
[HandoffWin32]::ForceForeground($hwnd)
Start-Sleep -Milliseconds 250
if ([HandoffWin32]::GetForegroundWindow() -ne $hwnd) {
  Write-Error "UIA_FOCUS_FAILED: Gemini Desktop did not become the foreground window; aborted paste safely."
  exit 6
}
try { $targetEdit.SetFocus() } catch {}
Invoke-OrClick $targetEdit | Out-Null
Start-Sleep -Milliseconds 250
if ([HandoffWin32]::GetForegroundWindow() -ne $hwnd) {
  Write-Error "UIA_FOCUS_FAILED: Lost Gemini Desktop focus before paste; aborted safely."
  exit 6
}
[System.Windows.Forms.SendKeys]::SendWait('^v')
Start-Sleep -Milliseconds 450

# Prefer clicking Send button if present; otherwise press Enter
$sent = $false
$btns = Get-Buttons $root
for ($i = 0; $i -lt $btns.Count; $i++) {
  $b = $btns.Item($i)
  try {
    $n = $b.Current.Name
    if ($n -match '^(Send|Send message|Submit|发送|提交)$' -and $b.Current.IsEnabled) {
      if (Invoke-OrClick $b) {
        $sent = $true
        break
      }
    }
  } catch {}
}
if (-not $sent) {
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}

# Wait for generation to finish
$deadline = (Get-Date).AddSeconds(${timeoutSec})
$sawGenerating = $false
$stableTicks = 0
$lastCopyCount = $copyBefore

Start-Sleep -Seconds 2
while ((Get-Date) -lt $deadline) {
  $stopping = Has-StopButton $root
  $copyNow = @(Get-ResponseCopyButtons $root)
  if ($stopping) {
    $sawGenerating = $true
    $stableTicks = 0
  } else {
    if ($copyNow.Count -gt $copyBefore -or ($sawGenerating -and $copyNow.Count -gt 0)) {
      if ($copyNow.Count -eq $lastCopyCount) {
        $stableTicks++
      } else {
        $stableTicks = 0
      }
      if ($stableTicks -ge 2) {
        break
      }
    }
  }
  $lastCopyCount = $copyNow.Count
  Start-Sleep -Milliseconds 1500
}

$finalCopies = @(Get-ResponseCopyButtons $root)
if ($finalCopies.Count -eq 0) {
  Write-Error "UIA_NO_COPY_BUTTON: Generation finished or timed out, but no Copy button was found."
  exit 4
}

# Scroll to bottom, re-query fresh Copy button, and click using trusted activation
Start-Sleep -Milliseconds 600
$script:LastCopyBtn = $finalCopies[$finalCopies.Count - 1]
$reply = Copy-ViaTrustedActivation $hwnd $root
if (-not $reply) {
  $br = $script:LastCopyBtn.Current.BoundingRectangle
  $wr = $root.Current.BoundingRectangle
  $fgMatch = ([HandoffWin32]::GetForegroundWindow() -eq $hwnd)
  Write-Error "UIA_EMPTY_CLIPBOARD: Trusted Copy activation did not populate clipboard. (dpiOk=$script:DpiOk fgMatch=$fgMatch btn='$($script:LastCopyBtn.Current.Name)' rect=$([int]$br.Left),$([int]$br.Top),$([int]$br.Width)x$([int]$br.Height) win=$([int]$wr.Left),$([int]$wr.Top),$([int]$wr.Width)x$([int]$wr.Height))"
  exit 5
}

$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($reply))
Write-Output "${REPLY_START}$b64${REPLY_END}"
`;
}

async function runDesktopAuto(
  input: TransportDispatchInput
): Promise<TransportDispatchResult> {
  const diagnostics: string[] = [];
  const clipRes = await writeClipboard(input.promptText);
  const exePath = resolveDesktopExecutable(input.config.desktopAppPath);

  if (process.platform !== "win32") {
    const launchRes = input.config.autoLaunchDesktop
      ? launchDesktopApp(input.config.desktopAppPath)
      : { launched: false, message: "Skipped launch." };
    diagnostics.push("desktop_auto UIA driver currently targets Windows; falling back to clipboard.");
    return {
      transportUsed: "desktop_auto",
      automated: false,
      clipboardCopied: clipRes.ok,
      desktopLaunched: launchRes.launched,
      fallbackReason: "desktop_auto requires Windows UI Automation; prompt is ready in clipboard.",
      diagnostics,
    };
  }

  if (!clipRes.ok) {
    return {
      transportUsed: "desktop_auto",
      automated: false,
      clipboardCopied: false,
      desktopLaunched: false,
      fallbackReason: `Clipboard write failed before desktop_auto: ${clipRes.error ?? "unknown"}`,
      diagnostics,
    };
  }

  const script = buildWindowsUiaScript(exePath ?? "", input.config.desktopTimeoutSec);
  const tmpScriptPath = path.join(
    os.tmpdir(),
    `gemini-handoff-uia-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.ps1`
  );
  // Prepend UTF-8 BOM so Windows PowerShell 5.1 decodes CJK regex literals accurately
  fs.writeFileSync(tmpScriptPath, "\uFEFF" + script, "utf8");
  const timeoutMs = (input.config.desktopTimeoutSec + 20) * 1000;

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      try {
        fs.rmSync(tmpScriptPath, { force: true });
      } catch {
        // ignore
      }
    };
    const finish = (res: TransportDispatchResult) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(res);
      }
    };

    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-STA",
        "-File",
        tmpScriptPath,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }
    );

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        transportUsed: "desktop_auto",
        automated: false,
        clipboardCopied: true,
        desktopLaunched: Boolean(exePath),
        fallbackReason: `desktop_auto timed out after ${input.config.desktopTimeoutSec}s. Reply may still be generating in Gemini Desktop; copy it and run handoff_collect.`,
        diagnostics: [...diagnostics, stderr.trim()].filter(Boolean),
      });
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      finish({
        transportUsed: "desktop_auto",
        automated: false,
        clipboardCopied: true,
        desktopLaunched: Boolean(exePath),
        fallbackReason: `desktop_auto process error: ${err.message}`,
        diagnostics,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const startIdx = stdout.indexOf(REPLY_START);
      const endIdx = stdout.indexOf(REPLY_END);
      if (code === 0 && startIdx !== -1 && endIdx > startIdx) {
        const b64 = stdout.slice(startIdx + REPLY_START.length, endIdx).trim();
        const replyText = Buffer.from(b64, "base64").toString("utf8");
        if (replyText.trim() && replyText.trim() !== input.promptText.trim()) {
          finish({
            transportUsed: "desktop_auto",
            automated: true,
            replyText,
            clipboardCopied: true,
            desktopLaunched: true,
            diagnostics: ["Captured Gemini Desktop reply automatically via Windows UIA."],
          });
          return;
        }
      }

      const reason =
        stderr.trim() ||
        `desktop_auto exited with code ${code} without capturing a new reply. Prompt is still in clipboard & outbox.`;
      finish({
        transportUsed: "desktop_auto",
        automated: false,
        clipboardCopied: true,
        desktopLaunched: Boolean(exePath),
        fallbackReason: reason,
        diagnostics: [...diagnostics, reason],
      });
    });
  });
}

async function runGeminiCli(
  input: TransportDispatchInput
): Promise<TransportDispatchResult> {
  const cliCmd = input.config.cliCommand.trim() || "gemini";
  const args: string[] = [];
  // Pass model only if it looks like a clean model slug (e.g. gemini-2.5-pro)
  const modelCandidate = input.config.apiModel?.trim();
  if (modelCandidate && /^[a-zA-Z0-9._-]+$/.test(modelCandidate)) {
    args.push("-m", modelCandidate);
  }
  const timeoutMs = input.config.desktopTimeoutSec * 1000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: TransportDispatchResult) => {
      if (!settled) {
        settled = true;
        resolve(res);
      }
    };

    const child = spawn(cliCmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: process.platform === "win32",
    });

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        transportUsed: "gemini_cli",
        automated: false,
        clipboardCopied: false,
        desktopLaunched: false,
        fallbackReason: `gemini_cli ("${cliCmd}") timed out after ${input.config.desktopTimeoutSec}s.`,
        diagnostics: [stderr.trim()].filter(Boolean),
      });
    }, timeoutMs);

    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.stdin?.on("error", () => {});

    child.on("error", (err) => {
      clearTimeout(timer);
      finish({
        transportUsed: "gemini_cli",
        automated: false,
        clipboardCopied: false,
        desktopLaunched: false,
        fallbackReason: `Failed to spawn "${cliCmd}": ${err.message}. Install @google/gemini-cli or switch transport via handoff_config.`,
        diagnostics: [err.message],
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        finish({
          transportUsed: "gemini_cli",
          automated: true,
          replyText: stdout.trim(),
          clipboardCopied: false,
          desktopLaunched: false,
          diagnostics: [`Executed headless via "${cliCmd}".`],
        });
      } else {
        finish({
          transportUsed: "gemini_cli",
          automated: false,
          clipboardCopied: false,
          desktopLaunched: false,
          fallbackReason:
            stderr.trim() || `gemini_cli exited with code ${code} and empty output.`,
          diagnostics: [stderr.trim()].filter(Boolean),
        });
      }
    });

    child.stdin?.end(input.promptText, "utf8");
  });
}

async function runGeminiApi(
  input: TransportDispatchInput
): Promise<TransportDispatchResult> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    return {
      transportUsed: "api",
      automated: false,
      clipboardCopied: false,
      desktopLaunched: false,
      fallbackReason:
        "GEMINI_API_KEY environment variable is not set. Set GEMINI_API_KEY or switch transport to desktop_auto / gemini_cli.",
      diagnostics: ["Missing GEMINI_API_KEY"],
    };
  }

  const model = input.config.apiModel.trim() || "gemini-2.5-pro";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: input.promptText }] }],
      }),
      signal: AbortSignal.timeout(input.config.desktopTimeoutSec * 1000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      return {
        transportUsed: "api",
        automated: false,
        clipboardCopied: false,
        desktopLaunched: false,
        fallbackReason: `Gemini API HTTP ${res.status}: ${errBody.slice(0, 300)}`,
        diagnostics: [`HTTP ${res.status}`],
      };
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const replyText =
      data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("\n")
        .trim() ?? "";

    if (!replyText) {
      return {
        transportUsed: "api",
        automated: false,
        clipboardCopied: false,
        desktopLaunched: false,
        fallbackReason: "Gemini API returned an empty response.",
        diagnostics: ["Empty candidates"],
      };
    }

    return {
      transportUsed: "api",
      automated: true,
      replyText,
      clipboardCopied: false,
      desktopLaunched: false,
      diagnostics: [`Executed headless via Gemini API (${model}).`],
    };
  } catch (err) {
    return {
      transportUsed: "api",
      automated: false,
      clipboardCopied: false,
      desktopLaunched: false,
      fallbackReason: `Gemini API request failed: ${err instanceof Error ? err.message : String(err)}`,
      diagnostics: [String(err)],
    };
  }
}

async function runClipboard(
  input: TransportDispatchInput
): Promise<TransportDispatchResult> {
  const clipRes = await writeClipboard(input.promptText);
  const launchRes = input.config.autoLaunchDesktop
    ? launchDesktopApp(input.config.desktopAppPath)
    : { launched: false, message: "Desktop auto-launch skipped." };

  return {
    transportUsed: "clipboard",
    automated: false,
    clipboardCopied: clipRes.ok,
    desktopLaunched: launchRes.launched,
    fallbackReason: clipRes.ok ? undefined : clipRes.error,
    diagnostics: [launchRes.message],
  };
}

export async function dispatchViaTransport(
  input: TransportDispatchInput
): Promise<TransportDispatchResult> {
  const transport = input.transportOverride ?? input.config.transport;
  switch (transport) {
    case "desktop_auto":
      return runDesktopAuto(input);
    case "web_auto": {
      const webRes = await dispatchViaWebAuto(input.promptText, input.config.desktopTimeoutSec);
      if (webRes.ok && webRes.responseText) {
        return {
          transportUsed: "web_auto",
          automated: true,
          replyText: webRes.responseText,
          clipboardCopied: false,
          desktopLaunched: false,
          diagnostics: ["web_auto completed in background persistent browser without stealing mouse/focus."],
        };
      }
      const clipFallback = await writeClipboard(input.promptText);
      return {
        transportUsed: "web_auto",
        automated: false,
        clipboardCopied: clipFallback.ok,
        desktopLaunched: false,
        fallbackReason: webRes.error ?? "web_auto failed; prompt copied to clipboard as fallback.",
        diagnostics: [webRes.error ?? "web_auto fallback"],
      };
    }
    case "gemini_cli":
      return runGeminiCli(input);
    case "api":
      return runGeminiApi(input);
    case "clipboard":
    default:
      return runClipboard(input);
  }
}
