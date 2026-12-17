# deepseek-mcp (OpenCode Go fork)

An [MCP](https://modelcontextprotocol.io) server that spawns an **OpenCode Go-backed Claude Code sub-session as a tool**.

It exposes two tools to an upper Claude Code session: `deepseek` starts a fresh `claude` subprocess wired to [OpenCode Go](https://opencode.ai)'s Anthropic-compatible endpoint, runs the prompt with the full agentic loop (file edits, tool use, subagents), streams progress back as MCP log notifications, and returns the final text plus a `session_id`. `deepseek-reply` continues that session with `--resume`.

Fork of [N7Utb/deepseek-mcp](https://github.com/N7Utb/deepseek-mcp) (MIT), modernized for the OpenCode Go API.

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
claude mcp add deepseek -e OPENCODE_API_KEY=oc_sk-your-key -- node /absolute/path/to/deepseek-mcp/dist/index.js
```

Scopes: default is local to the current project; add `-s user` for all projects, or `-s project` to commit `.mcp.json` (leave the key out and let each teammate export `OPENCODE_API_KEY`).

Verify with `claude mcp list` / `claude mcp get deepseek`, or `/mcp` inside Claude Code.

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
| `OPENCODE_GO_WORKER` | `1` (marker for nested workers) |

Available Go models include `deepseek-v4.1-flash` (default) and `deepseek-v4-pro` (pass `model: "deepseek-v4-pro"` per call).

---

## Tools

### `deepseek`

| Field | Type | Required | Description |
|---|---|---|---|
| `prompt` | string | ✓ | Task / instructions for the sub-session |
| `cwd` | string | | Working directory. Defaults to the MCP server's cwd |
| `api_key` | string | | Per-call OpenCode Go key override. Falls back to `OPENCODE_API_KEY` |
| `model` | string | | Override primary model (default `deepseek-v4.1-flash`) |
| `permission_mode` | enum | | `default` / `acceptEdits` / `bypassPermissions` / `plan` |
| `timeout_ms` | integer | | Hard timeout; sub-session is killed on expiry |

Returns `{ session_id, final_text, exit_code, message_count }` plus the final text and session id as content.

### `deepseek-reply`

Same fields, but requires `session_id` (from a prior `deepseek` call) and resumes that session.

**Headless workers:** a spawned `claude --print` session cannot answer permission prompts. Pass `permission_mode: "acceptEdits"` (or `"bypassPermissions"`) when the sub-session needs to edit files or run commands.

---

## API key resolution and security

Key resolution order:

1. `api_key` argument in the tool call
2. `OPENCODE_API_KEY` in the MCP server environment

There is **no fallback** to a parent Anthropic or DeepSeek credential: an inherited `ANTHROPIC_AUTH_TOKEN` (or any other parent token) is never forwarded to the OpenCode Go endpoint.

Before spawning, the child env is scrubbed of inherited Anthropic/Claude routing variables — `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`, `ANTHROPIC_BEDROCK_BASE_URL`, `ANTHROPIC_VERTEX_BASE_URL`, `CLAUDE_CODE_SUBAGENT_MODEL`, `CLAUDE_CODE_EFFORT_LEVEL`, `CLAUDE_CODE_USE_{BEDROCK,VERTEX,FOUNDRY}` — then overridden with the OpenCode Go values above. The parent process env is not mutated. Avoid putting real keys in committed config; prefer the environment.

---

## Development

```bash
npm ci
npm run build
npm test          # node:test against dist/env.js, no network
```

---

## Credits and license

MIT. Upstream: [N7Utb/deepseek-mcp](https://github.com/N7Utb/deepseek-mcp), © 2026 N7Utb. See [LICENSE](./LICENSE).
