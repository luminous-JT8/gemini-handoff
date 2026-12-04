---
name: gemini-handoff
description: 将 Antigravity 中的重思考/大文本/独立代码生成任务按用户勾选全自动外包给本地 Gemini（支持桌面端 UIA 自动驱动、官方 Gemini CLI 或 API，零手动复制粘贴），严格控制 Token 净收益。支持随时切换开关、模式（ask / manual / off）与执行引擎。
---

# Gemini Handoff Skill (Zero-Copy-Paste Automated Workflow)

This skill governs how Antigravity delegates heavy-reasoning / long-output subtasks to Gemini via the `gemini-handoff` MCP server (`handoff_config`, `handoff_run`, `handoff_read_section`, `handoff_stats`, plus manual fallbacks `handoff_pack` / `handoff_collect`).

**User's Only Two Decisions**:
1. Whether the plugin is enabled (`ask` / `manual` / `off`) and which transport engine to use (`desktop_auto` | `gemini_cli` | `api` | `clipboard`).
2. Which recommended subtasks (via multi-select) should be handed off to Gemini.

**Never ask the user to manually copy-paste prompts or replies** unless `handoff_run` explicitly returns `status: "awaiting_manual_collect"` as a fallback.

## 1. Mode & Transport Control

Always check the user's configured mode (`handoff_config({ action: "get" })`):

- **`off` (`enabled: false`)**: Do NOT suggest or invoke handoff. Work normally inside Antigravity.
- **`ask` (Default — Interactive Subtask Recommendation)**:
  - For **substantial, multi-part, or heavy-reasoning tasks**, split the work into clear subtasks and label which ones are **Recommended for Gemini**:
    - **Recommended for Gemini**: architecture design, RFC/spec writing, deep research, broad security/code review, long-doc summarization, large standalone module or test generation (**high reasoning / long output, low local-tool loop**).
    - **Keep in Antigravity**: quick targeted edits, multi-step debugging, running builds/tests, git operations, small lookups (**high tool frequency, low reasoning**).
  - Use `ask_question` (multi-select) so the **user simply checks which subtasks to hand off**.
- **`manual` (Silent)**: Stay silent unless the user explicitly asks to hand off a task, change settings, or view stats.

When the user asks to toggle the plugin, switch modes, change transport (`desktop_auto` / `gemini_cli` / `api` / `clipboard`), or update `desktopAppPath`, call `handoff_config({ action: "set", ... })`.

## 2. Strict Token ROI Guardrails

1. **Zero-Token-Relay Packing**:
   - NEVER read large files into Antigravity's own context just to forward them to Gemini.
   - Pass `workspaceRoot` and `filePaths` directly to `handoff_run`; the local MCP server reads, trims, and dispatches them directly from disk.
2. **Handoff Threshold**:
   - Never hand off trivial tasks that Antigravity can finish in 1–2 tool calls.
3. **Summary-First Collection**:
   - `handoff_run` saves the full raw reply to `.handoff/inbox/<taskId>.md` and returns ONLY a compact summary + code section index (`<= 4KB`).
   - Fetch only needed code blocks on demand via `handoff_read_section({ taskId, sectionId, workspaceRoot })`.

## 3. Automated Handoff Workflow (Zero Manual Copy-Paste)

1. **Recommend & Let User Check**:
   - Present the subtask split and use `ask_question` (multi-select) with clear recommendations for Gemini.
2. **One-Shot Automated Dispatch & Collect (`handoff_run`)**:
   - For each subtask the user checked, call `handoff_run` with concise `title`, `goal`, `workspaceRoot`, `filePaths` (only necessary files), `recommendedModel`, and `expectedFormat` (`code_blocks` | `unified_diff` | `markdown` | `json`).
   - `handoff_run` automatically packs from disk, dispatches via the configured transport (`desktop_auto` driving local Gemini Desktop by default, or headless `gemini_cli` / `api`), waits for the reply, and returns the compact summary + section index.
   - Only if `status === "awaiting_manual_collect"` (e.g. UIA fallback or `transport="clipboard"`), inform the user of `fallbackReason` and `outboxPath`, and call `handoff_collect` once they reply.
3. **Verify & Apply**:
   - Check `targetFileSafe` on every code section; **never write to any path where `targetFileSafe === false`**.
   - Pull only needed sections via `handoff_read_section`, review critically, apply edits, and run local build/tests.
4. **ROI Transparency**:
   - Call `handoff_stats` whenever the user asks about Token savings.
