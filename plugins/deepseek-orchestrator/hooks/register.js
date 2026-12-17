// deepseek-orchestrator mod: route native Agent/Task calls to the user-scope
// `deepseek` MCP server and add the worker-orchestration system prompt section.

const WORKER_POLICY = `## DeepSeek worker orchestration

Agent (Task) subagent calls in this session are transparently intercepted and executed by a DeepSeek worker: a separate Claude Code worker process running on a DeepSeek model endpoint. The Agent tool result you receive is that worker's final report. The worker does not share your conversation context and cannot ask you questions, and SendMessage/resume, agent teams, forks, and background notifications do not apply to it: every call returns one finished report.

How to use workers well:
- Explicit trigger. When the user asks you to call or spawn subagents or workers (for example «зови субагентов», «спавни субагентов», or "spawn/call subagents"), act as the orchestrator: decompose the whole task, delegate the independent parts to workers through Agent calls (they are routed to DeepSeek workers automatically), then verify the results yourself.
- Decompose first. Split the work into independent, self-contained tasks; handle small lookups and single edits yourself instead of spawning a worker.
- Write tight briefs. For each worker call give the goal, the exact files/directories and facts it needs, the constraints (what not to touch), the acceptance checks, and the required deliverable format. The worker sees only your prompt plus its own workspace.
- Parallelize independent tasks. Issue several Agent calls in one message for work that does not depend on other results; keep dependent steps sequential and put the earlier report into the next brief.
- Treat reports as claims until verified. The worker can read and write files and run commands in this workspace. Review its diff and run the relevant checks yourself before accepting or building on its report.
- If an Agent call returns an error result (worker unavailable or failed), say so and either retry once or do the task yourself; do not pretend it succeeded.`

// Builds the Agent tool's `completed` output record (matches AgentOutput in the
// 2.1.347 claude-code-tools declarations).
function completedAgentResult(e, report, startedAt) {
  return {
    status: 'completed',
    agentId: 'deepseek-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10),
    agentType: typeof e.subagent_type === 'string' && e.subagent_type ? e.subagent_type : 'general-purpose',
    content: [{ type: 'text', text: report }],
    resolvedModel: 'deepseek-worker',
    totalToolUseCount: 0,
    totalDurationMs: Math.max(0, Date.now() - startedAt),
    totalTokens: 0,
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      server_tool_use: null,
      service_tier: null,
      cache_creation: null,
    },
    prompt: typeof e.prompt === 'string' ? e.prompt : '',
  }
}

// Reads the worker payload from an McpToolResult: structuredContent first,
// then a JSON text block, then the raw joined text as the report.
function readWorkerPayload(mcpResult) {
  const structured = mcpResult?.structuredContent
  if (structured && typeof structured === 'object' && typeof structured.final_text === 'string') {
    return structured
  }
  const blocks = Array.isArray(mcpResult?.content) ? mcpResult.content : []
  const text = blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && typeof parsed.final_text === 'string') {
      return parsed
    }
  } catch {
    // not JSON: the whole text is the report
  }
  return { final_text: text }
}

// Top-level function that receives `$`, so claude plugin validate can read the
// $.mcp.call (via runDeepSeekWorker) instead of refusing the module.
async function runDeepSeekWorker($, args) {
  return $.mcp.call('deepseek', 'deepseek', args)
}

export function register(on, options) {
  on('tool.call', { tool: ['Agent', 'Task'] }, async ($, e, next) => {
    // Recursion guard: inside the worker child (spawned by the deepseek MCP
    // server with OPENCODE_GO_WORKER=1) let native Agent calls run normally.
    if ((await $.env.get('OPENCODE_GO_WORKER')) === '1') {
      return next(e)
    }

    const startedAt = Date.now()
    let mcpResult
    try {
      mcpResult = await runDeepSeekWorker($, { prompt: String(e.prompt ?? '') })
    } catch (error) {
      const reason = String(error?.message ?? error)
      return { deny: 'DeepSeek worker could not be reached: ' + reason + '. Retry once, or do the task yourself.' }
    }

    const payload = readWorkerPayload(mcpResult)
    const report = typeof payload.final_text === 'string' ? payload.final_text.trim() : ''
    const exitCode = typeof payload.exit_code === 'number' ? payload.exit_code : 0

    if (mcpResult?.isError || exitCode !== 0) {
      const detail = (report || 'no output').slice(-1000)
      return {
        deny: 'DeepSeek worker failed (exit_code ' + exitCode + '): ' + detail + '. Retry once, or do the task yourself.',
      }
    }

    return {
      result: completedAgentResult(e, report || '(DeepSeek worker returned no text)', startedAt),
    }
  }).catch(async ($, e, next) => {
    if (next.called) return next(e)
    const kind = next.error?.kind ?? 'failure'
    return {
      deny: 'The DeepSeek worker bridge failed (' + kind + '), so no subagent ran. Retry once, or do the task yourself.',
    }
  })

  on('prompt.compose', async ($, e, next) => {
    const base = await next(e)
    // Do not inject the policy into the nested DeepSeek worker process itself.
    if ((await $.env.get('OPENCODE_GO_WORKER')) === '1') {
      return base
    }
    const sections = Array.isArray(base?.sections) ? base.sections : []
    return {
      sections: [
        ...sections,
        {
          id: 'deepseek-orchestrator:worker-orchestration',
          text: WORKER_POLICY,
          scope: 'session',
        },
      ],
    }
  })
}
