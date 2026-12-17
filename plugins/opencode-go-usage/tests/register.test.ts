import { expect, mock, test } from 'claude-code/testing'
import { meterCells, parseUsage, usageRuns, usageText } from '../hooks/usage.js'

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

const ICON = '▣'
const ROW_OK = `${ICON}  5h ▰▰▱▱▱▱▱▱ 30%  ·  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%`
const ROW_LIMITED = `${ICON}  5h ▰▰▰▰▰▰▰▰ 100%  ·  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%`
const ROW_60 = `${ICON}  5h ▰▰▰▰▰▱▱▱ 60%  ·  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%`
const PLACEHOLDER = `${ICON} —`

const BAND = {
  plugin: 'opencode-go-usage',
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

// Asserts the centered, full-width single-row wrapper around the band Text, and returns that Text.
// Desktop always cuts the end, so its surface table drops wrap and keeps maxLines.
async function expectCenteredRow(ui, expectedRow: string, surface: 'terminal' | 'desktop' = 'terminal') {
  const tree: any = await ui.drawn()
  expect(tree.type).toBe('Box')
  expect(tree.props).toMatchObject({ flexDirection: 'row', justifyContent: 'center', width: '100%' })
  expect(tree.props.height).toBeUndefined()
  expect(tree.props.padding).toBeUndefined()
  expect(tree.props.margin).toBeUndefined()
  expect(tree.children).toHaveLength(1)
  const row = tree.children[0]
  expect(row.type).toBe('Text')
  expect(row.props.wrap).toBe(surface === 'terminal' ? 'truncate-end' : undefined)
  expect(row.props.maxLines).toBe(1)
  expect(row.props.size).toBe('footnote')
  expect(row.props.mono).toBe(true)
  expect(row.props.tabular).toBe(true)
  expect(await ui.find({ type: 'Text', text: expectedRow })).toBeDefined()
  return row
}

test('parseUsage reads ok, rate-limited, and missing meters', () => {
  expect(usageText(parseUsage(USAGE_OK))).toBe(ROW_OK)
  expect(usageRuns(parseUsage(USAGE_OK))).toEqual([
    { text: ICON, style: 'brand' },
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
  })))).toBe(`${ICON}  7d ▰▰▰▰▱▱▱▱ 45%  ·  mo ▰▰▰▰▱▱▱▱ 50%`)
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
  ])).toBe(`${ICON}  5h ▱▱▱▱▱▱▱▱ 0%  ·  7d ▰▰▱▱▱▱▱▱ 19%  ·  mo ▰▰▱▱▱▱▱▱ 30%`)
  expect(usageText([{ label: '5h', percent: 100, limited: false }])).toBe(`${ICON}  5h ▰▰▰▰▰▰▰▰ 100%`)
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

test('session.start fetches usage and the band shows the centered row with the key', async ($, on) => {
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
  const row = await expectCenteredRow(ui, ROW_OK)
  expect(row.props.dimColor).toBe(false)

  const brand = await ui.find({ type: 'Text', text: new RegExp(`^${ICON}$`) })
  expect(brand?.props.color).toBe('claude')
  expect(brand?.props.bold).toBe(true)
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
  await expectCenteredRow(ui, ROW_LIMITED)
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
  const row = await expectCenteredRow(ui, PLACEHOLDER)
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
    const row = await expectCenteredRow(ui, PLACEHOLDER)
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
  const row = await expectCenteredRow(ui, PLACEHOLDER)
  expect(row.props.dimColor).toBe(true)
  await ui.unmount()
})

test('worker env skips fetching and drawing', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester', OPENCODE_GO_WORKER: '1' })
  const requests: any[] = []
  let reads = 0
  on('fs.read', () => {
    reads++
    return { value: 'oc_sk_test' }
  })
  stubUsage(on, USAGE_OK, requests)
  on('session.start', () => ({ cwd: '/work' }))
  on('turn.complete', () => ({ text: '' }))

  await $.session.start(START)
  await $.turn.complete(TURN)
  await settle()
  expect(requests.length).toBe(0)
  expect(reads).toBe(0)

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
  await expectCenteredRow(first, ROW_OK)
  await first.unmount()

  // Fresh cache: a new mount draws it without fetching; Desktop gets the same centered wrapper
  const fresh = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(requests.length).toBe(1)
  await expectCenteredRow(fresh, ROW_OK, 'desktop')
  await fresh.unmount()

  // Past the 60 s TTL: the next draw kicks another fetch and redraws with it
  await clock.advance(61_000)
  const stale = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(requests.length).toBe(2)
  await expectCenteredRow(stale, ROW_60)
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
