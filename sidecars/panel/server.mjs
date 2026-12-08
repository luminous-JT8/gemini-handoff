import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, saveConfig, readLiveStatus, resetLiveStatus, resolveDesktopExecutable, readStats, launchWebLoginWindow } from "./store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIND_HOST = "127.0.0.1";
const PORT = parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || "8097", 10);

const STATIC_FILES = {
  "/": ["panel.html", "text/html; charset=utf-8"],
  "/index.html": ["panel.html", "text/html; charset=utf-8"],
  "/panel.css": ["panel.css", "text/css; charset=utf-8"],
  "/panel.js": ["panel.js", "application/javascript; charset=utf-8"],
};

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
}

/** 汇总当前侧栏面板状态快照 */
function getStatePayload() {
  const config = loadConfig();
  return {
    config,
    liveStatus: readLiveStatus(),
    desktopExecutableDetected: resolveDesktopExecutable(config.desktopAppPath),
    stats: readStats(6),
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${BIND_HOST}:${PORT}`);

  if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });

  // 静态资源路由
  const staticEntry = STATIC_FILES[url.pathname];
  if (staticEntry && req.method === "GET") {
    const filePath = path.join(__dirname, staticEntry[0]);
    try {
      const content = fs.readFileSync(filePath, "utf8");
      res.writeHead(200, { "Content-Type": staticEntry[1], "Cache-Control": "no-store" });
      return res.end(content);
    } catch (err) {
      return sendJson(res, 500, { error: `Static load failed: ${String(err)}` });
    }
  }

  if (url.pathname === "/api/state" && req.method === "GET") {
    return sendJson(res, 200, getStatePayload());
  }

  if (url.pathname === "/api/status/reset" && req.method === "POST") {
    resetLiveStatus();
    return sendJson(res, 200, getStatePayload());
  }

  if (url.pathname === "/api/web-login" && req.method === "POST") {
    return sendJson(res, 200, launchWebLoginWindow());
  }

  if (url.pathname === "/api/config" && req.method === "POST") {
    let raw = "";
    req.on("data", (c) => { raw += c.toString("utf8"); if (raw.length > 32_768) req.destroy(); });
    req.on("end", () => {
      try {
        saveConfig(JSON.parse(raw || "{}"));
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
