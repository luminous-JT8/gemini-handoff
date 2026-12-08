<#
.SYNOPSIS
  Gemini Handoff (Antigravity 插件) Windows 一键安装与同步脚本
.DESCRIPTION
  检查 Node.js 版本、安装依赖并构建，随后以真实目录方式同步到
  ~/.gemini/config/plugins/gemini-handoff（避免 Antigravity 跳过顶层符号链接）。
#>
param(
  [switch]$SkipInstall,
  [string]$TargetDir = (Join-Path $env:USERPROFILE ".gemini\config\plugins\gemini-handoff")
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

Write-Host "[1/4] 检查 Node.js 环境..." -ForegroundColor Cyan
$nodeVerRaw = (node -v) 2>$null
if (-not $nodeVerRaw) { throw "未检测到 Node.js，请先安装 Node.js >= 20。" }
$major = [int]($nodeVerRaw.TrimStart("v").Split(".")[0])
if ($major -lt 20) { throw "当前 Node.js 版本为 $nodeVerRaw，需要 >= 20。" }
Write-Host "      Node.js $nodeVerRaw OK" -ForegroundColor Green

Push-Location $RepoRoot
try {
  if (-not $SkipInstall) {
    Write-Host "[2/4] 安装依赖并编译 TypeScript..." -ForegroundColor Cyan
    npm install
    if ($LASTEXITCODE -ne 0) { throw "npm install 失败" }
  }
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build 失败" }
} finally {
  Pop-Location
}

Write-Host "[3/4] 同步插件文件至 $TargetDir ..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null

# 同步核心运行时目录与清单（必须使用真实目录，确保插件扫描器正常发现）
$files = @("plugin.json", "package.json", "README.md", ".mcp.json")
foreach ($f in $files) {
  $src = Join-Path $RepoRoot $f
  if (Test-Path $src) { Copy-Item -Force $src (Join-Path $TargetDir $f) }
}
$dirs = @("dist", "rules", "skills", "sidecars", "assets")
foreach ($d in $dirs) {
  $src = Join-Path $RepoRoot $d
  $dst = Join-Path $TargetDir $d
  if (Test-Path $src) {
    # 采用原地递归覆盖，避免 Windows 下运行中的 Sidecar 占用目录句柄导致删除失败
    New-Item -ItemType Directory -Force -Path $dst | Out-Null
    Copy-Item -Path (Join-Path $src "*") -Destination $dst -Recurse -Force
  }
}

# 链接 node_modules 以节省空间（若目标尚未存在）
$dstNm = Join-Path $TargetDir "node_modules"
$srcNm = Join-Path $RepoRoot "node_modules"
if (-not (Test-Path $dstNm) -and (Test-Path $srcNm)) {
  cmd /c mklink /J "$dstNm" "$srcNm" | Out-Null
}

Write-Host "[4/4] 探测本地 Gemini 桌面端路径..." -ForegroundColor Cyan
$candidates = @(
  "F:\Gemini\App\Gemini.exe",
  (Join-Path $env:LOCALAPPDATA "Programs\Gemini\Gemini.exe"),
  (Join-Path $env:LOCALAPPDATA "Gemini\Gemini.exe")
)
$foundExe = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($foundExe) {
  Write-Host "      已发现桌面端: $foundExe" -ForegroundColor Green
} else {
  Write-Host "      未自动发现 Gemini.exe，可在灵动岛侧栏面板中手动填写路径。" -ForegroundColor Yellow
}

Write-Host "`n安装完成！请在 Antigravity 插件管理中重载一次 gemini-handoff 即可生效。" -ForegroundColor Green
