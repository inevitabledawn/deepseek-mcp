// deepseek-orchestrator mod: route native Agent/Task calls to the user-scope
// `deepseek` MCP server, add the worker-orchestration system prompt section,
// and draw the OpenCode Go usage limits plus a live worker counter above the prompt.

import { OPENCODE_ICON_PNG } from './opencode-icon.js'
import { ringSource } from './ring.js'
import { KEY_SUFFIX, USAGE_URL, counterRuns, dividerRuns, meterTextRuns, parseUsage, placeholderRuns, textLineRuns } from './usage.js'

const TTL_MS = 60_000
const FETCH_TIMEOUT_MS = 10_000

// Last fetch outcome: { at, ok, meters }. Module state resets on reload.
let cached = null
let inFlight = null

// Session-local worker counter: routed Agent/Task calls that are running, have
// completed, or failed. Resets on reload.
let running = 0
let done = 0
let failed = 0

const WORKER_POLICY = `## DeepSeek worker orchestration

Agent (Task) subagent calls in this session are transparently intercepted and executed by a DeepSeek worker: a separate Claude Code worker process running on a DeepSeek model endpoint. The Agent tool result you receive is that worker's final report. The worker does not share your conversation context and cannot ask you questions, and SendMessage/resume, agent teams, forks, and background notifications do not apply to it: every call returns one finished report.

How to use workers well:
- Explicit trigger. When the user asks you to call or spawn subagents or workers (for example «зови субагентов», «спавни субагентов», or "spawn/call subagents"), act as the orchestrator: decompose the whole task, delegate the independent parts to workers through Agent calls (they are routed to DeepSeek workers automatically), then verify the results yourself.
- Decompose first. Split the work into independent, self-contained tasks; handle small lookups and single edits yourself instead of spawning a worker.
- Write tight briefs. For each worker call give the goal, the exact files/directories and facts it needs, the constraints (what not to touch), the acceptance checks, and the required deliverable format. The worker sees only your prompt plus its own workspace.
- Parallelize independent tasks. Issue several Agent calls in one message for work that does not depend on other results; keep dependent steps sequential and put the earlier report into the next brief.
- Treat reports as claims until verified. The worker can read and write files and run commands in this workspace. Review its diff and run the relevant checks yourself before accepting or building on its report.
- If an Agent call returns an error result (worker unavailable or failed), say so and either retry once or do the task yourself; do not pretend it succeeded.`

// Reads the Go key and fetches usage. Never rejects; the key and body stay here.
async function loadUsage($) {
  try {
    const home = await $.env.get('HOME')
    if (!home) return { ok: false, meters: [] }
    let key
    try {
      key = (await $.fs.read(home + KEY_SUFFIX)).trim()
    } catch {
      return { ok: false, meters: [] }
    }
    if (!key) return { ok: false, meters: [] }
    const res = await $.http.fetch(USAGE_URL, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      timeoutMs: FETCH_TIMEOUT_MS,
    })
    if (!res.ok || res.status !== 200) return { ok: false, meters: [] }
    const meters = parseUsage(res.text)
    if (!meters) return { ok: false, meters: [] }
    return { ok: true, meters }
  } catch {
    return { ok: false, meters: [] }
  }
}

// Refreshes the cache and asks the band to redraw. Never rejects.
async function refreshUsage($) {
  try {
    const result = await loadUsage($)
    cached = { at: await $.clock.now(), ok: result.ok, meters: result.meters }
    inFlight = null
    $.ui.invalidate('ui.render')
  } catch {
    inFlight = null
  }
}

// Starts at most one refresh at a time.
function kickRefresh($) {
  if (inFlight) return inFlight
  inFlight = refreshUsage($)
  return inFlight
}

// Counts one routed worker and asks the band to redraw.
function workerStarted($) {
  running += 1
  $.ui.invalidate('ui.render')
}

// Finishes one routed worker and asks the band to redraw.
function workerFinished($, ok) {
  running = Math.max(0, running - 1)
  if (ok) done += 1
  else failed += 1
  $.ui.invalidate('ui.render')
}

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
    let ok = false
    workerStarted($)
    try {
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

      const result = completedAgentResult(e, report || '(DeepSeek worker returned no text)', startedAt)
      ok = true
      return { result }
    } finally {
      workerFinished($, ok)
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

  on('session.start', async ($, e, next) => {
    try {
      if ((await $.env.get('OPENCODE_GO_WORKER')) !== '1') {
        kickRefresh($)
      }
    } catch {
      // Never block session start on usage.
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    try {
      if (e.agentId === undefined && (await $.env.get('OPENCODE_GO_WORKER')) !== '1') {
        kickRefresh($)
      }
    } catch {
      // Never block a turn on usage.
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    try {
      if ((await $.env.get('OPENCODE_GO_WORKER')) === '1') {
        return next(e)
      }
      if (!cached || (await $.clock.now()) - cached.at > TTL_MS) {
        kickRefresh($)
      }
      const { Box, Image, Text } = $.ui.resolve(e)
      const meters = cached && cached.ok ? cached.meters : null
      const meterList = Array.isArray(meters) && meters.length > 0 ? meters : null
      const hasWorkers = running > 0 || done > 0 || failed > 0
      const counts = { running, done, failed }
      const counter = counterRuns(counts)
      const span = run => {
        switch (run.style) {
          case 'accent': return Text({ color: 'claude', bold: true, children: [run.text] })
          case 'dim': return Text({ dimColor: true, children: [run.text] })
          case 'limited':
          case 'danger': return Text({ color: 'red', bold: true, children: [run.text] })
          default: return run.text
        }
      }
      const lineText = (children, props = {}) => Text({
        size: 'footnote',
        mono: true,
        tabular: true,
        wrap: 'truncate-end',
        maxLines: 1,
        ...props,
        children: Array.isArray(children) ? children : [children],
      })
      // Desktop draws inline pictures, so it gets the real OpenCode icon and donut ring Images.
      if (e.surface === 'desktop') {
        const children = [
          Image({
            source: { png: OPENCODE_ICON_PNG },
            columns: 2,
            rows: 1,
            alt: 'OpenCode',
          }),
        ]
        if (!meterList) {
          children.push(lineText([...placeholderRuns(), ...counter].map(span), { dimColor: !hasWorkers }))
        } else {
          children.push(lineText('  '))
          for (let i = 0; i < meterList.length; i++) {
            const meter = meterList[i]
            if (i > 0) children.push(lineText(dividerRuns().map(span)))
            children.push(Image({
              source: ringSource(meter.percent, meter.limited),
              columns: 2,
              rows: 1,
              // Single-space alt: the adjacent label text carries the metric on any fallback.
              alt: ' ',
            }))
            children.push(lineText(meterTextRuns(meter).map(span)))
          }
          if (counter.length > 0) children.push(lineText(counter.map(span)))
        }
        // Centered one-cell-tall row: nowrap + hidden overflow keep the sectors on a single line on
        // every width; Image rows:1 and Text maxLines:1 are the height floor. size and mono are
        // ignored by the terminal and keep the rings and spacing even in the Desktop app.
        return Box({
          flexDirection: 'row',
          justifyContent: 'center',
          alignItems: 'center',
          flexWrap: 'nowrap',
          width: '100%',
          overflow: 'hidden',
          children,
        })
      }
      // Terminal, VS Code, mobile, and unknown surfaces: one pure-Text line with pie-chart glyphs
      // and no Image leaves, so nothing falls back to alt text or blank picture boxes there.
      return Box({
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        flexWrap: 'nowrap',
        width: '100%',
        overflow: 'hidden',
        children: [
          lineText(textLineRuns(meterList, counts).map(span), { dimColor: !meterList && !hasWorkers }),
        ],
      })
    } catch {
      return next(e)
    }
  })
}
