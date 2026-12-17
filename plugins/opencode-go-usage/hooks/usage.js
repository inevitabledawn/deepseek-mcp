// Pure parsing and formatting for the OpenCode Go usage endpoint response.

export const USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'
export const KEY_SUFFIX = '/.config/opencode-go/api_key'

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

// Splits the row into text runs; rate-limited runs are flagged for highlighting.
export function usageRuns(meters) {
  if (!Array.isArray(meters) || meters.length === 0) {
    return [{ text: 'Go —', limited: false }]
  }
  const runs = [{ text: 'Go ', limited: false }]
  for (const meter of meters) {
    if (runs.length > 1) runs.push({ text: ' · ', limited: false })
    runs.push({ text: meter.label + ' ' + meter.percent + '%', limited: meter.limited })
  }
  return runs
}

// Plain-text form of the row, as the band shows it.
export function usageText(meters) {
  return usageRuns(meters).map(run => run.text).join('')
}
