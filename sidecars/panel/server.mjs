import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const BIND_HOST = "127.0.0.1";
const PORT = parseInt(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || "8097",
  10
);

const DEFAULT_CONFIG = {
  enabled: true,
  mode: "ask",
  transport: "desktop_auto",
  desktopAppPath: "",
  autoLaunchDesktop: true,
  defaultModelHint: "Gemini 2.5 Pro / Thinking",
  cliCommand: "gemini",
  apiModel: "gemini-2.5-pro",
  desktopTimeoutSec: 90,
  limits: {
    maxFilesPerTask: 20,
    maxFileBytes: 40_000,
    maxPackBytes: 120_000,
    maxResponseBytes: 4_000,
    maxSectionReadBytes: 24_000,
  },
};

function getHomeDir() {
  const envHome = process.env.GEMINI_HANDOFF_HOME?.trim();
  return envHome ? path.resolve(envHome) : path.join(os.homedir(), ".gemini-handoff");
}

function getConfigPath() {
  return path.join(getHomeDir(), "config.json");
}

function getLedgerPath() {
  return path.join(getHomeDir(), "ledger.jsonl");
}

function loadConfig() {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return structuredClone(DEFAULT_CONFIG);
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      limits: { ...DEFAULT_CONFIG.limits, ...(parsed.limits || {}) },
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfig(patch) {
  const cur = loadConfig();
  const next = {
    ...cur,
    ...patch,
    limits: { ...cur.limits, ...(patch.limits || {}) },
  };
  if (patch.mode === "off") {
    next.enabled = false;
  } else if (patch.mode && patch.enabled === undefined) {
    next.enabled = true;
  } else if (patch.enabled === false) {
    next.mode = "off";
  } else if (patch.enabled === true && next.mode === "off") {
    next.mode = "ask";
  }

  const homeDir = getHomeDir();
  fs.mkdirSync(homeDir, { recursive: true });
  const cfgPath = getConfigPath();
  const tmpPath = `${cfgPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, cfgPath);
  return next;
}

function resolveDesktopExecutable(configuredPath) {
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

function readStats(limit = 8) {
  const ledgerPath = getLedgerPath();
  const summary = {
    totalPackedTasks: 0,
    totalCollectedTasks: 0,
    totalInputTokensBypassed: 0,
    totalOutputTokensCompressed: 0,
    estimatedNetTokensSaved: 0,
    recentEntries: [],
  };
  if (!fs.existsSync(ledgerPath)) return summary;
  try {
    const lines = fs.readFileSync(ledgerPath, "utf8").split(/\r?\n/);
    const entries = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {}
    }
    for (const e of entries) {
      if (e.phase === "pack") {
        summary.totalPackedTasks++;
        summary.totalInputTokensBypassed += Math.max(0, e.estimatedTokensSaved || 0);
      } else if (e.phase === "collect") {
        summary.totalCollectedTasks++;
        summary.totalOutputTokensCompressed += Math.max(0, e.estimatedTokensSaved || 0);
      }
    }
    summary.estimatedNetTokensSaved =
      summary.totalInputTokensBypassed + summary.totalOutputTokensCompressed;
    summary.recentEntries = entries.slice(-limit).reverse();
  } catch {}
  return summary;
}

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Gemini Handoff</title>
<style>
  :root {
    --bg: #11131a;
    --card: rgba(255,255,255,0.045);
    --border: rgba(255,255,255,0.10);
    --text: #e8ecf4;
    --muted: #8e97ad;
    --accent: #6c8cff;
    --green: #38d9a9;
    --red: #ff6b6b;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg);
    color: var(--text);
    font-size: 13px;
    line-height: 1.45;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 14px;
  }
  .title { font-size: 15px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  .badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 999px;
    font-weight: 600;
  }
  .badge.on { background: rgba(56,217,169,0.16); color: var(--green); }
  .badge.off { background: rgba(255,107,107,0.16); color: var(--red); }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px;
    margin-bottom: 12px;
  }
  .label {
    font-size: 11px;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: 8px;
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .switch {
    position: relative; width: 44px; height: 24px; cursor: pointer;
    background: rgba(255,255,255,0.16); border-radius: 999px; border: none; transition: 0.2s;
  }
  .switch.on { background: var(--green); }
  .switch::after {
    content: ""; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px;
    border-radius: 50%; background: #fff; transition: 0.2s;
  }
  .switch.on::after { left: 23px; }
  .seg { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  .seg-2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; }
  .btn {
    background: rgba(255,255,255,0.05);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 6px;
    cursor: pointer;
    font-size: 12px;
    text-align: center;
    transition: 0.15s;
  }
  .btn:hover { background: rgba(255,255,255,0.10); }
  .btn.active {
    background: rgba(108,140,255,0.20);
    border-color: var(--accent);
    color: #fff;
    font-weight: 600;
  }
  .sub { display: block; font-size: 10px; color: var(--muted); margin-top: 2px; font-weight: 400; }
  .field { margin-bottom: 8px; }
  .field label { display: block; font-size: 11px; color: var(--muted); margin-bottom: 4px; }
  .field input {
    width: 100%; padding: 7px 9px; border-radius: 8px;
    border: 1px solid var(--border); background: rgba(0,0,0,0.28); color: var(--text);
    font-size: 12px; outline: none;
  }
  .field input:focus { border-color: var(--accent); }
  .primary {
    width: 100%; padding: 8px; border-radius: 8px; border: none;
    background: var(--accent); color: #fff; font-weight: 600; cursor: pointer;
  }
  .stats-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; text-align: center; }
  .stat-val { font-size: 16px; font-weight: 700; color: var(--green); }
  .stat-lbl { font-size: 10px; color: var(--muted); margin-top: 2px; }
  .toast { font-size: 11px; color: var(--green); min-height: 16px; margin-top: 6px; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--muted); word-break: break-all; }
</style>
</head>
<body>
  <div class="header">
    <div class="title">Gemini Handoff</div>
    <span id="statusBadge" class="badge on">已开启</span>
  </div>

  <div class="card">
    <div class="row">
      <div>
        <div style="font-weight:600;">插件总开关</div>
        <div class="sub">实时生效，无需重启 Antigravity</div>
      </div>
      <button id="masterSwitch" class="switch on" aria-label="Toggle Gemini Handoff"></button>
    </div>
  </div>

  <div class="card">
    <div class="label">触发模式 (Mode)</div>
    <div class="seg" id="modeGroup">
      <button class="btn" data-mode="ask">智能询问<span class="sub">ask</span></button>
      <button class="btn" data-mode="manual">手动触发<span class="sub">manual</span></button>
      <button class="btn" data-mode="off">关闭<span class="sub">off</span></button>
    </div>
  </div>

  <div class="card">
    <div class="label">执行引擎 (Transport)</div>
    <div class="seg-2" id="transportGroup">
      <button class="btn" data-transport="desktop_auto">桌面端自动<span class="sub">desktop_auto · 0费用</span></button>
      <button class="btn" data-transport="gemini_cli">Gemini CLI<span class="sub">gemini_cli · 纯后台</span></button>
      <button class="btn" data-transport="api">官方 API<span class="sub">api · GEMINI_API_KEY</span></button>
      <button class="btn" data-transport="clipboard">剪贴板兜底<span class="sub">clipboard · 手动</span></button>
    </div>
  </div>

  <div class="card">
    <div class="label">累计 Token 节省 (ROI)</div>
    <div class="stats-grid">
      <div><div class="stat-val" id="statNet">0</div><div class="stat-lbl">净节省 Tokens</div></div>
      <div><div class="stat-val" id="statIn">0</div><div class="stat-lbl">输入绕过</div></div>
      <div><div class="stat-val" id="statOut">0</div><div class="stat-lbl">输出压缩</div></div>
    </div>
  </div>

  <div class="card">
    <div class="label">本地桌面端与超时配置</div>
    <div class="field">
      <label>Gemini 桌面端路径 (desktopAppPath)</label>
      <input id="desktopPath" placeholder="例如 F:\\Gemini\\App" />
      <div id="exeHint" class="mono" style="margin-top:4px;"></div>
    </div>
    <div class="field">
      <label>等待超时秒数 (15 - 150s)</label>
      <input id="timeoutSec" type="number" min="15" max="150" />
    </div>
    <button id="saveBtn" class="primary">保存配置</button>
    <div id="toast" class="toast"></div>
  </div>

<script>
let currentState = null;

function fmt(n) {
  n = Math.max(0, Math.round(Number(n) || 0));
  if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 2400);
}

function render(data) {
  currentState = data;
  const cfg = data.config;
  const on = Boolean(cfg.enabled && cfg.mode !== 'off');
  const badge = document.getElementById('statusBadge');
  badge.textContent = on ? ('已开启 · ' + cfg.mode) : '已关闭';
  badge.className = 'badge ' + (on ? 'on' : 'off');
  document.getElementById('masterSwitch').className = 'switch ' + (on ? 'on' : '');

  document.querySelectorAll('#modeGroup .btn').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === cfg.mode);
  });
  document.querySelectorAll('#transportGroup .btn').forEach(b => {
    b.classList.toggle('active', b.dataset.transport === cfg.transport);
  });

  document.getElementById('desktopPath').value = cfg.desktopAppPath || '';
  document.getElementById('timeoutSec').value = cfg.desktopTimeoutSec || 90;
  document.getElementById('exeHint').textContent = data.desktopExecutableDetected
    ? ('已检测到: ' + data.desktopExecutableDetected)
    : '未检测到本地 Gemini.exe';

  const s = data.stats || {};
  document.getElementById('statNet').textContent = fmt(s.estimatedNetTokensSaved);
  document.getElementById('statIn').textContent = fmt(s.totalInputTokensBypassed);
  document.getElementById('statOut').textContent = fmt(s.totalOutputTokensCompressed);
}

async function refresh() {
  const res = await fetch('/api/state');
  const data = await res.json();
  render(data);
}

async function updateConfig(patch, msg) {
  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json();
  render(data);
  if (msg) showToast(msg);
}

document.getElementById('masterSwitch').addEventListener('click', () => {
  const isOn = currentState && currentState.config.enabled && currentState.config.mode !== 'off';
  updateConfig(isOn ? { enabled: false, mode: 'off' } : { enabled: true, mode: 'ask' }, isOn ? '已关闭插件' : '已开启插件 (ask)');
});

document.querySelectorAll('#modeGroup .btn').forEach(b => {
  b.addEventListener('click', () => updateConfig({ mode: b.dataset.mode }, '已切换模式: ' + b.dataset.mode));
});

document.querySelectorAll('#transportGroup .btn').forEach(b => {
  b.addEventListener('click', () => updateConfig({ transport: b.dataset.transport }, '已切换引擎: ' + b.dataset.transport));
});

document.getElementById('saveBtn').addEventListener('click', () => {
  const desktopAppPath = document.getElementById('desktopPath').value.trim();
  const desktopTimeoutSec = Math.max(15, Math.min(150, parseInt(document.getElementById('timeoutSec').value, 10) || 90));
  updateConfig({ desktopAppPath, desktopTimeoutSec }, '配置已保存');
});

refresh();
setInterval(refresh, 5000);
</script>
</body>
</html>`;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function getStatePayload() {
  const config = loadConfig();
  return {
    config,
    desktopExecutableDetected: resolveDesktopExecutable(config.desktopAppPath),
    stats: readStats(8),
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${BIND_HOST}:${PORT}`);

  if (url.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return res.end(HTML);
  }
  if (url.pathname === "/api/state" && req.method === "GET") {
    return sendJson(res, 200, getStatePayload());
  }
  if (url.pathname === "/api/config" && req.method === "POST") {
    let raw = "";
    req.on("data", (c) => {
      raw += c.toString("utf8");
      if (raw.length > 32_768) req.destroy();
    });
    req.on("end", () => {
      try {
        const patch = JSON.parse(raw || "{}");
        saveConfig(patch);
        sendJson(res, 200, getStatePayload());
      } catch (err) {
        sendJson(res, 400, { error: String(err) });
      }
    });
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, BIND_HOST, () => {
  process.stderr.write(`[gemini-handoff-panel] Listening on http://${BIND_HOST}:${PORT}\n`);
});

process.on("SIGINT", () => { server.close(() => process.exit(0)); });
process.on("SIGTERM", () => { server.close(() => process.exit(0)); });
