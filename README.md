# deepseek-mcp (OpenCode Go fork)

An [MCP](https://modelcontextprotocol.io) server that spawns an **OpenCode Go-backed Claude Code sub-session as a tool**.

It exposes two tools to an upper Claude Code session: `deepseek` starts a fresh `claude` subprocess wired to [OpenCode Go](https://opencode.ai)'s Anthropic-compatible endpoint, runs the prompt with the full agentic loop (file edits, tool use, subagents), streams progress back as MCP log notifications, and returns the final text plus a `session_id`. `deepseek-reply` continues a session.

Fork of [N7Utb/deepseek-mcp](https://github.com/N7Utb/deepseek-mcp) (MIT), modernized and hardened for the OpenCode Go API.

---

## Requirements

- [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) (`claude`) on `PATH`
- Node.js ≥ 18
- An OpenCode Go API key (`oc_sk_...`) from the OpenCode Console

## Install

Clone, build, and register the server with Claude Code (pointing at `dist/index.js`):

```bash
git clone https://github.com/inevitabledawn/deepseek-mcp.git
cd deepseek-mcp
npm ci && npm run build
claude mcp add deepseek -e OPENCODE_API_KEY=oc_sk_... -- node /absolute/path/to/deepseek-mcp/dist/index.js
```

Scopes: default is local to the current project; add `-s user` for all projects, or `-s project` to commit `.mcp.json` (leave the key out and let each teammate export `OPENCODE_API_KEY`).

Verify with `claude mcp list` / `claude mcp get deepseek`, or `/mcp` inside Claude Code.

Optional server env knobs:

| Variable | Default | Meaning |
|---|---|---|
| `OPENCODE_API_KEY` | — (required) | OpenCode Go API key (`oc_sk_...`) |
| `OPENCODE_GO_WORKER_MODE` | `acceptEdits` | Default `--permission-mode` for workers |
| `OPENCODE_GO_ALLOW_BYPASS` | unset | Set to `1` to permit `bypassPermissions` |

---

## Endpoint and models

| Env var (child `claude`) | Value |
|---|---|
| `ANTHROPIC_BASE_URL` | `https://opencode.ai/inference/go/anthropic` |
| `ANTHROPIC_AUTH_TOKEN` | your OpenCode Go key (`oc_sk_...`) |
| `ANTHROPIC_MODEL` | `deepseek-v4.1-flash` (or `model` arg, e.g. `deepseek-v4-pro`) |
| `ANTHROPIC_DEFAULT_OPUS_MODEL` | same as primary |
| `ANTHROPIC_DEFAULT_SONNET_MODEL` | same as primary |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | `deepseek-v4.1-flash` |
| `CLAUDE_CODE_SUBAGENT_MODEL` | `deepseek-v4.1-flash` |
| `CLAUDE_CODE_EFFORT_LEVEL` | `max` |
| `OPENCODE_GO_WORKER` | `1` (recursion marker for nested workers) |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `1` |

Available Go models include `deepseek-v4.1-flash` (default) and `deepseek-v4-pro` (pass `model: "deepseek-v4-pro"` per call).

---

## Tools

### `deepseek`

| Field | Type | Required | Description |
|---|---|---|---|
| `prompt` | string | ✓ | Task / instructions for the sub-session |
| `cwd` | string | | Working directory. Defaults to the MCP server's launch cwd; must resolve (realpath) to that directory or a path under it |
| `model` | string | | Override primary model (default `deepseek-v4.1-flash`) |
| `permission_mode` | enum | | `manual` / `acceptEdits` / `auto` / `dontAsk` / `plan` / `bypassPermissions` (see below) |
| `timeout_ms` | integer | | Hard timeout in ms (integer `> 0` and `<= 86,400,000`; default `1,800,000` = 30 min) |

Returns `{ session_id, final_text, exit_code, message_count }` plus the final text and session id as content.

### `deepseek-reply`

Same fields, but requires `session_id` and resumes that session.

**Session origin:** `deepseek` always returns the server-generated UUID (session ids reported by the CLI on stdout are ignored and never enter the registry; failed runs are not registered). `deepseek-reply` only accepts `session_id` values issued by this MCP server process since it started (an in-memory registry populated by successful `deepseek` calls), and the caller-supplied id stays authoritative in the reply. Sessions from earlier server runs or foreign Claude Code sessions are rejected, so `--resume` cannot be pointed at an arbitrary local transcript to forward it to Go. Resume only works for sessions issued since server start, and CLI-side session id rotation is not tracked — keep using the id returned by `deepseek`. Restarting the server clears the registry.

**Permission modes:** the default comes from `OPENCODE_GO_WORKER_MODE` (default `acceptEdits`); an explicit `permission_mode` arg overrides it. `bypassPermissions` is accepted only when `OPENCODE_GO_ALLOW_BYPASS=1` is set in the MCP server env — otherwise the call fails closed with an error.

**Headless workers:** a spawned `claude --print` session cannot answer permission prompts. `acceptEdits` (the default) lets the sub-session edit files; pass `permission_mode: "bypassPermissions"` (with `OPENCODE_GO_ALLOW_BYPASS=1`) if it must also run commands without prompts.

---

## Claude Code plugin: DeepSeek workers + usage/worker band

The repo root is a local Claude Code plugin marketplace (`deepseek-local`) with one plugin: `plugins/deepseek-orchestrator` (0.2.4).

- **What it does:** a `tool.call` hook intercepts native `Agent` / `Task` tool calls in top-level Claude Code sessions and runs them through the user-scope `deepseek` MCP server instead, returning the worker's `final_text` as the Agent tool result. Inside the worker child (`OPENCODE_GO_WORKER=1`) the hook stands down, so nested Agent calls run natively. A `prompt.compose` hook appends a session-scoped `deepseek-orchestrator:worker-orchestration` system prompt section (which survives compaction) telling Claude how to orchestrate DeepSeek workers, and the plugin ships a matching `worker-orchestration` skill. The same mod draws one compact, centered, single-line row above the prompt with your OpenCode Go usage limits and a live counter of the DeepSeek workers it routed. The row is surface-aware: Claude Desktop draws the real OpenCode icon and donut-ring images with dim sector labels and no percent text (the ring carries the value), while the terminal TUI (and other non-desktop surfaces) draws one pure-Text line with pie-chart glyphs and percents:

  ```text
  Desktop:   [OpenCode icon]  [ring] 5h  │  [ring] 7d  │  [ring] mo  ·  5 done  ·  1 failed
  Terminal:  OpenCode  5h ◔ 30%  │  7d ◑ 45%  │  mo ◑ 50%  ·  1 running
  ```

- **Desktop images:** the centered group starts with the real OpenCode mark (official 96×96 PNG, embedded as base64 and drawn as a 2-column × 1-row `Image` leaf, alt `OpenCode`) followed by one bodyless donut ring per limit, drawn as a procedurally generated 16×16 RGBA `Image` (2 columns × 1 row, 4×4 supersampled, blank alt). The ring is a 2.75 px stroke on a transparent canvas: the filled arc runs clockwise from 12 o'clock in Claude coral (`#D97757`) over a faint same-hue track (alpha 36/255). Each ring is followed by its dim `5h`/`7d`/`mo` label only — no percent text on Desktop — with dim `│` dividers between sectors; a rate-limited meter's ring and label turn red (`#E5484D`, bold).
- **Terminal TUI text line:** on the terminal and any other non-desktop surface the band has no `Image` leaves; it is a centered `Box` around one `Text` line starting with the dim `OpenCode` brand, then per sector the dim label, a rounded-to-nearest-25 pie glyph, and the plain percent, separated by dim `│` dividers: `○` for 0–12% (dim), `◔` 13–37%, `◑` 38–62%, `◕` 63–87%, `●` 88–100% (nonzero glyphs in the `claude` accent and bold). A rate-limited meter's glyph, label, and percent are red and bold (`5h ● 100%`).
- **Usage limits:** rolling 5-hour usage (`5h`), weekly usage (`7d`), and monthly usage (`mo`) as whole-number percents from `GET https://opencode.ai/inference/go/v1/usage` (Bearer auth). Missing meters are skipped. The key is read from `~/.config/opencode-go/api_key` (trimmed; the same Go key as the MCP server, Models-only scope is enough) and never leaves the hook or gets logged.
- **Fallback:** if the key file is missing/empty, the API returns 401/403/other non-200, the request fails, or the body is not a usage response, the usage part shows a dim `—` instead of failing (icon + `—` on Desktop, `OpenCode  —` in the terminal).
- **Worker counter:** counts the Agent/Task calls this session routed to DeepSeek workers: `N running` (accent and bold number) while workers are in flight, `N done` for completed reports, and `N failed` (red and bold) only when at least one worker failed. It is appended after the usage sectors, omitted while no worker has run, and still shown next to `—` when there is no usage data. Counter state lives in module memory and resets on reload. Nested DeepSeek workers (`OPENCODE_GO_WORKER=1`) skip the mod entirely (no fetch, no row, no counter, Agent calls run natively).
- **Refresh:** fetches at `session.start`, after each main-conversation turn completes (`turn.complete`, not subagent turns), and lazily on `ui.render` when the cached value is older than 60 s. Requests are deduped while in flight and time out after 10 s; the hook never blocks on or awaits the fetch. Cache lives in module memory.
- **Requirements:** Claude Code 2.1.347+ (mods with `AbovePrompt` rows), Node.js, and the `deepseek` MCP server registered at user scope (see [Install](#install)).
- **Install:**

  ```bash
  claude plugin validate /absolute/path/to/deepseek-mcp
  claude plugin marketplace add /absolute/path/to/deepseek-mcp
  claude plugin install deepseek-orchestrator@deepseek-local --scope user
  ```

- **Update** (after pulling this repo):

  ```bash
  claude plugin marketplace update deepseek-local
  claude plugin update deepseek-orchestrator@deepseek-local
  ```

  Restart Claude Code to apply.
- **Disable:** `claude plugin disable deepseek-orchestrator@deepseek-local --scope user` (or `/plugin` inside Claude Code).
- **Permissions:** workers registered with `OPENCODE_GO_ALLOW_BYPASS=1` and `OPENCODE_GO_WORKER_MODE=bypassPermissions` can also run shell commands without prompts; otherwise the default `acceptEdits` mode only lets them edit files.
- **Limitations:** the hook covers native `Agent`/`Task` tool calls only. Forked skills/commands, workflows, teammate `SendMessage`, and agent-forks bypass `tool.call` and are not routed. `$`/MCP failures (server unreachable, `isError`, non-zero worker exit) come back as error results rather than worker reports. Nested workers are not intercepted: they run their own native Agent calls.

---

## Security notes

- **Key handling:** the OpenCode Go key is read only from `OPENCODE_API_KEY` in the MCP server env. There is no per-call `api_key` argument and no fallback to inherited Anthropic or DeepSeek credentials — a parent credential is never sent to the Go endpoint.
- **Env scrubbing:** the child env is built by blocklist, not wholesale inheritance; matching is case-insensitive (Windows env keys can be lowercase/mixed-case). Stripped: every `ANTHROPIC_*` (including `ANTHROPIC_CUSTOM_HEADERS`, API keys, Bedrock/Vertex base URLs), `CLAUDE_CODE_*`, `CLAUDECODE` / `CLAUDECODE_*`, `CLAUDE_*` except `CLAUDE_CONFIG_DIR`, `OPENAI_*`, `DEEPSEEK_*`, `GEMINI_*`, `GOOGLE_*`, `GCP_*`, `AWS_*`, `AZURE_*`, `VERTEX_*`, `OPENCODE_*` (including `OPENCODE_API_KEY`, so the worker cannot make nested OpenCode calls), and exact `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`. Ordinary vars such as `PATH`, `HOME`, `USER`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `TERM`, `XDG_*`, `SSH_AUTH_SOCK` pass through. A whitespace-only `OPENCODE_API_KEY` is rejected. The parent process env is never mutated.
- **cwd confinement:** requested `cwd` is canonicalized with `realpath` and must equal or be under the realpath of the MCP server's launch cwd. Symlinks are resolved, nonexistent paths fail, and outside paths are rejected before spawning. The default cwd is the server launch cwd.
- **Argument safety:** `session_id` must match the UUID regex before `--resume`/`--session-id` is passed, and `--` is always placed immediately before the prompt positional so a prompt starting with `-` is never parsed as a flag. Non-object JSON lines (e.g. `null`, arrays) and malformed content blocks from stdout are ignored without crashing the server.
- **Opt-in bypass:** `bypassPermissions` requires `OPENCODE_GO_ALLOW_BYPASS=1` on the MCP server; it is never enabled implicitly.
- **Process lifecycle:** the child is spawned detached in its own process group. Timeout, caller abort, MCP request cancellation (`notifications/cancelled`), transport close, `SIGINT`, and `SIGTERM` to the server kill the whole group (`SIGTERM`, then `SIGKILL` after ~3 s — kept armed if grandchildren survive the leader's exit). On shutdown the server aborts all active workers, waits (capped at 5 s) for each worker's whole process group to be gone — including the SIGKILL fallback for grandchildren that survive the leader — and then exits.
- **Output bounds (all caps count UTF-8 bytes, not UTF-16 chars):** stdout is read line by line with a 4 MiB (4,194,304-byte) per-line cap; an oversized line is discarded and flagged `stdoutTruncated` without stopping the stream, so later lines (including the final `result` event) still parse. stderr is capped at 4 MiB; stored stream messages are capped at 1000 messages and 4 MiB cumulative JSON line bytes (`rawMessagesTruncated`); `finalText` is capped at 4 MiB and ends with a `…[final text truncated]` marker (`finalTextTruncated`). Notifications carry at most the 4 MiB line cap. Non-zero-exit errors include at most the first 4 KiB of stderr, and only the first 4 KiB is attached as `err.stderr`.
- **Claude Code config inheritance:** the child `claude --print` inherits the user's and project's Claude Code configuration (e.g. `~/.claude`, `CLAUDE_CONFIG_DIR`, project `.claude` settings, MCP servers, hooks, skills) by design, and `--print` skips the workspace trust dialog. Only point `cwd` at project trees you trust, since project-level Claude config/hooks in that tree will load in the worker.

---

## Development

```bash
npm ci
npm run build
npm test          # node:test against dist/, offline, uses a fake `claude` binary
```

---

## Credits and license

MIT. Upstream: [N7Utb/deepseek-mcp](https://github.com/N7Utb/deepseek-mcp), © 2026 N7Utb. See [LICENSE](./LICENSE).
