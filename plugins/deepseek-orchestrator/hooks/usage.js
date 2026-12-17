// Pure parsing and formatting for the OpenCode Go usage endpoint response and
// the session's DeepSeek worker counter.

export const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'
export const KEY_SUFFIX = '/.config/opencode-go/api_key'

const DIVIDER = '│'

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

// Text runs for one meter sector beside its ring: " 5h 30%" with a dim label
// and plain percent, or the whole sector red and bold when rate-limited.
export function meterTextRuns(meter) {
  const value = meter.label + ' ' + meter.percent + '%'
  if (meter.limited) {
    return [{ text: ' ' + value, style: 'limited' }]
  }
  return [
    { text: ' ' + meter.label + ' ', style: 'dim' },
    { text: meter.percent + '%', style: 'normal' },
  ]
}

// Text runs for the vertical sector separator between two meters.
export function dividerRuns() {
  return [
    { text: '  ', style: 'normal' },
    { text: DIVIDER, style: 'dim' },
    { text: '  ', style: 'normal' },
  ]
}

// Text runs for the no-usage fallback beside the icon.
export function placeholderRuns() {
  return [{ text: ' —', style: 'dim' }]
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
