// opencode-go-usage mod: draw the OpenCode Go usage limits above the prompt.

import { KEY_SUFFIX, USAGE_URL, parseUsage, usageRuns } from './usage.js'

const TTL_MS = 60_000
const FETCH_TIMEOUT_MS = 10_000

// Last fetch outcome: { at, ok, meters }. Module state resets on reload.
let cached = null
let inFlight = null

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

export function register(on) {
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
      const { Box, Text } = $.ui.resolve(e)
      const meters = cached && cached.ok ? cached.meters : null
      const hasUsage = Array.isArray(meters) && meters.length > 0
      const span = run => {
        switch (run.style) {
          case 'brand': return Text({ color: 'claude', bold: true, children: [run.text] })
          case 'accent': return Text({ color: 'claude', bold: true, children: [run.text] })
          case 'dim': return Text({ dimColor: true, children: [run.text] })
          case 'limited': return Text({ color: 'red', bold: true, children: [run.text] })
          default: return run.text
        }
      }
      // Full-width row centers the line on every surface; the single Text row is the height floor.
      // size and mono are ignored by the terminal and keep the gauge even in the Desktop app.
      return Box({
        flexDirection: 'row',
        justifyContent: 'center',
        width: '100%',
        children: [
          Text({
            dimColor: !hasUsage,
            size: 'footnote',
            mono: true,
            tabular: true,
            wrap: 'truncate-end',
            maxLines: 1,
            children: usageRuns(meters).map(span),
          }),
        ],
      })
    } catch {
      return next(e)
    }
  })
}
