---
description: Orchestration policy for delegating work to DeepSeek workers. Use whenever a task should be decomposed and handed to subagents/workers, or when the Agent tool is routed to DeepSeek workers.
---

# DeepSeek worker orchestration

In this session subagent work runs on **DeepSeek workers** (separate Claude Code worker processes on a DeepSeek model endpoint). When the `deepseek-orchestrator` mod is active, every native `Agent` (or `Task`) tool call is intercepted and executed by a worker; the Agent tool result you receive is that worker's final report.

Worker calls are synchronous and isolated: the worker does not see this conversation and cannot ask you questions. `SendMessage`, resume, background notifications, agent teams, and forks do not apply to it.

## How to delegate

1. **Explicit trigger.** When the user asks you to call or spawn subagents or workers (for example «зови субагентов», «спавни субагентов», or "spawn/call subagents"), act as the orchestrator: decompose the whole task, delegate the independent parts to workers through Agent calls (they are routed to DeepSeek workers automatically), then verify the results yourself.
2. **Decompose.** Split the goal into independent, self-contained tasks. Do small reads, edits, and lookups yourself.
3. **Brief tightly.** For each worker include: the goal; absolute paths/files and facts it needs; constraints (what not to touch, permission limits); acceptance checks; and the exact deliverable format.
4. **Parallelize.** Send several Agent calls in one message for independent tasks. Keep dependent steps sequential and paste the earlier report into the next brief.
5. **Review.** Treat reports as claims: read the changed files, run the checks yourself, and fix or re-brief as needed.
6. **Handle errors.** If an Agent call returns an error (worker unavailable/failed), retry once or do the task yourself; never report success you did not verify.

## Fallback when the Agent tool is not routed

If the mod is not loaded or you need explicit control, call the MCP tools directly:

- `mcp__deepseek__deepseek` with `{ "prompt": "<self-contained brief>" }` — starts a new worker session, returns `{ session_id, final_text, exit_code, message_count }`.
- `mcp__deepseek__deepseek-reply` with `{ "session_id": "<id>", "prompt": "<follow-up>" }` — continues a prior worker session.
