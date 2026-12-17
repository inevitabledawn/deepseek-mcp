import { expect, mock, test } from 'claude-code/testing'
import { OPENCODE_ICON_PNG } from '../hooks/opencode-icon.js'
import { RING_SIZE, ringSource } from '../hooks/ring.js'
import {
  counterRuns,
  dividerRuns,
  meterTextRuns,
  parseUsage,
  pieGlyph,
  placeholderRuns,
  textLineRuns,
  textMeterRuns,
} from '../hooks/usage.js'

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

const USAGE_ZERO = JSON.stringify({
  usage: {
    rolling: { status: 'ok', percent: 0 },
    weekly: { status: 'ok', percent: 13 },
    monthly: { status: 'ok', percent: 88 },
  },
})

const CORAL = [217, 119, 87]
const RED = [229, 72, 77]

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

const METERS_OK = [
  { label: '5h', percent: 30 },
  { label: '7d', percent: 45 },
  { label: 'mo', percent: 50 },
]

// Terminal line for 30% (◔), 45% (◑), 50% (◑).
const TERMINAL_OK = 'OpenCode  5h ◔ 30%  │  7d ◑ 45%  │  mo ◑ 50%'
const TERMINAL_LIMITED = 'OpenCode  5h ● 100%  │  7d ◑ 45%  │  mo ◑ 50%'
const TERMINAL_60 = 'OpenCode  5h ◑ 60%  │  7d ◑ 45%  │  mo ◑ 50%'
const GLYPHS = ['○', '◔', '◑', '◕', '●']

type Surface = 'terminal' | 'desktop'
type MeterSpec = { label: string; percent: number; limited?: boolean }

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

function decodeBase64(value: string) {
  return Uint8Array.from(atob(value), char => char.charCodeAt(0))
}

function pixelAt(bytes: Uint8Array, x: number, y: number, width = RING_SIZE) {
  const offset = (y * width + x) * 4
  return { r: bytes[offset], g: bytes[offset + 1], b: bytes[offset + 2], a: bytes[offset + 3] }
}

function accentPixels(bytes: Uint8Array) {
  const out: { x: number; y: number; r: number; g: number; b: number; a: number }[] = []
  for (let y = 0; y < RING_SIZE; y++) {
    for (let x = 0; x < RING_SIZE; x++) {
      const p = pixelAt(bytes, x, y)
      if (p.a >= 128) out.push({ x, y, ...p })
    }
  }
  return out
}

// The harness normalizes created elements to { type, props, children }, keeping children off props.
function childNodes(node: any): any[] {
  const children = node?.children ?? node?.props?.children
  return Array.isArray(children) ? children : []
}

function aggregateText(node: any): string {
  const children = node?.children ?? node?.props?.children
  if (typeof children === 'string') return children
  if (!Array.isArray(children)) return ''
  return children.map(child => (typeof child === 'string' ? child : aggregateText(child))).join('')
}

function collectNodes(node: any, predicate: (node: any) => boolean, out: any[] = []) {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of childNodes(node)) {
    if (child && typeof child === 'object') collectNodes(child, predicate, out)
  }
  return out
}

function glyphSpans(tree: any) {
  return collectNodes(tree, node => node.type === 'Text' && GLYPHS.includes(aggregateText(node)))
}

// Asserts the centered, single-line band Box: nowrap + hidden overflow, no height/padding/margin.
function expectBandBox(tree: any) {
  expect(tree.type).toBe('Box')
  expect(tree.props).toMatchObject({
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    flexWrap: 'nowrap',
    width: '100%',
    overflow: 'hidden',
  })
  expect(tree.props.height).toBeUndefined()
  expect(tree.props.padding).toBeUndefined()
  expect(tree.props.margin).toBeUndefined()
  expect(Array.isArray(tree.children)).toBe(true)
  return tree.children as any[]
}

function expectDesktopIcon(child: any) {
  expect(child.type).toBe('Image')
  expect(child.children).toBeUndefined()
  expect(child.props.columns).toBe(2)
  expect(child.props.rows).toBe(1)
  expect(child.props.alt).toBe('OpenCode')
  expect(Object.keys(child.props.source)).toEqual(['png'])
  expect(child.props.source.png).toBe(OPENCODE_ICON_PNG)
  const bytes = decodeBase64(child.props.source.png)
  expect(Array.from(bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  expect(bytes.length).toBe(536)
}

function expectRingImage(child: any, percent: number, limited = false) {
  expect(child.type).toBe('Image')
  expect(child.children).toBeUndefined()
  expect(child.props.columns).toBe(2)
  expect(child.props.rows).toBe(1)
  expect(child.props.alt).toBe(' ')
  expect(Object.keys(child.props.source).sort()).toEqual(['height', 'rgba', 'width'])
  expect(child.props.source.width).toBe(RING_SIZE)
  expect(child.props.source.height).toBe(RING_SIZE)
  expect(child.props.source.rgba).toBe(ringSource(percent, limited).rgba)
  expect(decodeBase64(child.props.source.rgba).length).toBe(RING_SIZE * RING_SIZE * 4)
}

// Desktop Text child: one line, footnote/mono/tabular; its surface table drops wrap and keeps maxLines.
function expectDesktopText(child: any, expectedText: string) {
  expect(child.type).toBe('Text')
  expect(child.props.maxLines).toBe(1)
  expect(child.props.wrap).toBeUndefined()
  expect(child.props.size).toBe('footnote')
  expect(child.props.mono).toBe(true)
  expect(child.props.tabular).toBe(true)
  expect(aggregateText(child)).toBe(expectedText)
  return child
}

// Desktop band: centered icon + one ring per meter, label-only Text (" 5h"), dim │ dividers, counter.
// There is no percent text anywhere in the desktop tree — the ring carries the value.
async function expectDesktopBand(ui: any, meters: MeterSpec[], options: { counter?: string } = {}) {
  const tree: any = await ui.drawn()
  const children = expectBandBox(tree)
  expect(children).toHaveLength(2 + meters.length * 2 + (meters.length - 1) + (options.counter ? 1 : 0))
  expect(children.filter(child => child.type === 'Image')).toHaveLength(meters.length + 1)
  expectDesktopIcon(children[0])
  expectDesktopText(children[1], '  ')
  let index = 2
  for (let i = 0; i < meters.length; i++) {
    const meter = meters[i]
    if (i > 0) expectDesktopText(children[index++], '  │  ')
    expectRingImage(children[index++], meter.percent, !!meter.limited)
    expectDesktopText(children[index++], ' ' + meter.label)
  }
  if (options.counter) expectDesktopText(children[index++], options.counter)
  for (const child of children) {
    if (child.type === 'Image') expect(child.props.rows).toBe(1)
    else expect(child.props.maxLines).toBe(1)
  }
  // No Text node anywhere in the desktop tree carries a percent sign.
  const everyText = collectNodes(tree, node => node.type === 'Text')
  expect(everyText.some(node => aggregateText(node).includes('%'))).toBe(false)
  return { tree, children }
}

// Desktop no-usage band: the icon, then one Text (" —").
async function expectDesktopPlaceholderBand(ui: any, options: { dim?: boolean } = {}) {
  const tree: any = await ui.drawn()
  const children = expectBandBox(tree)
  expect(children).toHaveLength(2)
  expectDesktopIcon(children[0])
  const text = expectDesktopText(children[1], ' —')
  if (options.dim !== undefined) expect(text.props.dimColor).toBe(options.dim)
  return { tree, children, text }
}

// Terminal band: centered Box with a single pure-Text line, no Image leaves at all.
async function expectTerminalBand(ui: any, expectedText: string, options: { dim?: boolean } = {}) {
  const tree: any = await ui.drawn()
  const children = expectBandBox(tree)
  expect(children).toHaveLength(1)
  expect(children.filter(child => child.type === 'Image')).toHaveLength(0)
  expect(collectNodes(tree, node => node.type === 'Image')).toEqual([])
  const text = children[0]
  expect(text.type).toBe('Text')
  expect(text.props.maxLines).toBe(1)
  expect(text.props.wrap).toBe('truncate-end')
  expect(text.props.size).toBe('footnote')
  expect(text.props.mono).toBe(true)
  expect(text.props.tabular).toBe(true)
  expect(aggregateText(text)).toBe(expectedText)
  if (options.dim !== undefined) expect(text.props.dimColor).toBe(options.dim)
  return { tree, text }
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
  expect(parseUsage(USAGE_OK)).toEqual([
    { label: '5h', percent: 30, limited: false },
    { label: '7d', percent: 45, limited: false },
    { label: 'mo', percent: 50, limited: false },
  ])
  const limited = parseUsage(RATE_LIMITED)
  expect(limited?.[0]).toEqual({ label: '5h', percent: 100, limited: true })
  expect(limited?.[1].limited).toBe(false)
  expect(parseUsage(JSON.stringify({
    usage: {
      weekly: { status: 'ok', percent: 45.4 },
      monthly: { status: 'ok', percent: 49.6 },
    },
  }))).toEqual([
    { label: '7d', percent: 45, limited: false },
    { label: 'mo', percent: 50, limited: false },
  ])
  expect(parseUsage('{"usage":{}}')).toEqual([])
})

test('parseUsage rejects unexpected bodies', () => {
  expect(parseUsage('not json')).toBeNull()
  expect(parseUsage('')).toBeNull()
  expect(parseUsage('{}')).toBeNull()
  expect(parseUsage('[]')).toBeNull()
  expect(parseUsage('{"usage": null}')).toBeNull()
  expect(parseUsage('{"usage":{"rolling":{"status":"ok","percent":"30"}}}')).toBeNull()
  expect(parseUsage('{"usage":{"rolling":{"status":"ok"}}}')).toBeNull()
  expect(parseUsage('{"usage":null}')).toBeNull()
})

test('ringSource returns cached 16x16 RGBA sources clamped to integer percent', () => {
  const source = ringSource(30)
  expect(source.width).toBe(RING_SIZE)
  expect(source.height).toBe(RING_SIZE)
  expect(RING_SIZE).toBe(16)
  expect(Object.keys(source).sort()).toEqual(['height', 'rgba', 'width'])
  expect(decodeBase64(source.rgba).length).toBe(16 * 16 * 4)
  expect(ringSource(30)).toBe(source)
  expect(ringSource(30.2)).toBe(source)
  expect(ringSource(150)).toBe(ringSource(100))
  expect(ringSource(-4)).toBe(ringSource(0))
  expect(ringSource(50, true)).not.toBe(ringSource(50))
  expect(decodeBase64(ringSource(50, true).rgba).length).toBe(16 * 16 * 4)
})

test('ring pixels: 0% is track only, 50% fills the clockwise half, 100% fills the ring', () => {
  // 0%: faint track only, no accent; the hole and corners stay transparent (no disc/body).
  const empty = decodeBase64(ringSource(0).rgba)
  expect(accentPixels(empty)).toEqual([])
  let trackPixels = 0
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const p = pixelAt(empty, x, y)
      expect(p.a).toBeLessThanOrEqual(40)
      if (p.a > 0) trackPixels += 1
    }
  }
  expect(trackPixels).toBeGreaterThan(0)
  expect(pixelAt(empty, 8, 8).a).toBe(0)
  expect(pixelAt(empty, 0, 0).a).toBe(0)
  expect(pixelAt(empty, 15, 15).a).toBe(0)

  // 50%: clockwise from 12 o'clock fills the right half (top through right to bottom); the left is track.
  const half = decodeBase64(ringSource(50).rgba)
  const halfAccent = accentPixels(half)
  expect(halfAccent.length).toBeGreaterThan(0)
  expect(halfAccent.every(p => p.x >= 8)).toBe(true)
  expect(pixelAt(half, 8, 1).a).toBe(255)
  expect(pixelAt(half, 7, 1).a).toBeLessThanOrEqual(40)
  expect(pixelAt(half, 14, 8).a).toBe(255)
  expect(pixelAt(half, 1, 8).a).toBeLessThanOrEqual(40)
  expect(pixelAt(half, 8, 14).a).toBe(255)
  expect(pixelAt(half, 7, 14).a).toBeLessThanOrEqual(40)
  expect(pixelAt(half, 8, 8).a).toBe(0)

  // 100%: the whole ring is filled on all four sides; hole and corners stay empty.
  const full = decodeBase64(ringSource(100).rgba)
  expect(accentPixels(full).length).toBeGreaterThan(halfAccent.length)
  for (const [x, y] of [[8, 1], [14, 8], [8, 14], [1, 8]]) {
    expect(pixelAt(full, x, y).a).toBe(255)
  }
  expect(pixelAt(full, 8, 8).a).toBe(0)
  expect(pixelAt(full, 0, 0).a).toBe(0)
  expect(pixelAt(full, 15, 15).a).toBe(0)

  // 25% fills only the top-right quadrant.
  const quarter = accentPixels(decodeBase64(ringSource(25).rgba))
  expect(quarter.length).toBeGreaterThan(0)
  expect(quarter.every(p => p.x >= 8 && p.y <= 8)).toBe(true)
})

test('ring colors: coral arc normally, red arc and red track when rate-limited', () => {
  const normal = decodeBase64(ringSource(45).rgba)
  const normalAccent = accentPixels(normal)
  expect(normalAccent.length).toBeGreaterThan(0)
  expect(normalAccent.every(p => [p.r, p.g, p.b].join(',') === CORAL.join(','))).toBe(true)

  const limited = decodeBase64(ringSource(45, true).rgba)
  const limitedAccent = accentPixels(limited)
  expect(limitedAccent.length).toBe(normalAccent.length)
  expect(limitedAccent.every(p => [p.r, p.g, p.b].join(',') === RED.join(','))).toBe(true)
  let track = 0
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const p = pixelAt(limited, x, y)
      if (p.a === 0) continue
      expect([p.r, p.g, p.b].join(',')).toBe(RED.join(','))
      if (p.a <= 40) track += 1
    }
  }
  expect(track).toBeGreaterThan(0)

  const emptyRed = decodeBase64(ringSource(0, true).rgba)
  expect(accentPixels(emptyRed)).toEqual([])
  expect(pixelAt(emptyRed, 8, 1)).toEqual({ r: 229, g: 72, b: 77, a: 36 })
  expect(pixelAt(decodeBase64(ringSource(0).rgba), 8, 1)).toEqual({ r: 217, g: 119, b: 87, a: 36 })
})

test('pieGlyph rounds percent to five pie levels at the exact boundaries', () => {
  for (const [percent, glyph] of [
    [0, '○'],
    [12, '○'],
    [13, '◔'],
    [37, '◔'],
    [38, '◑'],
    [62, '◑'],
    [63, '◕'],
    [87, '◕'],
    [88, '●'],
    [100, '●'],
  ] as const) {
    expect(pieGlyph(percent)).toBe(glyph)
  }
  expect(pieGlyph(-5)).toBe('○')
  expect(pieGlyph(150)).toBe('●')
  expect(pieGlyph(NaN)).toBe('○')
})

test('text runs build the desktop labels, dividers, and the terminal pie-glyph line', () => {
  const text = (runs: { text: string }[]) => runs.map(run => run.text).join('')

  // Desktop sector: label only, no percent text.
  expect(meterTextRuns({ label: '5h', percent: 30, limited: false })).toEqual([
    { text: ' 5h', style: 'dim' },
  ])
  expect(meterTextRuns({ label: '5h', percent: 100, limited: true })).toEqual([
    { text: ' 5h', style: 'limited' },
  ])
  expect(dividerRuns()).toEqual([
    { text: '  ', style: 'normal' },
    { text: '│', style: 'dim' },
    { text: '  ', style: 'normal' },
  ])
  expect(text(dividerRuns())).toBe('  │  ')
  expect(placeholderRuns()).toEqual([{ text: ' —', style: 'dim' }])

  // Terminal sector: label, pie glyph (dim at 0%, accent otherwise), percent.
  expect(textMeterRuns({ label: '5h', percent: 30, limited: false })).toEqual([
    { text: '5h', style: 'dim' },
    { text: ' ', style: 'normal' },
    { text: '◔', style: 'accent' },
    { text: ' 30%', style: 'normal' },
  ])
  expect(textMeterRuns({ label: '5h', percent: 0, limited: false })).toEqual([
    { text: '5h', style: 'dim' },
    { text: ' ', style: 'normal' },
    { text: '○', style: 'dim' },
    { text: ' 0%', style: 'normal' },
  ])
  expect(textMeterRuns({ label: '5h', percent: 100, limited: true })).toEqual([
    { text: '5h ● 100%', style: 'limited' },
  ])

  const meters = [
    { label: '5h', percent: 30, limited: false },
    { label: '7d', percent: 45, limited: false },
    { label: 'mo', percent: 50, limited: false },
  ]
  expect(text(textLineRuns(meters, { running: 0, done: 0, failed: 0 }))).toBe(TERMINAL_OK)
  expect(text(textLineRuns(meters, { running: 1, done: 0, failed: 0 }))).toBe(`${TERMINAL_OK}  ·  1 running`)
  expect(text(textLineRuns(null, {}))).toBe('OpenCode  —')
  expect(text(textLineRuns([], { running: 0, done: 2, failed: 1 }))).toBe('OpenCode  —  ·  2 done  ·  1 failed')
})

test('counterRuns formats running, done, and failed and is empty when idle', () => {
  const text = (runs: { text: string }[]) => runs.map(run => run.text).join('')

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
})

test('session.start fetches usage; terminal draws the pie-glyph line and desktop the ring row with the key', async ($, on) => {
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

  // Terminal: a single pure-Text line, zero Image leaves, centered Box.
  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const line = await expectTerminalBand(terminal, TERMINAL_OK, { dim: false })
  const brand = collectNodes(line.tree, node => node.type === 'Text' && aggregateText(node) === 'OpenCode')
  expect(brand.length).toBe(1)
  expect(brand[0].props.dimColor).toBe(true)
  for (const label of ['5h', '7d', 'mo']) {
    const spans = collectNodes(line.tree, node => node.type === 'Text' && aggregateText(node) === label)
    expect(spans.length).toBe(1)
    expect(spans[0].props.dimColor).toBe(true)
  }
  const glyphs = glyphSpans(line.tree)
  expect(glyphs.map(node => aggregateText(node))).toEqual(['◔', '◑', '◑'])
  expect(glyphs.every(node => node.props.color === 'claude' && node.props.bold === true)).toBe(true)
  expect(line.text.children).toContain(' 30%')
  expect(line.text.children).toContain(' 45%')
  expect(line.text.children).toContain(' 50%')
  const dividers = collectNodes(line.tree, node => node.type === 'Text' && aggregateText(node) === '│')
  expect(dividers.length).toBe(2)
  expect(dividers.every(node => node.props.dimColor === true)).toBe(true)
  await terminal.unmount()

  // Desktop: same cached data, now the centered icon + donut ring Images with label-only text.
  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(requests.length).toBe(1)
  const band = await expectDesktopBand(desktop, METERS_OK)
  const images = band.children.filter(child => child.type === 'Image')
  expect(images.map(image => image.props.alt)).toEqual(['OpenCode', ' ', ' ', ' '])
  const label = collectNodes(band.tree, node =>
    node.type === 'Text' && aggregateText(node) === ' 5h' && node.props.dimColor === true)
  expect(label.length).toBe(1)
  const ring30 = decodeBase64(band.children[2].props.source.rgba)
  expect(pixelAt(ring30, 8, 1).a).toBe(255)
  expect(pixelAt(ring30, 7, 1).a).toBeLessThanOrEqual(40)
  expect(pixelAt(ring30, 8, 8).a).toBe(0)
  await desktop.unmount()
})

test('a rate-limited meter draws a red ring and red bold label on desktop, red bold sector text on terminal', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, 'oc_sk_test')
  stubUsage(on, RATE_LIMITED)
  on('session.start', () => ({ cwd: '/work' }))

  await $.session.start(START)
  await settle()
  const meters = [
    { label: '5h', percent: 100, limited: true },
    { label: '7d', percent: 45 },
    { label: 'mo', percent: 50 },
  ]

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const band = await expectDesktopBand(desktop, meters)
  const redRing = accentPixels(decodeBase64(band.children[2].props.source.rgba))
  expect(redRing.length).toBeGreaterThan(0)
  expect(redRing.every(p => [p.r, p.g, p.b].join(',') === RED.join(','))).toBe(true)
  const limitedLabel = collectNodes(band.tree, node =>
    node.type === 'Text' && aggregateText(node) === ' 5h' && node.props.color === 'red')
  expect(limitedLabel.length).toBe(1)
  expect(limitedLabel[0].props.bold).toBe(true)
  const normalLabel = collectNodes(band.tree, node =>
    node.type === 'Text' && aggregateText(node) === ' 7d' && node.props.dimColor === true)
  expect(normalLabel.length).toBe(1)
  const coralRing = accentPixels(decodeBase64(band.children[5].props.source.rgba))
  expect(coralRing.every(p => [p.r, p.g, p.b].join(',') === CORAL.join(','))).toBe(true)
  await desktop.unmount()

  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const line = await expectTerminalBand(terminal, TERMINAL_LIMITED, { dim: false })
  const limitedSpan = collectNodes(line.tree, node =>
    node.type === 'Text' && aggregateText(node) === '5h ● 100%' && node.props.color === 'red')
  expect(limitedSpan.length).toBe(1)
  expect(limitedSpan[0].props.bold).toBe(true)
  const normalGlyphs = glyphSpans(line.tree)
  expect(normalGlyphs.map(node => aggregateText(node))).toEqual(['◑', '◑'])
  expect(normalGlyphs.every(node => node.props.color === 'claude' && node.props.bold === true)).toBe(true)
  await terminal.unmount()
})

test('zero-percent terminal meter draws a dim empty glyph while nonzero glyphs are accent bold', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, 'oc_sk_test')
  stubUsage(on, USAGE_ZERO)
  on('session.start', () => ({ cwd: '/work' }))

  await $.session.start(START)
  await settle()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await expectTerminalBand(ui, 'OpenCode  5h ○ 0%  │  7d ◔ 13%  │  mo ● 88%', { dim: false })
  const glyphs = glyphSpans(await ui.drawn())
  expect(glyphs.map(node => aggregateText(node))).toEqual(['○', '◔', '●'])
  expect(glyphs[0].props.dimColor).toBe(true)
  expect(glyphs[0].props.color).toBeUndefined()
  for (const glyph of glyphs.slice(1)) {
    expect(glyph.props.color).toBe('claude')
    expect(glyph.props.bold).toBe(true)
  }
  await ui.unmount()
})

test('missing key file renders the dim placeholder without fetching on both surfaces', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  const requests: any[] = []
  stubKey(on, null)
  stubUsage(on, USAGE_OK, requests)
  on('session.start', () => ({ cwd: '/work' }))

  await $.session.start(START)
  await settle()
  expect(requests.length).toBe(0)

  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await expectTerminalBand(terminal, 'OpenCode  —', { dim: true })
  expect(JSON.stringify(await terminal.drawn())).not.toContain('Go')
  await terminal.unmount()

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await expectDesktopPlaceholderBand(desktop, { dim: true })
  await desktop.unmount()
  expect(requests.length).toBe(0)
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
    await expectTerminalBand(ui, 'OpenCode  —', { dim: true })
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
  await expectTerminalBand(ui, 'OpenCode  —', { dim: true })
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

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.keepsBeneath()).toBe(true)
    expect(await ui.find({ type: 'Text' })).toBeUndefined()
    expect(await ui.find({ type: 'Image' })).toBeUndefined()
    await ui.unmount()
  }
  await settle()
  expect(requests.length).toBe(0)
  expect(reads).toBe(0)
})

test('ui.render fetches lazily, redraws when it lands, and honors the TTL on both surfaces', async ($, on) => {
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

  // No session.start: the first desktop draw kicks a fetch and redraws when it lands
  const first = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(requests.length).toBe(1)
  await expectDesktopBand(first, METERS_OK)
  await first.unmount()

  // Fresh cache: a terminal mount draws the text line without fetching
  const fresh = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(requests.length).toBe(1)
  await expectTerminalBand(fresh, TERMINAL_OK, { dim: false })
  await fresh.unmount()

  // Past the 60 s TTL: the next desktop draw kicks another fetch and redraws with it
  await clock.advance(61_000)
  const stale = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(requests.length).toBe(2)
  await expectDesktopBand(stale, [
    { label: '5h', percent: 60 },
    { label: '7d', percent: 45 },
    { label: 'mo', percent: 50 },
  ])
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

test('a running worker shows in the terminal line and turns into done when it completes', async ($, on) => {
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
  await expectTerminalBand(ui, TERMINAL_OK, { dim: false })

  const pending = $.tool.call({
    tool: 'Agent',
    description: 'd',
    prompt: 'do x',
    subagent_type: 'general-purpose',
  })
  await settle()
  const running = await expectTerminalBand(ui, `${TERMINAL_OK}  ·  1 running`, { dim: false })
  const runningNumber = collectNodes(running.tree, node =>
    node.type === 'Text' && aggregateText(node) === '1' && node.props.color === 'claude')
  expect(runningNumber.length).toBe(1)
  expect(runningNumber[0].props.bold).toBe(true)
  const runningLabel = collectNodes(running.tree, node => node.type === 'Text' && aggregateText(node) === ' running')
  expect(runningLabel[0].props.dimColor).toBe(true)

  gate.resolve()
  const out = await pending
  expect((out.result as any).status).toBe('completed')
  await settle()
  const done = await expectTerminalBand(ui, `${TERMINAL_OK}  ·  1 done`, { dim: false })
  const doneLabel = collectNodes(done.tree, node => node.type === 'Text' && aggregateText(node) === ' done')
  expect(doneLabel[0].props.dimColor).toBe(true)
  const accentNumber = collectNodes(done.tree, node =>
    node.type === 'Text' && aggregateText(node) === '1' && node.props.color === 'claude')
  expect(accentNumber.length).toBe(0)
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
  await expectTerminalBand(ui, 'OpenCode  —', { dim: true })

  const pending = [
    $.tool.call({ tool: 'Agent', description: 'a', prompt: 'do a' }),
    $.tool.call({ tool: 'Task', description: 'b', prompt: 'do b' }),
  ]
  await settle()
  expect(calls).toBe(2)
  const running = await expectTerminalBand(ui, 'OpenCode  —  ·  2 running', { dim: false })
  const runningNumber = collectNodes(running.tree, node =>
    node.type === 'Text' && aggregateText(node) === '2' && node.props.color === 'claude')
  expect(runningNumber.length).toBe(1)
  expect(runningNumber[0].props.bold).toBe(true)
  const runningLabel = collectNodes(running.tree, node => node.type === 'Text' && aggregateText(node) === ' running')
  expect(runningLabel[0].props.dimColor).toBe(true)

  gate.resolve()
  const outs = await Promise.all(pending)
  for (const out of outs) expect((out.result as any).status).toBe('completed')
  await settle()
  const done = await expectTerminalBand(ui, 'OpenCode  —  ·  2 done', { dim: false })
  const doneLabel = collectNodes(done.tree, node => node.type === 'Text' && aggregateText(node) === ' done')
  expect(doneLabel[0].props.dimColor).toBe(true)
  await ui.unmount()
})

test('a failed worker shows as failed in red and bold on both surfaces', async ($, on) => {
  mock.clock(on, { now: 1000 })
  mock.env(on, { HOME: '/home/tester' })
  stubKey(on, 'oc_sk_test')
  stubUsage(on, USAGE_OK)
  on('session.start', () => ({ cwd: '/work' }))
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: 'boom' }], isError: true } }))

  await $.session.start(START)
  await settle()
  const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(out.deny).toContain('DeepSeek worker failed')

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const band = await expectDesktopBand(desktop, METERS_OK, { counter: '  ·  1 failed' })
  const desktopFailed = collectNodes(band.tree, node =>
    node.type === 'Text' && aggregateText(node) === '1 failed' && node.props.color === 'red')
  expect(desktopFailed.length).toBe(1)
  expect(desktopFailed[0].props.bold).toBe(true)
  await desktop.unmount()

  const terminal = await $.ui.mount({ ...BAND, surface: 'terminal' })
  const line = await expectTerminalBand(terminal, `${TERMINAL_OK}  ·  1 failed`, { dim: false })
  const terminalFailed = collectNodes(line.tree, node =>
    node.type === 'Text' && aggregateText(node) === '1 failed' && node.props.color === 'red')
  expect(terminalFailed.length).toBe(1)
  expect(terminalFailed[0].props.bold).toBe(true)
  await terminal.unmount()
})

for (const [name, stub] of [
  ['non-zero exit code', () => ({ value: { content: [{ type: 'text', text: JSON.stringify({ final_text: 'kaboom', exit_code: 2 }) }], isError: false } })],
  ['thrown MCP failure', () => { throw new Error('offline') }],
] as const) {
  test(`${name} counts as failed`, async ($, on) => {
    mock.clock(on, { now: 1000 })
    mock.env(on, { HOME: '/home/tester' })
    stubKey(on, null)
    stubUsage(on, USAGE_OK)
    on('mcp.call', stub as any)
    const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
    expect(out.deny).toContain('DeepSeek worker')
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    await expectTerminalBand(ui, 'OpenCode  —  ·  1 failed', { dim: false })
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
  await expectTerminalBand(ui, 'OpenCode  —  ·  1 done  ·  1 failed', { dim: false })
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
