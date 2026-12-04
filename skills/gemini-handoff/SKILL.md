---
name: gemini-handoff
description: 将 Antigravity 中的重思考/大文本/独立代码生成任务按用户勾选外包给本地 Gemini 桌面端（或网页端）完成并结构化回传，严格控制 Token 净收益并由用户自选模型。支持随时切换开关与模式（ask / manual / off）。
---

# Gemini Desktop Handoff Skill

This skill governs how Antigravity collaborates with the user's local **Gemini Desktop / Web** client via the `gemini-handoff` MCP server (`handoff_config`, `handoff_pack`, `handoff_collect`, `handoff_read_section`, `handoff_stats`).

## 1. Mode & Toggle Control

Always respect the user's configured mode (`handoff_config({ action: "get" })`):

- **`off` (`enabled: false`)**: Do NOT suggest or invoke handoff. Work normally inside Antigravity.
- **`ask` (Form 1 — Interactive Subtask Selection, default)**:
  - For **substantial, multi-part, or heavy-reasoning tasks**, briefly split the work into subtasks and classify each:
    - **Good for Gemini Desktop**: architecture design, RFC/spec writing, deep research, long-doc summarization, large standalone module/test generation, broad code review (**high reasoning, low local-tool loop**).
    - **Keep in Antigravity**: quick edits, multi-step debugging, running builds/tests, git operations, small lookups (**high tool frequency, low reasoning**).
  - Use `ask_question` (multi-select) so the **user chooses exactly which subtasks to hand off**, and state the recommended model for each (the user selects the model in Gemini Desktop).
- **`manual` (Form 2 — Silent)**: Stay completely silent unless the user explicitly asks to hand off a task, collect a reply, toggle mode, or view stats.

When the user asks to turn the plugin on/off, switch modes, or set their Gemini desktop path (e.g. `F:\Gemini\App`), call `handoff_config({ action: "set", ... })`.

## 2. Strict Token ROI Guardrails (Never Burn More Tokens!)

1. **Zero-Token-Relay Packing**:
   - NEVER read large files into Antigravity's own context just to forward them to Gemini Desktop.
   - Pass `workspaceRoot` and `filePaths` directly to `handoff_pack`; the local MCP server reads, trims, and packs them directly from disk into the clipboard and `.handoff/outbox/`.
2. **Handoff Threshold**:
   - Never hand off trivial tasks that Antigravity can finish in 1–2 tool calls. If handoff overhead exceeds local effort, do it locally.
3. **Summary-First Collection**:
   - When the user says they copied Gemini Desktop's reply, call `handoff_collect({ taskId, source: "clipboard", workspaceRoot })`.
   - Inspect ONLY the compact summary and section index returned.
   - Fetch individual code blocks on demand via `handoff_read_section({ taskId, sectionId, workspaceRoot })` instead of reading the full raw inbox file.

## 3. Handoff Workflow

1. **Pack & Dispatch**:
   - Call `handoff_pack` with concise `title`, `goal`, `workspaceRoot`, `filePaths` (only necessary files), `recommendedModel`, and `expectedFormat` (`code_blocks` | `unified_diff` | `markdown` | `json`).
   - Tell the user:
     - The `taskId`
     - That the prompt is ready in their clipboard (and outbox path as fallback)
     - Which model is recommended to select in Gemini Desktop
     - To paste (`Ctrl+V`), send, and copy the reply back when ready.
2. **Collect & Verify**:
   - Call `handoff_collect`.
   - Check `targetFileSafe` on every code section; **never write to any path where `targetFileSafe === false`**.
   - Pull only needed sections via `handoff_read_section`, review them critically as external drafts, apply edits carefully, and run local build/tests to verify correctness.
3. **ROI Transparency**:
   - When asked about savings or verification, call `handoff_stats` to report cumulative input tokens bypassed and output tokens compressed.
