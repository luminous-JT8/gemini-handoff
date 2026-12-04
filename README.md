# Antigravity Gemini Handoff (`gemini-handoff`)

An open-source **Antigravity** plugin (MCP Server + Skill) that offloads heavy-reasoning, architecture design, long-document review, and standalone code generation tasks from Antigravity to your local **Gemini Desktop / Web** client — with **zero-token-relay packing**, **user-controlled model selection**, **strict Token ROI caps**, and **crash-proof stdio isolation**.

---

## Why This Exists

- **Save Antigravity Quota**: Offload heavy thinking / long-output tasks to Gemini Desktop or Web while keeping rapid file editing, testing, and debugging inside Antigravity.
- **Compliant & Resilient**: No cookie scraping, no undocumented private APIs, no brittle GUI click automation. You pick the exact model in Gemini Desktop and stay in full control.
- **Zero-Token-Relay Packing**: Antigravity passes only file paths + a brief goal; the local MCP server reads, trims, and packs files directly from disk into your clipboard and `.handoff/outbox/` — large source files never enter Antigravity's context just to be forwarded.
- **Summary-First Collection**: Long replies from Gemini Desktop are saved verbatim to `.handoff/inbox/`, while Antigravity receives only a compact summary + structured code section index (`<= 4KB` hard cap) and pulls specific code blocks on demand.

---

## Architecture

```mermaid
flowchart LR
    A["Antigravity Agent"] -->|"1. Pass goal + filePaths"| B["gemini-handoff MCP Server"]
    B -->|"2. Read disk directly + trim + clipboard"| C["Gemini Desktop / Web"]
    C -->|"3. User picks model, sends & copies reply"| B
    B -->|"4. Save full reply + return <=4KB summary"| A
    A -->|"5. Fetch specific section on demand & verify"| A
```

---

## Operating Modes (Toggle Anytime)

Switch modes anytime via `handoff_config` (or just tell Antigravity):

| Mode | Behavior |
| :--- | :--- |
| **`ask`** *(Default — Form 1)* | For complex tasks, Antigravity splits subtasks and asks you (multi-select) which ones to hand off to Gemini Desktop, with model suggestions. |
| **`manual`** *(Form 2)* | Silent during normal work; activates only when you explicitly ask to hand off or collect a task. |
| **`off`** | Disabled; zero intervention. |

---

## Built-in Guardrails

### Token ROI Protection
1. **Direct Disk Packing**: Files are read directly by the local MCP server, never echoed through Antigravity's LLM context.
2. **Hard Size Caps**: Enforces `maxFilesPerTask` (20), `maxFileBytes` (40 KB), `maxPackBytes` (120 KB), and `maxResponseBytes` (4 KB) on tool outputs.
3. **Built-in ROI Ledger**: Every pack & collect logs estimated bypassed input tokens and compressed output tokens (`handoff_stats`).

### Stability & Security
1. **Pure `stdio` MCP Stream**: `console.log` is redirected to `stderr`; JSON-RPC stdout can never be polluted.
2. **Non-blocking & Crash-Proof**: Global `uncaughtException`/`unhandledRejection` handlers, detached desktop launch, clipboard subprocess timeouts (`5s`), and structured error responses.
3. **Path Traversal Protection**: Every packed file and every `file=...` target in collected code blocks is checked against `workspaceRoot` via `path.resolve` / `path.relative`.

---

## Installation (Antigravity Plugin)

1. Clone this repository into your Antigravity plugins directory:
   ```bash
   git clone <your-repo-url> ~/.gemini/config/plugins/gemini-handoff
   cd ~/.gemini/config/plugins/gemini-handoff
   npm install
   npm run build
   ```
2. Run the verification suite:
   ```bash
   npm test
   ```
3. Configure your local Gemini Desktop path (optional — e.g. on Windows):
   Tell Antigravity:
   > Configure `gemini-handoff` with `desktopAppPath` set to `F:\Gemini\App` and mode `ask`.

---

## MCP Tools Provided

| Tool | Purpose |
| :--- | :--- |
| `handoff_config` | Get/set `enabled`, `mode` (`ask` / `manual` / `off`), `desktopAppPath`, `autoLaunchDesktop`, `defaultModelHint`. |
| `handoff_pack` | Read local files directly from disk, build contract prompt, write `.handoff/outbox/<taskId>.md`, copy to clipboard, and optionally launch Gemini Desktop. |
| `handoff_collect` | Collect reply from clipboard / inbox file, save full raw text to `.handoff/inbox/`, return compact summary + section index. |
| `handoff_read_section` | Read a single parsed code block (`S1`, `S2`, ...) on demand with strict byte caps. |
| `handoff_stats` | Display cumulative Token ROI ledger and recent tasks. |

---

## Verification & Real A/B Token Benchmark

### Measured E2E Handoff (Windows + Gemini Desktop `F:\Gemini\App`)

Real task: **Full Security & Ergonomics Audit of `gemini-handoff`** (8 TypeScript source & test files, 47,609 bytes packed directly from disk → Gemini Desktop → collected via clipboard).

| Metric | Without Handoff (Direct in Antigravity) | With `gemini-handoff` | Savings |
| :--- | ---: | ---: | ---: |
| **Input context loaded into Antigravity** | ~11,902 tokens (8 files read into context) | ~330 tokens (path list + brief goal only) | **11,572 tokens bypassed (-97.2%)** |
| **Output loaded back into Antigravity** | ~2,246 tokens (8,990 B full audit reply) | 173 tokens (`<<<HANDOFF_SUMMARY>>>` + index) | **2,073 tokens compressed (-92.3%)** |
| **Total Antigravity Token Footprint** | **~14,148 tokens** | **~503 tokens** | **~13,645 net tokens saved (-96.4%)** |

> **Tip**: In Gemini Desktop/Web, click the **"Copy"** icon on the response (rather than dragging to highlight rendered HTML) so fenced code blocks (` ```ts `) are preserved for `handoff_read_section`.

### Pre-Release Checklist

- [x] Unit tests: config recovery, path traversal & symlink defense, UTF-8 byte truncation, binary skip, ROI ledger (`npm test`)
- [x] Live MCP `stdio` integration test: full `initialize` → `tools/list` → `tools/call` lifecycle + error survival (`npm test`)
- [x] Local E2E smoke test with Gemini Desktop client (`F:\Gemini\App\Gemini.exe`) via live Antigravity MCP server
- [x] Real A/B Token comparison recorded in this README

## License

MIT
