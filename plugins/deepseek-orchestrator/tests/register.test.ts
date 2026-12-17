import { expect, mock, test } from 'claude-code/testing'
import { OPENCODE_ICON_PNG } from '../hooks/opencode-icon.js'
import { bandRuns, counterRuns, meterCells, parseUsage, usageRuns, usageText } from '../hooks/usage.js'

const MCP_OK = {
  content: [
    {
      type: 'text',
      text: JSON.stringify({ session_id: 's1', final_text: 'worker report', exit_code: 0, message_count: 2 }),
    },
  ],
  isError: false,
}

const USAGE_OK = JSON.stringify({
  usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-17T20:00:00Z' },
    weekly: { status: 'ok', percent: 45, resetsAt: '2026-12-22T00:00:00Z' },
    monthly: { status: 'ok', percent: 50, resetsAt: '2027-01-01T00:00:00Z' },
  },
})

const RATE_LIMITED = JSON.stringify({
  usage: {
    rolling: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-17T20:00:00Z' },
    weekly: { status: 'ok', percent: 45, resetsAt: '2026-12-22T00:00:00Z' },
    monthly: { status: 'ok', percent: 50, resetsAt: '2027-01-01T00:00:00Z' },
  },
})

const ROW_OK = '  5h ▰▰▱▱▱▱▱▱ 30%  ·  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%'
const ROW_LIMITED = '  5h ▰▰▰▰▰▰▰▰ 100%  ·  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%'
const ROW_60 = '  5h ▰▰▰▰▰▱▱▱ 60%  ·  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%'
const PLACEHOLDER = ' —'

const BAND = {
  plugin: 'deepseek-orchestrator',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 4,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 4 },
    view: {},
  },
} as const

const START = { cwd: '/work', surface: 'terminal', isInteractive: true } as const
const TURN = { turnId: 't1', reason: 'answer', answer: 'done', durationMs: 10, isAborted: false } as const

async function settle() {
  for (let i = 0; i < 30; i++) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
}

function stubKey(on, key: string | null) {
  on('fs.read', ($: any, e: any) => {
    if (key === null || !e.path.endsWith('/.config/opencode-go/api_key')) {
      return { deny: 'ENOENT: no such file or directory' }
    }
    return { value: key }
  })
}

function stubUsage(on, body: string | null, requests?: any[]) {
  on('http.fetch', ($: any, e: any) => {
    requests?.push(e)
    if (body === null) return { deny: 'connect ECONNREFUSED' }
    return { value: { status: 200, ok: true, headers: {}, text: body } }
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

// Asserts the full-width, left-aligned, single-row band: the OpenCode icon Image leaf first,
// then the single Text line. Desktop always cuts the end, so its surface table drops wrap and keeps maxLines.
async function expectBandRow(ui, expectedRow: string, surface: 'terminal' | 'desktop' = 'terminal') {
  const tree: any = await ui.drawn()
  expect(tree.type).toBe('Box')
  expect(tree.props).toMatchObject({ flexDirection: 'row', width: '100%' })
  expect(tree.props.justifyContent).toBeUndefined()
  expect(tree.props.height).toBeUndefined()
  expect(tree.props.padding).toBeUndefined()
  expect(tree.props.margin).toBeUndefined()
  expect(tree.children).toHaveLength(2)
  const [icon, row] = tree.children
  expect(icon.type).toBe('Image')
  expect(icon.children).toBeUndefined()
  expect(icon.props.columns).toBe(2)
  expect(icon.props.rows).toBe(1)
  expect(icon.props.alt).toBe('OpenCode')
  expect(Object.keys(icon.props.source)).toEqual(['png'])
  expect(icon.props.source.png).toBe(OPENCODE_ICON_PNG)
  const binary = atob(icon.props.source.png)
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0))
  expect(Array.from(bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(bytes.length).toBe(536)
  expect(row.type).toBe('Text')
  expect(row.props.wrap).toBe(surface === 'terminal' ? 'truncate-end' : undefined)
  expect(row.props.maxLines).toBe(1)
  expect(row.props.size).toBe('footnote')
  expect(row.props.mono).toBe(true)
  expect(row.props.tabular).toBe(true)
  expect(await ui.find({ type: 'Text', text: expectedRow })).toBeDefined()
  return row
}

test('Agent call is routed to the deepseek MCP tool', async ($, on) => {
  mock.env(on, {})
  const calls: unknown[] = []
  on('mcp.call', ($, e) => {
    calls.push(e)
    return { value: MCP_OK }
  })
  on('tool.call', () => ({ result: 'native agent ran' }))
  const out = await $.tool.call({
    tool: 'Agent',
    description: 'd',
    prompt: 'do x',
    subagent_type: 'general-purpose',
  })
  expect(calls).toEqual([{ server: 'deepseek', tool: 'deepseek', args: { prompt: 'do x' } }])
  expect((out.result as any).status).toBe('completed')
  expect((out.result as any).content).toEqual([{ type: 'text', text: 'worker report' }])
})

test('worker env guard passes Agent through to native', async ($, on) => {
  mock.env(on, { OPENCODE_GO_WORKER: '1' })
  on('tool.call', () => ({ result: 'native agent ran' }))
  const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(out).toEqual({ result: 'native agent ran' })
})

test('MCP error becomes deny', async ($, on) => {
  mock.env(on, {})
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: 'boom' }], isError: true } }))
  const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(out.deny).toContain('DeepSeek worker failed')
})

test('prompt.compose appends the worker policy section', async ($, on) => {
  mock.env(on, {})
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hi', scope: 'shared' }] }))
  const out = await $.prompt.compose({
    model: 'claude-x',
    promptModel: 'claude-x',
    surfaces: [],
    tools: [],
    outputStyle: null,
    traits: [],
  })
  expect(out.sections.length).toBe(2)
  expect(out.sections[1].id).toBe('deepseek-orchestrator:worker-orchestration')
  expect(out.sections[1].scope).toBe('session')
})

test('parseUsage reads ok, rate-limited, and missing meters', () => {
  expect(usageText(parseUsage(USAGE_OK))).toBe(ROW_OK)
  expect(usageRuns(parseUsage(USAGE_OK))).toEqual([
    { text: '  ', style: 'normal' },
    { text: '5h ', style: 'dim' },
    { text: '▰▰', style: 'accent' },
    { text: '▱▱▱▱▱▱', style: 'dim' },
    { text: ' 30%', style: 'normal' },
    { text: '  ·  ', style: 'dim' },
    { text: '7d ', style: 'dim' },
    { text: '▰▰▰▰', style: 'accent' },
    { text: '▱▱▱▱', style: 'dim' },
    { text: ' 45%', style: 'normal' },
    { text: '  ·  ', style: 'dim' },
    { text: 'mo ', style: 'dim' },
    { text: '▰▰▰▰', style: 'accent' },
    { text: '▱▱▱▱', style: 'dim' },
    { text: ' 50%', style: 'normal' },
  ])

  const limited = parseUsage(RATE_LIMITED)
  expect(usageText(limited)).toBe(ROW_LIMITED)
  expect(limited?.[0]).toEqual({ label: '5h', percent: 100, limited: true })
  expect(limited?.[1].limited).toBe(false)

  expect(usageText(parseUsage(JSON.stringify({
    usage: {
      weekly: { status: 'ok', percent: 45.4 },
      monthly: { status: 'ok', percent: 49.6 },
    },
  })))).toBe('  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%')
  expect(usageText(parseUsage('{"usage":{}}'))).toBe(PLACEHOLDER)
  expect(usageText(null)).toBe(PLACEHOLDER)
})

test('meterCells fills eight cells for 0, 19, 30, 45, 50, and 100 percent', () => {
  expect(meterCells(0)).toEqual({ filled: '', empty: '▱▱▱▱▱▱▱▱' })
  expect(meterCells(19)).toEqual({ filled: '▰▰', empty: '▱▱▱▱▱▱' })
  expect(meterCells(30)).toEqual({ filled: '▰▰', empty: '▱▱▱▱▱▱' })
  expect(meterCells(45)).toEqual({ filled: '▰▰▰▰', empty: '▱▱▱▱' })
  expect(meterCells(50)).toEqual({ filled: '▰▰▰▰', empty: '▱▱▱▱' })
  expect(meterCells(100)).toEqual({ filled: '▰▰▰▰▰▰▰▰', empty: '' })
  expect(usageText([
    { label: '5h', percent: 0, limited: false },
    { label: '7d', percent: 19, limited: false },
    { label: 'mo', percent: 30, limited: false },
  ])).toBe('  5h ▱▱▱▱▱▱▱▱ 0%  ·  7d ▰▰▱▱▱▱▱▱ 19%  ·  mo ▰▰▱▱▱▱▱▱ 30%')
  expect(usageText([{ label: '5h', percent: 100, limited: false }])).toBe('  5h ▰▰▰▰▰▰▰▰ 100%')
})

test('parseUsage rejects unexpected bodies', () => {
  expect(parseUsage('not json')).toBeNull()
  expect(parseUsage('')).toBeNull()
  expect(parseUsage('{}')).toBeNull()
  expect(parseUsage('[]')).toBeNull()
  expect(parseUsage('{"usage": null}')).toBeNull()
  expect(parseUsage('{"usage":{"rolling":{"status":"ok","percent":"30"}}}')).toBeNull()
  expect(parseUsage('{"usage":{"rolling":{"status":"ok"}}}')).toBeNull()
  expect(usageText(parseUsage('{"usage":null}'))).toBe(PLACEHOLDER)
})

test('counterRuns formats running, done, and failed and is empty when idle', () => {
  const text = runs => runs.map(run => run.text).join('')

  expect(counterRuns({ running: 0, done: 0, failed: 0 })).toEqual([])
  expect(counterRuns({})).toEqual([])
  expect(counterRuns({ running: 2, done: 0, failed: 0 })).toEqual([
    { text: '  ·  ', style: 'dim' },
    { text: '2', style: 'accent' },
    { text: ' running', style: 'dim' },
  ])
  expect(counterRuns({ running: 0, done: 5, failed: 0 })).toEqual([
    { text: '  ·  ', style: 'dim' },
    { text: '5', style: 'normal' },
    { text: ' done', style: 'dim' },
  ])
  expect(counterRuns({ running: 2, done: 5, failed: 1 })).toEqual([
    { text: '  ·  ', style: 'dim' },
    { text: '2', style: 'accent' },
    { text: ' running', style: 'dim' },
    { text: '  ·  ', style: 'dim' },
    { text: '5', style: 'normal' },
    { text: ' done', style: 'dim' },
    { text: '  ·  ', style: 'dim' },
    { text: '1 failed', style: 'danger' },
  ])
  expect(text(counterRuns({ running: 2, done: 5, failed: 1 }))).toBe('  ·  2 running  ·  5 done  ·  1 failed')

  expect(text(bandRuns(parseUsage(USAGE_OK), { running: 0, done: 0, failed: 0 }))).toBe(ROW_OK)
  expect(text(bandRuns(parseUsage(USAGE_OK), { running: 2, done: 0, failed: 0 }))).toBe(`${ROW_OK}  ·  2 running`)
  expect(text(bandRuns(null, { running: 1, done: 0, failed: 0 }))).toBe(`${PLACEHOLDER}  ·  1 running`)
  expect(text(bandRuns(null, { running: 0, done: 0, failed: 0 }))).toBe(PLACEHOLDER)
  expect(bandRuns(null, { running: 0, done: 0, failed: 0 })).toEqual([{ text: PLACEHOLDER, style: 'dim' }])
})

test('session.start fetches usage and the band shows the left-aligned row with the key', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  const requests: any[] = []
  stubKey(on, 'oc_sk_test\n')
  stubUsage(on, USAGE_OK, requests)
  on('session.start', () => ({ cwd: '/work' }))

  await $.session.start(START)
  await settle()
  expect(requests.length).toBe(1)
  expect(requests[0].url).toBe('https://opencode.ai/inference/go/v1/usage')
  expect(requests[0].init.method).toBe('GET')
  expect(requests[0].init.headers.Authorization).toBe('Bearer oc_sk_test')
  expect(requests[0].init.timeoutMs).toBe(10000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const row = await expectBandRow(ui, ROW_OK)
  expect(row.props.dimColor).toBe(false)

  const icon = await ui.find({ type: 'Image' })
  expect(icon?.props.alt).toBe('OpenCode')
  const label = await ui.find({ type: 'Text', text: /^5h $/ })
  expect(label?.props.dimColor).toBe(true)
  const filled = await ui.find({ type: 'Text', text: /^▰▰$/ })
  expect(filled?.props.color).toBe('claude')
  expect(filled?.props.bold).toBe(true)
  const empty = await ui.find({ type: 'Text', text: /^▱▱▱▱▱▱$/ })
  expect(empty?.props.dimColor).toBe(true)
  const percent = await ui.find({ type: 'Text', text: /^ 30%$/ })
  expect(percent?.props.color).toBeUndefined()
  expect(percent?.props.dimColor).toBeUndefined()
  await ui.unmount()
})

test('a rate-limited meter stands out in red and bold', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, 'oc_sk_test')
  stubUsage(on, RATE_LIMITED)
  on('session.start', () => ({ cwd: '/work' }))

  await $.session.start(START)
  await settle()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await expectBandRow(ui, ROW_LIMITED)
  const limited = await ui.find({ type: 'Text', text: /^5h ▰▰▰▰▰▰▰▰ 100%$/ })
  expect(limited).toBeDefined()
  expect(limited?.props.color).toBe('red')
  expect(limited?.props.bold).toBe(true)
  await ui.unmount()
})

test('missing key file renders the dim placeholder without fetching', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  const requests: any[] = []
  stubKey(on, null)
  stubUsage(on, USAGE_OK, requests)
  on('session.start', () => ({ cwd: '/work' }))

  await $.session.start(START)
  await settle()
  expect(requests.length).toBe(0)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const row = await expectBandRow(ui, PLACEHOLDER)
  expect(row.props.dimColor).toBe(true)
  expect(JSON.stringify(await ui.drawn())).not.toContain('Go')
  await ui.unmount()
})

for (const [name, body] of [
  ['HTTP 401', '{"error":"unauthorized"}'],
  ['HTTP 403', '{"error":"forbidden"}'],
  ['HTTP 500', '{"error":"boom"}'],
  ['unexpected body', 'not json'],
] as const) {
  test(`${name} renders the dim placeholder`, async ($, on) => {
    mock.clock(on, { now: 1000 })
    mock.env(on, { HOME: '/home/tester' })
    stubKey(on, 'oc_sk_test')
    if (name.startsWith('HTTP')) {
      const status = Number(name.slice(5))
      on('http.fetch', () => ({ value: { status, ok: false, headers: {}, text: body } }))
    } else {
      on('http.fetch', () => ({ value: { status: 200, ok: true, headers: {}, text: body } }))
    }
    on('session.start', () => ({ cwd: '/work' }))

    await $.session.start(START)
    await settle()
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    const row = await expectBandRow(ui, PLACEHOLDER)
    expect(row.props.dimColor).toBe(true)
    await ui.unmount()
  })
}

test('network failure renders the dim placeholder', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, 'oc_sk_test')
  stubUsage(on, null)
  on('session.start', () => ({ cwd: '/work' }))

  await $.session.start(START)
  await settle()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const row = await expectBandRow(ui, PLACEHOLDER)
  expect(row.props.dimColor).toBe(true)
  await ui.unmount()
})

test('worker env skips fetching, drawing, and the worker counter', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester', OPENCODE_GO_WORKER: '1' })
  const requests: any[] = []
  let reads = 0
  let mcpCalls = 0
  on('fs.read', () => {
    reads++
    return { value: 'oc_sk_test' }
  })
  on('mcp.call', () => {
    mcpCalls++
    return { value: MCP_OK }
  })
  stubUsage(on, USAGE_OK, requests)
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', () => ({ result: 'native agent ran' }))

  await $.session.start(START)
  await $.turn.complete(TURN)
  await settle()
  expect(requests.length).toBe(0)
  expect(reads).toBe(0)

  const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(out).toEqual({ result: 'native agent ran' })
  expect(mcpCalls).toBe(0)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.keepsBeneath()).toBe(true)
  expect(await ui.find({ type: 'Text' })).toBeUndefined()
  await settle()
  expect(requests.length).toBe(0)
  expect(reads).toBe(0)
  await ui.unmount()
})

test('ui.render fetches lazily, redraws when it lands, and honors the TTL', async ($, on) => {
  const clock = mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  const requests: any[] = []
  let calls = 0
  stubKey(on, 'oc_sk_test')
  on('http.fetch', ($: any, e: any) => {
    requests.push(e)
    calls += 1
    const text = calls === 1
      ? USAGE_OK
      : JSON.stringify({
          usage: {
            rolling: { status: 'ok', percent: 60 },
            weekly: { status: 'ok', percent: 45 },
            monthly: { status: 'ok', percent: 50 },
          },
        })
    return { value: { status: 200, ok: true, headers: {}, text } }
  })

  // No session.start: the first draw kicks a fetch and redraws when it lands
  const first = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(requests.length).toBe(1)
  await expectBandRow(first, ROW_OK)
  await first.unmount()

  // Fresh cache: a new mount draws it without fetching; Desktop gets the same full-width wrapper
  const fresh = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(requests.length).toBe(1)
  await expectBandRow(fresh, ROW_OK, 'desktop')
  await fresh.unmount()

  // Past the 60 s TTL: the next draw kicks another fetch and redraws with it
  await clock.advance(61_000)
  const stale = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(requests.length).toBe(2)
  await expectBandRow(stale, ROW_60)
  await stale.unmount()
})

test('turn.complete refreshes, skipping subagent turns, and dedupes in-flight fetches', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  const requests: any[] = []
  stubKey(on, 'oc_sk_test')
  stubUsage(on, USAGE_OK, requests)
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.complete', () => ({ text: '' }))

  // session.start and an immediate turn.complete share one in-flight fetch
  await $.session.start(START)
  await $.turn.complete(TURN)
  await settle()
  expect(requests.length).toBe(1)

  await $.turn.complete(TURN)
  await settle()
  expect(requests.length).toBe(2)

  await $.turn.complete({ ...TURN, agentId: 'subagent-1' })
  await settle()
  expect(requests.length).toBe(2)
})

test('a running worker shows in the band and turns into done when it completes', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, 'oc_sk_test')
  stubUsage(on, USAGE_OK)
  on('session.start', () => ({ cwd: '/work' }))
  on('tool.call', () => ({ result: 'native agent ran' }))

  const gate = deferred<void>()
  on('mcp.call', async () => {
    await gate.promise
    return { value: MCP_OK }
  })

  await $.session.start(START)
  await settle()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await expectBandRow(ui, ROW_OK)
  expect(await ui.find({ type: 'Text', text: /running|done|failed/ })).toBeUndefined()

  const pending = $.tool.call({
    tool: 'Agent',
    description: 'd',
    prompt: 'do x',
    subagent_type: 'general-purpose',
  })
  await settle()
  await expectBandRow(ui, `${ROW_OK}  ·  1 running`)
  const runningNumber = await ui.find({ type: 'Text', text: /^1$/ })
  expect(runningNumber?.props.color).toBe('claude')
  expect(runningNumber?.props.bold).toBe(true)
  const runningLabel = await ui.find({ type: 'Text', text: /^ running$/ })
  expect(runningLabel?.props.dimColor).toBe(true)

  gate.resolve()
  const out = await pending
  expect((out.result as any).status).toBe('completed')
  await settle()
  await expectBandRow(ui, `${ROW_OK}  ·  1 done`)
  const doneLabel = await ui.find({ type: 'Text', text: /^ done$/ })
  expect(doneLabel?.props.dimColor).toBe(true)
  await ui.unmount()
})

test('two parallel workers show as two running, then two done', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, null)
  on('session.start', () => ({ cwd: '/work' }))
  on('tool.call', () => ({ result: 'native agent ran' }))

  const gate = deferred<void>()
  let calls = 0
  on('mcp.call', async () => {
    calls += 1
    await gate.promise
    return { value: MCP_OK }
  })

  await $.session.start(START)
  await settle()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await expectBandRow(ui, PLACEHOLDER)

  const pending = [
    $.tool.call({ tool: 'Agent', description: 'a', prompt: 'do a' }),
    $.tool.call({ tool: 'Task', description: 'b', prompt: 'do b' }),
  ]
  await settle()
  expect(calls).toBe(2)
  await expectBandRow(ui, `${PLACEHOLDER}  ·  2 running`)
  const runningNumber = await ui.find({ type: 'Text', text: /^2$/ })
  expect(runningNumber?.props.color).toBe('claude')
  expect(runningNumber?.props.bold).toBe(true)
  const runningLabel = await ui.find({ type: 'Text', text: /^ running$/ })
  expect(runningLabel?.props.dimColor).toBe(true)

  gate.resolve()
  const outs = await Promise.all(pending)
  for (const out of outs) expect((out.result as any).status).toBe('completed')
  await settle()
  const row = await expectBandRow(ui, `${PLACEHOLDER}  ·  2 done`)
  expect(row.props.dimColor).toBe(false)
  await ui.unmount()
})

test('a failed worker shows as failed in red and bold', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, 'oc_sk_test')
  stubUsage(on, USAGE_OK)
  on('session.start', () => ({ cwd: '/work' }))
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: 'boom' }], isError: true } }))

  await $.session.start(START)
  await settle()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(out.deny).toContain('DeepSeek worker failed')
  await settle()
  await expectBandRow(ui, `${ROW_OK}  ·  1 failed`)
  const failed = await ui.find({ type: 'Text', text: /^1 failed$/ })
  expect(failed?.props.color).toBe('red')
  expect(failed?.props.bold).toBe(true)
  await ui.unmount()
})

for (const [name, stub] of [
  ['non-zero exit code', () => ({ value: { content: [{ type: 'text', text: JSON.stringify({ final_text: 'kaboom', exit_code: 2 }) }], isError: false } })],
  ['thrown MCP failure', () => { throw new Error('offline') }],
] as const) {
  test(`${name} counts as failed`, async ($, on) => {
    mock.clock(on, { now: 1000 })
    mock.env(on, { HOME: '/home/tester' })
    stubUsage(on, USAGE_OK)
    on('mcp.call', stub as any)
    const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
    expect(out.deny).toContain('DeepSeek worker')
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await expectBandRow(ui, `${PLACEHOLDER}  ·  1 failed`)
    await ui.unmount()
  })
}

test('failed and done counters combine, and the count stays after another call', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, null)
  on('session.start', () => ({ cwd: '/work' }))
  on('tool.call', () => ({ result: 'native agent ran' }))
  let calls = 0
  on('mcp.call', () => {
    calls += 1
    if (calls === 1) return { value: MCP_OK }
    return { value: { content: [{ type: 'text', text: 'boom' }], isError: true } }
  })

  await $.session.start(START)
  await settle()
  await $.tool.call({ tool: 'Agent', description: 'a', prompt: 'do a' })
  await $.tool.call({ tool: 'Agent', description: 'b', prompt: 'do b' })

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await expectBandRow(ui, `${PLACEHOLDER}  ·  1 done  ·  1 failed`)
  await ui.unmount()
})

test('worker start and finish each request a band redraw', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  const invalidations: any[] = []
  on('ui.invalidate', ($: any, e: any) => {
    invalidations.push(e)
    return { value: undefined }
  })
  on('mcp.call', () => ({ value: MCP_OK }))
  on('tool.call', () => ({ result: 'native agent ran' }))

  await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(invalidations.length).toBe(2)
  expect(invalidations.every(e => JSON.stringify(e ?? '').includes('ui.render'))).toBe(true)
})
