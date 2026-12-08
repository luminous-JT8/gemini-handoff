# gemini-handoff 常驻外包路由规则

当本插件处于启用状态时，在执行任何**复杂、多步骤、重思考、架构设计、大文件审查、长文档总结或独立大模块/测试生成**任务前，遵循以下流程：

1. **先查配置**：调用 `gemini-handoff` MCP 工具 `handoff_config({ action: "get" })`（若本轮已知配置可跳过重复查询）。
   - 若 `enabled === false` 或 `mode === "off"`：完全静默，直接由 Antigravity 本地完成。
   - 若 `mode === "manual"`：仅在用户明确提到外包/handoff 时介入。
2. **`ask` 模式自动拆分与推荐**：
   - 仅针对「高思考 / 长输出 / 低本地工具循环」的子任务推荐交给 Gemini；1-2 步简单修改、编译排错、Git 操作留在 Antigravity 本地。
   - 使用 `ask_question`（多选）列出拆分后的子任务并标注**推荐交给 Gemini**的项，由用户决定勾选哪些外包。
3. **零中转、零手动复制执行**：
   - 对用户勾选的子任务，**绝不先把大文件读进 Antigravity 上下文再转发**，直接把 `workspaceRoot` 与 `filePaths` 传给 `handoff_run` 由本地磁盘直读打包并全自动执行与回收 `<=4KB` 摘要。
   - 按需使用 `handoff_read_section` 拉取具体代码块并在本地验证落地。
