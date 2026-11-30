import { avatarFrame, type Matrix } from "open-bot-avatar"
import { EYE_INK, lookDefinition, SKINS, type SidekickLook } from "../shared/sidekick-look.ts"

/**
 * A sidekick's face as a PNG, drawn by the agent: the picture the iPhone and Android apps show, notifications carry, and
 * apps from before Open Bot Avatar show instead of their own drawing. Open Bot Avatar computes the face at rest (its
 * still: the silhouette's projected cross-sections, all in the face's color, and the two eyes) as plain paths, and
 * this fills them, so any look, a chat's custom shape included, gets its picture wherever it was saved from, with no
 * browser. Drawn 4 × 4 samples a pixel for smooth edges.
 */

type Point = [number, number]
/** A filled outline: its subpaths, flat packed `(x0, y0, y1, slope, winding)` edges in 0..100 coordinates, and fill rule. */
type Outline = { readonly polygons: Point[][]; readonly evenOdd: boolean; readonly flat: Float64Array }

function packOutline(polygons: Point[][], evenOdd: boolean): Outline {
  let count = 0
  for (const poly of polygons) for (let k = 0, n = poly.length; k < n; k++) if (poly[k]![1] !== poly[(k + 1) % n]![1]) count++
  const flat = new Float64Array(count * 5)
  let at = 0
  for (const poly of polygons) {
    for (let k = 0, n = poly.length; k < n; k++) {
      const [ax, ay] = poly[k]!
      const [bx, by] = poly[(k + 1) % n]!
      if (ay === by) continue
      const down = ay < by
      const x0 = down ? ax : bx, y0 = down ? ay : by, x1 = down ? bx : ax, y1 = down ? by : ay
      flat[at++] = x0; flat[at++] = y0; flat[at++] = y1; flat[at++] = (x1 - x0) / (y1 - y0); flat[at++] = down ? 1 : -1
    }
  }
  return { polygons, evenOdd, flat }
}

const NUM_RE = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y

/** SVG path data (every command, absolute and relative) flattened to polygons, `steps(length)` points per curve. */
export function flattenPath(d: string, steps: (length: number) => number = (length) => Math.min(48, Math.max(4, Math.ceil(length / 2)))): Point[][] {
  const polygons: Point[][] = []
  let current: Point[] = []
  const len = d.length
  let i = 0, x = 0, y = 0, startX = 0, startY = 0
  let control: Point | null = null
  let command = "", lastCommand = ""
  const space = () => {
    while (i < len) {
      const c = d.charCodeAt(i)
      if (c === 32 || c === 44 || (c >= 9 && c <= 13)) i++
      else break
    }
  }
  const num = () => {
    space()
    NUM_RE.lastIndex = i
    const match = NUM_RE.exec(d)
    if (!match) throw new Error(`Bad path data near "${d.slice(i, i + 12)}"`)
    i = NUM_RE.lastIndex
    return Number(match[0])
  }
  const flag = () => {
    space()
    const char = d[i++]
    if (char !== "0" && char !== "1") throw new Error("Bad arc flag in path data")
    return char === "1"
  }
  const finish = () => {
    if (current.length > 2) polygons.push(current)
    current = []
  }
  const lineTo = (nx: number, ny: number) => {
    if (!current.length) current.push([x, y])
    current.push([nx, ny])
    x = nx; y = ny
  }
  const cubic = (x1: number, y1: number, x2: number, y2: number, nx: number, ny: number) => {
    const n = steps(Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(nx - x2, ny - y2))
    const ox = x, oy = y
    if (!current.length) current.push([ox, oy])
    for (let k = 1; k <= n; k++) {
      const t = k / n, u = 1 - t, u2 = u * u, t2 = t * t
      current.push([u2 * u * ox + 3 * u2 * t * x1 + 3 * u * t2 * x2 + t2 * t * nx, u2 * u * oy + 3 * u2 * t * y1 + 3 * u * t2 * y2 + t2 * t * ny])
    }
    x = nx; y = ny; control = [x2, y2]
  }
  const quadratic = (x1: number, y1: number, nx: number, ny: number) => {
    cubic(x + (2 / 3) * (x1 - x), y + (2 / 3) * (y1 - y), nx + (2 / 3) * (x1 - nx), ny + (2 / 3) * (y1 - ny), nx, ny)
    control = [x1, y1]
  }
  // SVG's elliptical arc, from its endpoint form (SVG 1.1 implementation notes, F.6.5).
  const arc = (rx: number, ry: number, rotation: number, large: boolean, sweep: boolean, nx: number, ny: number) => {
    rx = Math.abs(rx); ry = Math.abs(ry)
    if (!rx || !ry || (nx === x && ny === y)) return lineTo(nx, ny)
    const phi = (rotation * Math.PI) / 180, cos = Math.cos(phi), sin = Math.sin(phi)
    const dx = (x - nx) / 2, dy = (y - ny) / 2
    const x1 = cos * dx + sin * dy, y1 = -sin * dx + cos * dy
    const scale = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry)
    if (scale > 1) { const root = Math.sqrt(scale); rx *= root; ry *= root }
    const denom = rx * rx * y1 * y1 + ry * ry * x1 * x1
    const factor = denom > 0 ? (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (rx * rx * ry * ry - denom) / denom)) : 0
    const cx1 = (factor * rx * y1) / ry, cy1 = (-factor * ry * x1) / rx
    const cx = cos * cx1 - sin * cy1 + (x + nx) / 2, cy = sin * cx1 + cos * cy1 + (y + ny) / 2
    const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy)
    const start = angle(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry)
    let delta = angle((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry)
    if (!sweep && delta > 0) delta -= 2 * Math.PI
    if (sweep && delta < 0) delta += 2 * Math.PI
    const n = steps(Math.abs(delta) * Math.max(rx, ry))
    if (!current.length) current.push([x, y])
    for (let k = 1; k <= n; k++) {
      const theta = start + (delta * k) / n, ex = rx * Math.cos(theta), ey = ry * Math.sin(theta)
      current.push(k === n ? [nx, ny] : [cos * ex - sin * ey + cx, sin * ex + cos * ey + cy])
    }
    x = nx; y = ny
  }

  for (;;) {
    space()
    if (i >= len) break
    const code = d.charCodeAt(i)
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) command = d[i++]!
    else if (!command) throw new Error("Path data must start with a command")
    const cmdCode = command.charCodeAt(0)
    const rel = cmdCode >= 97
    const ox = rel ? x : 0, oy = rel ? y : 0
    const prev = control
    control = null
    switch (rel ? cmdCode - 32 : cmdCode) {
      case 77: // M
        finish(); x = startX = ox + num(); y = startY = oy + num(); current = [[x, y]]; command = rel ? "l" : "L"; break
      case 76: lineTo(ox + num(), oy + num()); break // L
      case 72: lineTo(ox + num(), y); break // H
      case 86: lineTo(x, oy + num()); break // V
      case 67: cubic(ox + num(), oy + num(), ox + num(), oy + num(), ox + num(), oy + num()); break // C
      case 83: { // S
        const x2 = ox + num(), y2 = oy + num(), nx = ox + num(), ny = oy + num()
        const reflect = prev && "CcSs".includes(lastCommand)
        cubic(reflect ? 2 * x - prev[0] : x, reflect ? 2 * y - prev[1] : y, x2, y2, nx, ny)
        break
      }
      case 81: quadratic(ox + num(), oy + num(), ox + num(), oy + num()); break // Q
      case 84: { // T
        const reflect = prev && "QqTt".includes(lastCommand)
        quadratic(reflect ? 2 * x - prev[0] : x, reflect ? 2 * y - prev[1] : y, ox + num(), oy + num())
        break
      }
      case 65: arc(num(), num(), num(), flag(), flag(), ox + num(), oy + num()); break // A
      case 90: finish(); x = startX; y = startY; command = ""; break // Z
      default: throw new Error(`Unknown path command "${command}"`)
    }
    lastCommand = command
  }
  finish()
  return polygons
}

/** `inner` then `outer`, as nested SVG transforms apply them. */
const compose = (o: Matrix, i: Matrix): Matrix => [
  o[0] * i[0] + o[2] * i[1], o[1] * i[0] + o[3] * i[1],
  o[0] * i[2] + o[2] * i[3], o[1] * i[2] + o[3] * i[3],
  o[0] * i[4] + o[2] * i[5] + o[4], o[1] * i[4] + o[3] * i[5] + o[5]
]
const apply = (m: Matrix, [x, y]: Point): Point => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]

/** A rounded rectangle's outline. */
const pill = (x: number, y: number, width: number, height: number, radius: number): Point[] => {
  const r = Math.min(radius, width / 2, height / 2)
  const points: Point[] = []
  const corners: Array<[number, number, number]> = [
    [x + width - r, y + r, -Math.PI / 2], [x + width - r, y + height - r, 0],
    [x + r, y + height - r, Math.PI / 2], [x + r, y + r, Math.PI]
  ]
  for (const [cx, cy, from] of corners) for (let k = 0; k <= 8; k++) points.push([cx + r * Math.cos(from + (k * Math.PI) / 16), cy + r * Math.sin(from + (k * Math.PI) / 16)])
  return points
}

const BUILTIN_OUTLINES = new Map<string, { readonly body: Outline[]; readonly eyes: Outline[] }>()

function computeFaceOutlines(look: Pick<SidekickLook, "shape" | "custom">): { body: Outline[]; eyes: Outline[] } {
  const frame = avatarFrame(lookDefinition(look), { reducedMotion: true })
  const paths = new Map(frame.paths.map((path) => [path.id, { polygons: flattenPath(path.d), evenOdd: path.evenOdd }]))
  const body: Outline[] = []
  const eyes: Outline[] = []
  for (const shape of frame.shapes) {
    const matrix = compose(frame.root, shape.matrix)
    if (shape.kind === "slice") {
      const path = paths.get(shape.path)
      if (path) body.push(packOutline(path.polygons.map((polygon) => polygon.map((point) => apply(matrix, point))), path.evenOdd))
    } else if (shape.kind === "eye") {
      const mark = shape.mark
      const polygons = mark.shape === "pill" ? [pill(mark.x, mark.y, mark.width, mark.height, mark.radius)] : mark.shape === "path" ? flattenPath(mark.d) : []
      eyes.push(packOutline(polygons.map((polygon) => polygon.map((point) => apply(matrix, point))), false))
    }
  }
  return { body, eyes }
}

/** The face at rest as outlines in its 0 0 100 100 box: the body's, then the eyes'. */
export function faceOutlines(look: Pick<SidekickLook, "shape" | "custom">): { body: Outline[]; eyes: Outline[] } {
  if (look.shape === "custom") return computeFaceOutlines(look)
  let cached = BUILTIN_OUTLINES.get(look.shape)
  if (!cached) BUILTIN_OUTLINES.set(look.shape, (cached = computeFaceOutlines(look)))
  return cached
}

const SAMPLES = 4
const POP4 = new Uint8Array([0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4])
const ALPHA16 = new Uint8Array(Array.from({ length: 17 }, (_, total) => Math.round((255 * total) / 16)))
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1
const rgb = (hex: string) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number]
const EYE_RGB = rgb(EYE_INK)

// Reusable scratch buffers for bucketed Active Edge Table (AET) rasterization (synchronous, non-reentrant).
let bucketHead = new Int32Array(0)
let edgeCurX = new Float64Array(0), edgeSlope = new Float64Array(0)
let edgeEnd = new Int32Array(0), edgeNext = new Int32Array(0), edgeWind = new Int8Array(0)
let activeEdges = new Int32Array(64), crossX = new Float64Array(64), crossW = new Int8Array(64)
let scratchBodyBits = new Uint32Array(0), scratchEyeBits = new Uint32Array(0)

function setSpan(bits: Uint32Array, rowOff: number, from: number, to: number) {
  const w0 = from >>> 5, w1 = (to - 1) >>> 5
  const m0 = (~0 << (from & 31)) >>> 0, m1 = (~0 >>> (31 - ((to - 1) & 31))) >>> 0
  if (w0 === w1) {
    bits[rowOff + w0] = (bits[rowOff + w0]! | (m0 & m1)) >>> 0
  } else {
    bits[rowOff + w0] = (bits[rowOff + w0]! | m0) >>> 0
    for (let w = w0 + 1; w < w1; w++) bits[rowOff + w] = 0xffffffff
    bits[rowOff + w1] = (bits[rowOff + w1]! | m1) >>> 0
  }
}

/** Marks the samples `outline` covers in 1-bit packed `bits` (`side` × `side` samples, `rowWords` Uint32 per row). */
function fillBits(bits: Uint32Array, side: number, rowWords: number, outline: Outline) {
  const flat = outline.flat
  if (flat.length === 0) return
  const scale = side / 100
  const totalEdges = flat.length / 5
  if (edgeCurX.length < totalEdges) {
    let cap = Math.max(256, edgeCurX.length)
    while (cap < totalEdges) cap <<= 1
    edgeCurX = new Float64Array(cap); edgeSlope = new Float64Array(cap)
    edgeEnd = new Int32Array(cap); edgeWind = new Int8Array(cap); edgeNext = new Int32Array(cap)
  }
  if (bucketHead.length < side) bucketHead = new Int32Array(side)

  let edgeCount = 0, minRow = side, maxRow = 0
  for (let p = 0; p < flat.length; p += 5) {
    const y0 = flat[p + 1]! * scale, y1 = flat[p + 2]! * scale
    const rStart = Math.max(0, Math.ceil(y0 - 0.5))
    const rEnd = Math.min(side, Math.ceil(y1 - 0.5))
    if (rStart >= rEnd) continue
    if (rStart < minRow) minRow = rStart
    if (rEnd > maxRow) maxRow = rEnd
    const slope = flat[p + 3]!, id = edgeCount++
    edgeCurX[id] = flat[p]! * scale + (rStart + 0.5 - y0) * slope
    edgeSlope[id] = slope; edgeEnd[id] = rEnd; edgeWind[id] = flat[p + 4]!; edgeNext[id] = rStart
  }
  if (edgeCount === 0) return

  bucketHead.fill(-1, minRow, maxRow)
  for (let id = 0; id < edgeCount; id++) {
    const rStart = edgeNext[id]!
    edgeNext[id] = bucketHead[rStart]!
    bucketHead[rStart] = id
  }

  const evenOdd = outline.evenOdd
  let activeCount = 0
  for (let row = minRow; row < maxRow; row++) {
    let write = 0
    for (let i = 0; i < activeCount; i++) {
      const id = activeEdges[i]!
      if (edgeEnd[id]! > row) { edgeCurX[id] = edgeCurX[id]! + edgeSlope[id]!; activeEdges[write++] = id }
    }
    activeCount = write
    for (let id = bucketHead[row]!; id !== -1; id = edgeNext[id]!) {
      if (activeCount >= activeEdges.length) {
        const cap = activeEdges.length << 1
        const nextActive = new Int32Array(cap)
        nextActive.set(activeEdges)
        activeEdges = nextActive; crossX = new Float64Array(cap); crossW = new Int8Array(cap)
      }
      activeEdges[activeCount++] = id
    }
    if (activeCount < 2) continue

    if (activeCount === 2) {
      const e0 = activeEdges[0]!, e1 = activeEdges[1]!
      let x0 = edgeCurX[e0]!, x1 = edgeCurX[e1]!
      const s0 = edgeSlope[e0]!, s1 = edgeSlope[e1]!
      const limit = Math.min(edgeEnd[e0]!, edgeEnd[e1]!, maxRow)
      for (;;) {
        const lo = x0 <= x1 ? x0 : x1, hi = x0 <= x1 ? x1 : x0
        const from = Math.max(0, Math.ceil(lo - 0.5))
        const to = Math.min(side, Math.ceil(hi - 0.5))
        if (from < to) setSpan(bits, row * rowWords, from, to)
        if (row + 1 >= limit || bucketHead[row + 1] !== -1) break
        row++
        x0 += s0
        x1 += s1
      }
      edgeCurX[e0] = x0
      edgeCurX[e1] = x1
      continue
    }

    for (let i = 0; i < activeCount; i++) {
      const id = activeEdges[i]!, x = edgeCurX[id]!, w = edgeWind[id]!
      let j = i
      while (j > 0 && crossX[j - 1]! > x) { crossX[j] = crossX[j - 1]!; crossW[j] = crossW[j - 1]!; j-- }
      crossX[j] = x; crossW[j] = w
    }
    let inside = 0
    const rowOff = row * rowWords
    for (let k = 0; k < activeCount - 1; k++) {
      inside = evenOdd ? inside ^ 1 : inside + crossW[k]!
      if (!inside) continue
      const from = Math.max(0, Math.ceil(crossX[k]! - 0.5))
      const to = Math.min(side, Math.ceil(crossX[k + 1]! - 0.5))
      if (from < to) setSpan(bits, rowOff, from, to)
    }
  }
}

/**
 * The face at rest as RGBA pixels, `size` on a side, on a clear background. `layer` draws one part alone, for the apps'
 * editors, which tint the body and lay the eyes over it: the body in white (eyes left in), or the eyes.
 */
export function faceRgba(look: Pick<SidekickLook, "shape" | "custom" | "skin">, size: number, layer?: "body" | "eyes"): Uint8Array {
  const { body, eyes } = faceOutlines(look)
  const side = size * SAMPLES
  const rowWords = (side + 31) >>> 5
  const maskWords = side * rowWords
  if (scratchBodyBits.length < maskWords) {
    scratchBodyBits = new Uint32Array(maskWords)
    scratchEyeBits = new Uint32Array(maskWords)
  } else {
    scratchBodyBits.fill(0, 0, maskWords)
    scratchEyeBits.fill(0, 0, maskWords)
  }
  const bodyBits = scratchBodyBits, eyeBits = scratchEyeBits
  if (layer !== "eyes") for (let i = 0; i < body.length; i++) fillBits(bodyBits, side, rowWords, body[i]!)
  if (layer !== "body") for (let i = 0; i < eyes.length; i++) fillBits(eyeBits, side, rowWords, eyes[i]!)
  const [cr, cg, cb] = layer === "body" ? ([255, 255, 255] as const) : rgb(SKINS[look.skin] ?? SKINS.peach)
  const [ir, ig, ib] = EYE_RGB
  const pixels = new Uint8Array(size * size * 4)
  const pixels32 = LITTLE_ENDIAN ? new Uint32Array(pixels.buffer) : null
  const bodyRgb32 = ((cb << 16) | (cg << 8) | cr) >>> 0
  const solidBody32 = (0xff000000 | bodyRgb32) >>> 0

  for (let py = 0; py < size; py++) {
    const r0 = py * SAMPLES * rowWords, r1 = r0 + rowWords, r2 = r1 + rowWords, r3 = r2 + rowWords
    const rowPix = py * size
    for (let w = 0; w < rowWords; w++) {
      const e0 = eyeBits[r0 + w]!, e1 = eyeBits[r1 + w]!, e2 = eyeBits[r2 + w]!, e3 = eyeBits[r3 + w]!
      let b0 = bodyBits[r0 + w]!, b1 = bodyBits[r1 + w]!, b2 = bodyBits[r2 + w]!, b3 = bodyBits[r3 + w]!
      const anyEye = e0 | e1 | e2 | e3
      if ((anyEye | b0 | b1 | b2 | b3) === 0) continue
      const basePx = w << 3
      const lim = Math.min(8, size - basePx)
      if (anyEye === 0) {
        if ((b0 & b1 & b2 & b3) === -1) {
          if (pixels32) {
            const p = rowPix + basePx
            for (let k = 0; k < lim; k++) pixels32[p + k] = solidBody32
          } else {
            for (let k = 0, o = (rowPix + basePx) << 2; k < lim; k++, o += 4) {
              pixels[o] = cr; pixels[o + 1] = cg; pixels[o + 2] = cb; pixels[o + 3] = 255
            }
          }
          continue
        }
        for (let k = 0; k < lim; k++) {
          const shift = k << 2
          const total = POP4[(b0 >>> shift) & 15]! + POP4[(b1 >>> shift) & 15]! + POP4[(b2 >>> shift) & 15]! + POP4[(b3 >>> shift) & 15]!
          if (!total) continue
          if (pixels32) {
            pixels32[rowPix + basePx + k] = ((ALPHA16[total]! << 24) | bodyRgb32) >>> 0
          } else {
            const o = (rowPix + basePx + k) << 2
            pixels[o] = cr; pixels[o + 1] = cg; pixels[o + 2] = cb; pixels[o + 3] = ALPHA16[total]!
          }
        }
        continue
      }
      b0 &= ~e0; b1 &= ~e1; b2 &= ~e2; b3 &= ~e3
      for (let k = 0; k < lim; k++) {
        const shift = k << 2
        const eyeCount = POP4[(e0 >>> shift) & 15]! + POP4[(e1 >>> shift) & 15]! + POP4[(e2 >>> shift) & 15]! + POP4[(e3 >>> shift) & 15]!
        const bodyCount = POP4[(b0 >>> shift) & 15]! + POP4[(b1 >>> shift) & 15]! + POP4[(b2 >>> shift) & 15]! + POP4[(b3 >>> shift) & 15]!
        const total = bodyCount + eyeCount
        if (!total) continue
        const o = (rowPix + basePx + k) << 2
        if (eyeCount === 0) {
          pixels[o] = cr; pixels[o + 1] = cg; pixels[o + 2] = cb
        } else if (bodyCount === 0) {
          pixels[o] = ir; pixels[o + 1] = ig; pixels[o + 2] = ib
        } else {
          pixels[o] = Math.round((cr * bodyCount + ir * eyeCount) / total)
          pixels[o + 1] = Math.round((cg * bodyCount + ig * eyeCount) / total)
          pixels[o + 2] = Math.round((cb * bodyCount + ib * eyeCount) / total)
        }
        pixels[o + 3] = ALPHA16[total]!
      }
    }
  }
  return pixels
}

const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c >>> 0
}
const crc32 = (bytes: Uint8Array) => {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** RGBA pixels as a PNG file. */
export async function encodePng(pixels: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  const stride = width * 4
  const raw = new Uint8Array(height * (stride + 1))
  for (let row = 0; row < height; row++) raw.set(pixels.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1)
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    for (let k = 0; k < 4; k++) out[4 + k] = type.charCodeAt(k)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
    return out
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header.set([8, 6, 0, 0, 0], 8)
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", await deflate(raw)), chunk("IEND", new Uint8Array())]
  const png = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0
  for (const part of parts) { png.set(part, at); at += part.length }
  return png
}

const base64 = (bytes: Uint8Array) => {
  let binary = ""
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}

/** A picture's limit as a sidekick's image (isProjectImage: 48 KB of data URL). */
const IMAGE_LIMIT = 48 * 1024

/** The look's PNG as a data: URL, 256 pixels on a side (smaller if it wouldn't fit a sidekick's picture). */
export async function facePng(look: SidekickLook, size = 256): Promise<string> {
  for (const side of [size, 192, 128, 96].filter((side) => side <= size)) {
    const url = `data:image/png;base64,${base64(await encodePng(faceRgba(look, side), side, side))}`
    if (url.length <= IMAGE_LIMIT) return url
  }
  throw new Error("This face's picture is too big to save.")
}

/** Bumped when faces are drawn differently, so the agent redraws each sidekick's saved picture once. */
export const FACE_STYLE = 1
