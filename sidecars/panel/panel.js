// Gemini Handoff 灵动岛侧栏面板前端逻辑 - 状态渲染
const TRANSPORT_LABELS = { web_auto: "网页后台", desktop_auto: "桌面自动", gemini_cli: "Gemini CLI", api: "官方 API", clipboard: "剪贴板" };
const RUNNING_PHASES = new Set(["packing", "dispatching", "waiting_reply", "collecting"]);
const PHASE_TITLES = {
  idle: "Gemini Handoff · 待机", packing: "零中转打包磁盘上下文",
  dispatching: "正在投递至 Gemini", waiting_reply: "Gemini 深度思考中",
  collecting: "抓取回复并压缩索引", completed: "外包任务已完成",
  fallback: "已降级至剪贴板模式", error: "外包执行异常",
};

let currentState = null;
let demoTimer = null;
let pollTimer = null;
let isExpanded = false;

function fmt(n) {
  n = Math.max(0, Math.round(Number(n) || 0));
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "k";
  return String(n);
}

function showToast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  setTimeout(() => { if (el.textContent === msg) el.textContent = ""; }, 2400);
}

/** 渲染顶部灵动岛胶囊与抽屉详情 */
function renderIsland(cfg, live) {
  const island = document.getElementById("island");
  const isOn = Boolean(cfg.enabled && cfg.mode !== "off");
  const phase = !isOn && live.phase === "idle" ? "off" : (live.phase || "idle");
  const cls = RUNNING_PHASES.has(phase) ? "phase-running" : `phase-${phase}`;
  island.className = `island ${cls}${isExpanded ? " expanded" : ""}`;
  island.setAttribute("aria-expanded", String(isExpanded));

  const titleEl = document.getElementById("islandTitle");
  const subEl = document.getElementById("islandSub");
  const pillEl = document.getElementById("islandPill");
  const metaEl = document.getElementById("drawerMeta");
  const tipEl = document.getElementById("drawerTip");

  titleEl.textContent = phase === "off" ? "Gemini Handoff · 已关闭" : (PHASE_TITLES[phase] || live.phase);
  subEl.textContent = phase === "off" ? "点击下方总开关即可重新启用" : (live.message || "等待外包任务");

  if (RUNNING_PHASES.has(phase)) {
    const sec = live.startedAt ? Math.max(1, Math.round((Date.now() - Date.parse(live.startedAt)) / 1000)) : 1;
    pillEl.textContent = `${sec}s`;
  } else if (phase === "completed" && live.tokensSaved) {
    pillEl.textContent = `省 ${fmt(live.tokensSaved)}`;
  } else if (phase === "error") {
    pillEl.textContent = "需关注";
  } else {
    pillEl.textContent = TRANSPORT_LABELS[cfg.transport] || cfg.transport;
  }

  const taskLine = live.taskId ? `任务: ${live.title || live.taskId}` : `当前模式: ${cfg.mode} · 引擎: ${TRANSPORT_LABELS[cfg.transport] || cfg.transport}`;
  const secLine = live.sectionsCount ? ` · 解析 ${live.sectionsCount} 个代码块` : "";
  metaEl.textContent = `${taskLine}${secLine}`;

  if (phase === "completed") tipEl.textContent = "响应提示：完整回复已落盘至 .handoff/inbox/，在对话中可按需读取 S1/S2 代码块。";
  else if (phase === "fallback") tipEl.textContent = "响应提示：Prompt 已复制到剪贴板，在 Gemini 粘贴发送后回复“收集结果”即可。";
  else if (phase === "error") tipEl.textContent = "排查提示：检查 Gemini.exe 路径或切换到 gemini_cli / clipboard 引擎重试。";
  else if (RUNNING_PHASES.has(phase)) tipEl.textContent = "实时进度：文件直接从磁盘读取，零上下文中转，正在等待本地 Gemini 响应…";
  else tipEl.textContent = "常驻规则已就绪：遇到多文件审计、长文总结或独立模块生成时将自动推荐外包。";
}

/** 渲染完整面板状态 */
function render(data) {
  currentState = data;
  const cfg = data.config;
  const on = Boolean(cfg.enabled && cfg.mode !== "off");
  const badge = document.getElementById("statusBadge");
  badge.textContent = on ? `已开启 · ${cfg.mode}` : "已关闭";
  badge.className = "badge " + (on ? "on" : "off");
  document.getElementById("masterSwitch").className = "switch " + (on ? "on" : "");
  document.querySelectorAll("#modeGroup .btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === cfg.mode));
  document.querySelectorAll("[data-transport]").forEach((b) => b.classList.toggle("active", b.dataset.transport === cfg.transport));

  const dp = document.getElementById("desktopPath");
  const ts = document.getElementById("timeoutSec");
  if (document.activeElement !== dp) dp.value = cfg.desktopAppPath || "";
  if (document.activeElement !== ts) ts.value = cfg.desktopTimeoutSec || 90;
  document.getElementById("exeHint").textContent = data.desktopExecutableDetected ? `已检测到: ${data.desktopExecutableDetected}` : "未检测到本地 Gemini.exe";

  const s = data.stats || {};
  document.getElementById("statNet").textContent = fmt(s.estimatedNetTokensSaved);
  document.getElementById("statIn").textContent = fmt(s.totalInputTokensBypassed);
  document.getElementById("statOut").textContent = fmt(s.totalOutputTokensCompressed);
  const recentEl = document.getElementById("recentList");
  const items = (s.recentEntries || []).slice(0, 3);
  recentEl.innerHTML = items.length
    ? items.map((e) => `<div class="recent-item"><strong>${e.phase === "pack" ? "📦 打包" : "✨ 收集"} · ${e.taskId || ""}</strong><span class="recent-save">省 ${fmt(e.estimatedTokensSaved)}</span></div>`).join("")
    : `<div class="recent-item"><span>尚无调用记录 · 新对话开启后会自动识别外包时机</span></div>`;

  renderIsland(cfg, data.liveStatus || { phase: "idle", message: "待机中 · 等待外包任务" });
}

/** 自适应轮询：执行态 1.1s，待机态 2.8s */
function schedulePoll() {
  clearTimeout(pollTimer);
  if (window.__MOCK_MODE__) return;
  const phase = currentState?.liveStatus?.phase || "idle";
  const delay = RUNNING_PHASES.has(phase) ? 1100 : 2800;
  pollTimer = setTimeout(refresh, delay);
}

async function refresh() {
  if (window.__MOCK_MODE__) { render(window.__MOCK_STATE__); return; }
  try {
    const res = await fetch("/api/state");
    render(await res.json());
  } catch {}
  schedulePoll();
}

async function updateConfig(patch, msg) {
  if (window.__MOCK_MODE__) {
    Object.assign(window.__MOCK_STATE__.config, patch);
    if (patch.mode === "off") window.__MOCK_STATE__.config.enabled = false;
    else if (patch.mode) window.__MOCK_STATE__.config.enabled = true;
    render(window.__MOCK_STATE__);
    if (msg) showToast(msg);
    return;
  }
  const res = await fetch("/api/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
  render(await res.json());
  if (msg) showToast(msg);
}

async function resetStatus() {
  clearTimeout(demoTimer);
  if (window.__MOCK_MODE__) {
    window.__MOCK_STATE__.liveStatus = { phase: "idle", message: "待机中 · 等待外包任务" };
    render(window.__MOCK_STATE__);
    return;
  }
  const res = await fetch("/api/status/reset", { method: "POST" });
  render(await res.json());
  showToast("灵动岛已归位待机");
}

/** 一键演示灵动岛流光全流程（仅前端视觉演示，不写磁盘） */
function runIslandDemo() {
  clearTimeout(demoTimer);
  const startedAt = new Date().toISOString();
  const steps = [
    { phase: "packing", title: "多文件安全审计", taskId: "demo-01", message: "正在从磁盘打包 8 个文件 (47 KB)…", startedAt },
    { phase: "dispatching", title: "多文件安全审计", taskId: "demo-01", message: "已投递至 Gemini 桌面端，等待思考响应…", startedAt },
    { phase: "completed", title: "多文件安全审计", taskId: "demo-01", message: "已完成 · 净节省 ~13.6k tokens", tokensSaved: 13645, sectionsCount: 3 },
  ];
  let i = 0;
  isExpanded = true;
  const tick = () => {
    if (!currentState) return;
    renderIsland(currentState.config, steps[i]);
    i++;
    if (i < steps.length) demoTimer = setTimeout(tick, 1800);
  };
  tick();
}

// 绑定交互事件
document.getElementById("island").addEventListener("click", (e) => {
  if (e.target.closest("button")) return;
  isExpanded = !isExpanded;
  if (currentState) renderIsland(currentState.config, currentState.liveStatus || { phase: "idle", message: "待机中" });
});
document.getElementById("demoBtn").addEventListener("click", (e) => { e.stopPropagation(); runIslandDemo(); });
document.getElementById("resetStatusBtn").addEventListener("click", (e) => { e.stopPropagation(); resetStatus(); });
document.getElementById("collapseBtn").addEventListener("click", (e) => { e.stopPropagation(); isExpanded = false; if (currentState) renderIsland(currentState.config, currentState.liveStatus || { phase: "idle", message: "待机中" }); });
document.getElementById("masterSwitch").addEventListener("click", () => {
  const isOn = currentState && currentState.config.enabled && currentState.config.mode !== "off";
  updateConfig(isOn ? { enabled: false, mode: "off" } : { enabled: true, mode: "ask" }, isOn ? "已关闭插件" : "已开启插件 (ask)");
});
document.querySelectorAll("#modeGroup .btn").forEach((b) => b.addEventListener("click", () => updateConfig({ mode: b.dataset.mode }, "已切换模式: " + b.dataset.mode)));
document.querySelectorAll("[data-transport]").forEach((b) => b.addEventListener("click", () => updateConfig({ transport: b.dataset.transport }, "已切换引擎: " + b.dataset.transport)));
const webLoginBtn = document.getElementById("webLoginBtn");
if (webLoginBtn) {
  webLoginBtn.addEventListener("click", async () => {
    if (window.__MOCK_MODE__) { showToast("预览模式：真实侧栏将弹出独立 Chrome/Edge 登录窗口"); return; }
    const res = await fetch("/api/web-login", { method: "POST" });
    const data = await res.json();
    showToast(data.message || "已触发登录窗口");
  });
}
document.getElementById("saveBtn").addEventListener("click", () => {
  const desktopAppPath = document.getElementById("desktopPath").value.trim();
  const desktopTimeoutSec = Math.max(15, Math.min(150, parseInt(document.getElementById("timeoutSec").value, 10) || 90));
  updateConfig({ desktopAppPath, desktopTimeoutSec }, "配置已保存");
});

window.__panelRender = render;
refresh();
