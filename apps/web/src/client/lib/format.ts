/** Each unit: its length in seconds, and how many of it make the next unit (a count that rounds to that says the next one). */
const units = [
  ["minute", 60, 60],
  ["hour", 3_600, 24],
  ["day", 86_400, 30],
  ["month", 2_592_000, 12],
  ["year", 31_536_000, Number.POSITIVE_INFINITY]
] as const

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" })
const relativeCache = new Map<string, string>()

const formatRelative = (count: number, unit: (typeof units)[number][0]): string => {
  if (count <= 120) {
    const key = `${unit}:${count}`
    let hit = relativeCache.get(key)
    if (hit === undefined) {
      hit = relative.format(-count, unit)
      relativeCache.set(key, hit)
    }
    return hit
  }
  return relative.format(-count, unit)
}

/**
 * How long ago a past time was, e.g. "5 min. ago", "yesterday", "last yr.". Rounds within a unit but never says a count
 * that makes the next unit ("60 min.", "24 hr.", "12 mo."): that's "1 hr.", "yesterday", "last yr.". A time ahead of
 * this device's clock (the agent's clock and this one can disagree) is "just now", and a time that isn't one is "".
 */
export const timeAgo = (timestamp: number, now = Date.now()) => {
  const seconds = (now - timestamp) / 1000
  if (Number.isNaN(seconds)) return ""
  if (seconds < 60) return "just now"
  for (let i = 0; i < units.length; i++) {
    const [unit, size, next] = units[i]!
    const count = Math.round(seconds / size)
    if (count < next && Number.isFinite(count)) return formatRelative(count, unit)
  }
  return ""
}

const BYTE_UNITS = ["KB", "MB", "GB", "TB", "PB", "EB"] as const

/** A size for people: "512 B", "1.5 KB", "2.0 GB". Never "1024.0 KB" (that's "1.0 MB"); a size that isn't one is "". */
export const formatBytes = (bytes: number) => {
  if (!Number.isFinite(bytes)) return ""
  const sign = bytes < 0 ? "-" : ""
  const size = Math.abs(bytes)
  if (Math.round(size) < 1024) return `${sign}${Math.round(size)} B`
  let value = size / 1024
  let unit = 0
  while (unit < BYTE_UNITS.length - 1 && Math.round(value * 10) >= 10240) {
    value /= 1024
    unit++
  }
  return `${sign}${value.toFixed(1)} ${BYTE_UNITS[unit]}`
}
