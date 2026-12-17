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

// Text runs for one desktop sector beside its ring: just the dim label " 5h"
// (the donut ring carries the percent), red and bold when rate-limited.
export function meterTextRuns(meter) {
  return [{ text: ' ' + meter.label, style: meter.limited ? 'limited' : 'dim' }]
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

const PIE_GLYPHS = ['○', '◔', '◑', '◕', '●']

// Rounded-to-nearest-25 pie glyph for a percent: ○ 0-12, ◔ 13-37, ◑ 38-62,
// ◕ 63-87, ● 88-100.
export function pieGlyph(percent) {
  const safe = Number.isFinite(percent) ? percent : 0
  const clamped = Math.min(100, Math.max(0, safe))
  return PIE_GLYPHS[Math.min(4, Math.max(0, Math.round(clamped / 25)))]
}

// Text runs for one terminal sector: "5h ◔ 2%" (dim label, accent+bold glyph,
// plain percent; the 0% glyph stays dim) or the whole sector red and bold
// when rate-limited.
export function textMeterRuns(meter) {
  const glyph = pieGlyph(meter.percent)
  if (meter.limited) {
    return [{ text: meter.label + ' ' + glyph + ' ' + meter.percent + '%', style: 'limited' }]
  }
  return [
    { text: meter.label, style: 'dim' },
    { text: ' ', style: 'normal' },
    { text: glyph, style: meter.percent > 0 ? 'accent' : 'dim' },
    { text: ' ' + meter.percent + '%', style: 'normal' },
  ]
}

// Text runs for the whole terminal band line: dim "OpenCode" brand, each
// sector separated by a dim │, or "  —" when there is no usage; counter runs
// append at the end.
export function textLineRuns(meters, counts) {
  const runs = [{ text: 'OpenCode', style: 'dim' }]
  const list = Array.isArray(meters) && meters.length > 0 ? meters : null
  if (!list) {
    runs.push({ text: '  —', style: 'dim' })
  } else {
    for (let i = 0; i < list.length; i++) {
      if (i === 0) runs.push({ text: '  ', style: 'normal' })
      else runs.push(...dividerRuns())
      runs.push(...textMeterRuns(list[i]))
    }
  }
  runs.push(...counterRuns(counts))
  return runs
}
