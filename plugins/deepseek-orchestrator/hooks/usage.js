// Pure parsing and formatting for the OpenCode Go usage endpoint response and
// the session's DeepSeek worker counter.

export const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'
export const KEY_SUFFIX = '/.config/opencode-go/api_key'
export const METER_CELLS = 8

// OpenCode mark stand-in: a square frame with a solid inner block. Single width-1 glyph, so it holds in any cell.
const ICON = '▣'
const FILLED = '▰'
const EMPTY = '▱'

const METERS = [
  ['rolling', '5h'],
  ['weekly', '7d'],
  ['monthly', 'mo'],
]

// Parses the endpoint's JSON body into display meters. Returns null when the
// body is not a usage response; a missing meter is skipped.
export function parseUsage(text) {
  let data
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || !data.usage || typeof data.usage !== 'object') {
    return null
  }
  const meters = []
  for (const [key, label] of METERS) {
    const entry = data.usage[key]
    if (entry === undefined || entry === null) continue
    if (typeof entry !== 'object' || typeof entry.percent !== 'number' || !Number.isFinite(entry.percent)) {
      return null
    }
    meters.push({
      label,
      percent: Math.round(entry.percent),
      limited: entry.status === 'rate-limited',
    })
  }
  return meters
}

// Fills eight cells for a percent, clamped to 0-100.
export function meterCells(percent) {
  const clamped = Math.min(100, Math.max(0, percent))
  const filled = Math.min(METER_CELLS, Math.max(0, Math.round((clamped / 100) * METER_CELLS)))
  return { filled: FILLED.repeat(filled), empty: EMPTY.repeat(METER_CELLS - filled) }
}

// Splits the row into styled runs: brand (icon), dim (labels, separators, empty
// cells), accent (filled cells), normal (percents), and limited (red and bold).
export function usageRuns(meters) {
  if (!Array.isArray(meters) || meters.length === 0) {
    return [{ text: ICON + ' —', style: 'dim' }]
  }
  const runs = [{ text: ICON, style: 'brand' }]
  for (let i = 0; i < meters.length; i++) {
    const meter = meters[i]
    runs.push(i === 0 ? { text: '  ', style: 'normal' } : { text: '  ·  ', style: 'dim' })
    const { filled, empty } = meterCells(meter.percent)
    if (meter.limited) {
      runs.push({ text: meter.label + ' ' + filled + empty + ' ' + meter.percent + '%', style: 'limited' })
      continue
    }
    runs.push({ text: meter.label + ' ', style: 'dim' })
    if (filled) runs.push({ text: filled, style: 'accent' })
    if (empty) runs.push({ text: empty, style: 'dim' })
    runs.push({ text: ' ' + meter.percent + '%', style: 'normal' })
  }
  return runs
}

// Appends the worker counter after the usage runs: accent+bold running number,
// normal done number, red+bold failed part, dim labels and separators. Idle
// counters produce no runs at all.
export function counterRuns(counts) {
  const running = counts?.running ?? 0
  const done = counts?.done ?? 0
  const failed = counts?.failed ?? 0
  const runs = []
  if (running > 0) {
    runs.push(
      { text: '  ·  ', style: 'dim' },
      { text: String(running), style: 'accent' },
      { text: ' running', style: 'dim' },
    )
  }
  if (done > 0) {
    runs.push(
      { text: '  ·  ', style: 'dim' },
      { text: String(done), style: 'normal' },
      { text: ' done', style: 'dim' },
    )
  }
  if (failed > 0) {
    runs.push(
      { text: '  ·  ', style: 'dim' },
      { text: String(failed) + ' failed', style: 'danger' },
    )
  }
  return runs
}

// The whole band row: usage meters followed by the worker counter.
export function bandRuns(meters, counts) {
  return [...usageRuns(meters), ...counterRuns(counts)]
}

// Plain-text form of the usage row, as the band shows it.
export function usageText(meters) {
  return usageRuns(meters).map(run => run.text).join('')
}
