import { chromium } from "playwright-core";
import { findSystemChromium, GEMINI_WEB_URL, getWebProfileDir, launchWebLoginWindow } from "./web-browser.js";

export interface WebTransportResult {
  ok: boolean;
  responseText?: string;
  transportUsed: "web_auto";
  error?: string;
}

/** 浏览器端执行：提取最新一条 Gemini 回复并保留代码块围栏 Markdown */
const EXTRACT_LATEST_REPLY_FN = `() => {
  const nodes = document.querySelectorAll('model-response, message-content, .model-response-text, [data-test-id="model-response"]');
  if (!nodes.length) return "";
  const last = nodes[nodes.length - 1];
  const root = last.querySelector('.markdown, .model-response-text') || last;

  function toMd(node) {
    if (node.nodeType === 3) return node.textContent || "";
    if (node.nodeType !== 1) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "button" || tag === "mat-icon" || tag === "svg") return "";
    if (tag === "pre") {
      const code = node.querySelector("code");
      const cls = (code && code.className) || "";
      const m = cls.match(/language-([\\w-]+)/);
      const lang = m ? m[1] : "";
      const text = (code ? code.textContent : node.textContent) || "";
      return "\\n\`\`\`" + lang + "\\n" + text.replace(/\\n+$/, "") + "\\n\`\`\`\\n\\n";
    }
    if (tag === "code" && (!node.parentElement || node.parentElement.tagName.toLowerCase() !== "pre")) {
      return "\`" + (node.textContent || "") + "\`";
    }
    if (tag === "br") return "\\n";
    let inner = "";
    for (const child of node.childNodes) inner += toMd(child);
    if (tag === "p" || tag === "div") return inner.trim() ? inner.trim() + "\\n\\n" : "";
    if (tag === "li") return "- " + inner.trim() + "\\n";
    if (/^h[1-6]$/.test(tag)) return "#".repeat(Number(tag[1])) + " " + inner.trim() + "\\n\\n";
    return inner;
  }
  return toMd(root).replace(/\\n{3,}/g, "\\n\\n").trim();
}`;

/** 浏览器端执行：检测页面是否仍在生成回答 */
const IS_GENERATING_FN = `() => {
  const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
  return btns.some((b) => {
    const label = ((b.getAttribute("aria-label") || "") + " " + (b.textContent || "")).trim();
    const rect = b.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && /Stop generating|Stop response|停止生成|停止回答|^Stop$|^停止$/i.test(label);
  });
}`;

/**
 * 通过独立持久化后台浏览器执行网页端 Gemini 投递与抓取：
 * 100% 不抢占桌面鼠标与前台焦点，不污染系统剪贴板，每次打开 /app 自动开启新会话。
 */
export async function dispatchViaWebAuto(promptText: string, timeoutSec: number): Promise<WebTransportResult> {
  const executablePath = findSystemChromium();
  if (!executablePath) {
    return { ok: false, transportUsed: "web_auto", error: "未检测到本机 Chrome 或 Edge，无法启动 web_auto 后台引擎。" };
  }

  const profileDir = getWebProfileDir();
  const timeoutMs = Math.max(20, Math.min(180, timeoutSec)) * 1000;
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | null = null;

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath,
      headless: true,
      viewport: { width: 1280, height: 900 },
      args: ["--disable-blink-features=AutomationControlled", "--no-first-run"],
    });
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(GEMINI_WEB_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(1800);

    // 检测是否被重定向到 Google 登录页或未登录状态
    const currentUrl = page.url();
    if (/accounts\.google\.com/i.test(currentUrl)) {
      await context.close();
      context = null;
      launchWebLoginWindow();
      return {
        ok: false,
        transportUsed: "web_auto",
        error: "网页端 Gemini 尚未登录：已自动为您弹出独立浏览器窗口，请登录 Google 账号后关闭窗口再重试。",
      };
    }

    // 定位 Gemini 网页端输入框（兼容新版 rich-textarea 与通用 contenteditable）
    const editor = page.locator('rich-textarea .ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea').first();
    try {
      await editor.waitFor({ state: "visible", timeout: 15_000 });
    } catch {
      await context.close();
      context = null;
      launchWebLoginWindow();
      return {
        ok: false,
        transportUsed: "web_auto",
        error: "未检测到网页端输入框（可能尚未登录或需验证）：已弹出独立浏览器窗口，请完成登录后关闭窗口再重试。",
      };
    }

    // 通过 DOM 直接注入文本并触发 input 事件（不碰系统剪贴板、不抢前台焦点）
    await editor.click();
    await editor.evaluate((el, text) => {
      if (el.tagName.toLowerCase() === "textarea") {
        (el as HTMLTextAreaElement).value = text;
      } else {
        el.textContent = text;
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    }, promptText);
    await page.waitForTimeout(350);

    // 优先点击发送按钮，兜底使用 Enter 发送
    const sendBtn = page.locator('button[aria-label*="Send"], button[aria-label*="发送"], button.send-button').first();
    if ((await sendBtn.count()) > 0 && (await sendBtn.isVisible()) && (await sendBtn.isEnabled())) {
      await sendBtn.click();
    } else {
      await page.keyboard.press("Enter");
    }

    // 轮询等待生成完成：至少观察到文本出现，且停止按钮消失、文本连续 2 次稳定
    const deadline = Date.now() + timeoutMs;
    let lastText = "";
    let stableTicks = 0;
    let sawGenerating = false;

    while (Date.now() < deadline) {
      await page.waitForTimeout(1000);
      const generating = Boolean(await page.evaluate(IS_GENERATING_FN));
      if (generating) sawGenerating = true;
      const text = String((await page.evaluate(EXTRACT_LATEST_REPLY_FN)) || "").trim();

      if (text.length > 0 && !generating) {
        if (text === lastText) {
          stableTicks++;
          if (stableTicks >= (sawGenerating ? 2 : 3)) {
            return { ok: true, responseText: text, transportUsed: "web_auto" };
          }
        } else {
          lastText = text;
          stableTicks = 0;
        }
      } else if (text.length > 0) {
        lastText = text;
        stableTicks = 0;
      }
    }

    if (lastText.length > 0) {
      return { ok: true, responseText: lastText, transportUsed: "web_auto" };
    }
    return { ok: false, transportUsed: "web_auto", error: `web_auto 等待网页端回复超时 (${timeoutSec}s)。` };
  } catch (err) {
    return { ok: false, transportUsed: "web_auto", error: `web_auto 执行异常: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    if (context) {
      try { await context.close(); } catch {}
    }
  }
}
