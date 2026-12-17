// Procedural bodyless donut ring for one usage limit, as an RGBA Image source.
// 16x16 transparent canvas, 2.75 px stroke, arc from 12 o'clock clockwise.
// Filled part is Claude coral (#D97757), or red (#E5484D) when rate-limited;
// the unfilled part is a faint same-hue track at alpha 36/255. 4x4
// supersampling smooths both edges.

export const RING_SIZE = 16

const CENTER = RING_SIZE / 2
const OUTER_RADIUS = 7.5
const INNER_RADIUS = 4.75
const SAMPLES = 4
const SAMPLES_PER_PIXEL = SAMPLES * SAMPLES
const TRACK_ALPHA = 36
const CORAL = [217, 119, 87] // #D97757
const RED = [229, 72, 77] // #E5484D

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

// Pure JS base64 so the mod runtime needs neither Buffer nor btoa.
function base64(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0
    out += B64[b0 >> 2] + B64[((b0 & 3) << 4) | (b1 >> 4)]
    out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '='
    out += i + 2 < bytes.length ? B64[b2 & 63] : '='
  }
  return out
}

// Clockwise sweep in radians; 0 fills nothing, 1 fills the whole ring.
function renderRing(percent, limited) {
  const sweep = (Math.min(100, Math.max(0, percent)) / 100) * Math.PI * 2
  const color = limited ? RED : CORAL
  const bytes = new Uint8Array(RING_SIZE * RING_SIZE * 4)
  for (let py = 0; py < RING_SIZE; py++) {
    for (let px = 0; px < RING_SIZE; px++) {
      let filled = 0
      let track = 0
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = px + (sx + 0.5) / SAMPLES - CENTER
          const y = py + (sy + 0.5) / SAMPLES - CENTER
          const dist2 = x * x + y * y
          if (dist2 > OUTER_RADIUS * OUTER_RADIUS || dist2 < INNER_RADIUS * INNER_RADIUS) continue
          // Clockwise angle from 12 o'clock, in [0, 2*PI).
          let angle = Math.atan2(x, -y)
          if (angle < 0) angle += Math.PI * 2
          if (angle < sweep) filled += 1
          else track += 1
        }
      }
      const alpha = Math.round((filled * 255 + track * TRACK_ALPHA) / SAMPLES_PER_PIXEL)
      if (alpha > 0) {
        const offset = (py * RING_SIZE + px) * 4
        bytes[offset] = color[0]
        bytes[offset + 1] = color[1]
        bytes[offset + 2] = color[2]
        bytes[offset + 3] = alpha
      }
    }
  }
  return bytes
}

const cache = new Map()

// Returns the ImageSource for one meter, cached per integer percent and mode.
export function ringSource(percent, limited = false) {
  const safe = Number.isFinite(percent) ? Math.round(percent) : 0
  const clamped = Math.min(100, Math.max(0, safe))
  const key = clamped + (limited ? 'r' : 'c')
  let source = cache.get(key)
  if (!source) {
    source = {
      rgba: base64(renderRing(clamped, limited)),
      width: RING_SIZE,
      height: RING_SIZE,
    }
    cache.set(key, source)
  }
  return source
}
