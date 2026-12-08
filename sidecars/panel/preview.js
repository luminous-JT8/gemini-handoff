// 无后端离线预览模式：提供灵动岛各状态一键模拟切换
window.__MOCK_MODE__ = true;
window.__MOCK_STATE__ = {
  config: { enabled: true, mode: "ask", transport: "desktop_auto", desktopAppPath: "F:\\Gemini\\App", desktopTimeoutSec: 90 },
  desktopExecutableDetected: "F:\\Gemini\\App\\Gemini.exe",
  liveStatus: { phase: "idle", message: "待机中 · 等待外包任务" },
  stats: {
    estimatedNetTokensSaved: 19712, totalInputTokensBypassed: 15840, totalOutputTokensCompressed: 3872,
    recentEntries: [
      { phase: "collect", taskId: "audit-security", estimatedTokensSaved: 2073 },
      { phase: "pack", taskId: "audit-security", estimatedTokensSaved: 11572 },
    ],
  },
};

const PRESETS = {
  idle: { phase: "idle", message: "已注入常驻规则 · 等待外包任务" },
  packing: { phase: "packing", taskId: "t-01", title: "多文件架构审计", message: "零中转读取 8 个文件 (47 KB)…", startedAt: new Date().toISOString() },
  dispatching: { phase: "dispatching", taskId: "t-01", title: "多文件架构审计", message: "已投递至 Gemini 桌面端，等待思考…", startedAt: new Date(Date.now() - 8000).toISOString() },
  completed: { phase: "completed", taskId: "t-01", title: "多文件架构审计", message: "已完成 · 净节省 ~13.6k tokens", tokensSaved: 13645, sectionsCount: 3 },
  fallback: { phase: "fallback", taskId: "t-02", title: "长文档重构方案", message: "UIA 未命中窗口，已复制至剪贴板兜底" },
  error: { phase: "error", taskId: "t-03", title: "API 调用失败", message: "未检测到 GEMINI_API_KEY 环境变量" },
};

window.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll("[data-sim]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.sim;
      if (key === "off") {
        window.__MOCK_STATE__.config.enabled = false;
        window.__MOCK_STATE__.config.mode = "off";
        window.__MOCK_STATE__.liveStatus = PRESETS.idle;
      } else {
        window.__MOCK_STATE__.config.enabled = true;
        if (window.__MOCK_STATE__.config.mode === "off") window.__MOCK_STATE__.config.mode = "ask";
        window.__MOCK_STATE__.liveStatus = { ...PRESETS[key], ...(PRESETS[key].startedAt ? { startedAt: new Date().toISOString() } : {}) };
      }
      if (window.__panelRender) window.__panelRender(window.__MOCK_STATE__);
    });
  });
});
