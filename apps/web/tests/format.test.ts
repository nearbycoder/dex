// The client's formatting helpers (src/client/lib/format.ts) and the usage page's dollars. Each output read back as a
// number must be close to the input, grow with it across unit boundaries, and never say a count that is the next
// unit's ("60 min.", "24 hr.", "1024.0 KB"), NaN or Infinity. Run with `npm run test:unit`.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { gen, property } from "@anomaly/tear/pbt"
import { propTest } from "@anomaly/tear/pbt/node"
import { transformSync } from "esbuild"
import { formatBytes, timeAgo } from "../src/client/lib/format.ts"

// The usage page's `usd`, evaluated from its source as Android's golden generator does (the page is JSX).
const usd = (() => {
  const source = readFileSync(new URL("../src/routes/_app.usage.tsx", import.meta.url), "utf8")
  const declaration = /^const usd = .*(?:\n[ \t].*)*/m.exec(source)
  assert.ok(declaration, "no `const usd` in _app.usage.tsx")
  return new Function(`${transformSync(declaration[0], { loader: "ts" }).code}\nreturn usd`)() as (value: number) => string
})()

const NOW = 1_800_000_000_000
const MINUTE = 60
const HOUR = 3_600
const DAY = 86_400
const MONTH = 2_592_000
const YEAR = 31_536_000

/** A timeAgo text read back as seconds ago, and the unit it counts in. */
function ago(text: string): { seconds: number; unit: number } {
  if (text === "just now") return { seconds: 0, unit: MINUTE }
  const named: Record<string, [number, number]> = { yesterday: [DAY, DAY], "last mo.": [MONTH, MONTH], "last yr.": [YEAR, YEAR] }
  if (named[text]) return { seconds: named[text][0], unit: named[text][1] }
  const match = /^(\d[\d,]*) (min\.|hr\.|days|mo\.|yr\.) ago$/.exec(text)
  assert.ok(match, `timeAgo said ${JSON.stringify(text)}`)
  const unit = { "min.": MINUTE, "hr.": HOUR, days: DAY, "mo.": MONTH, "yr.": YEAR }[match[2]!]!
  return { seconds: Number(match[1]!.replaceAll(",", "")) * unit, unit }
}

/**
 * Seconds ago, mostly near boundaries: within a unit of the count that makes the next unit (59 to 61 minutes, 23 to 25
 * hours, 29 to 31 days, 11 to 13 months, in tenths), near a count of any unit and its rounding points, and around now.
 */
const elapsed = gen.oneOf(
  gen.tuple(gen.constantFrom([MINUTE, 60], [HOUR, 24], [DAY, 30], [MONTH, 12]), gen.int({ min: -10, max: 10 })).map(
    ([[unit, next], tenths]) => Math.round(unit * (next! + tenths / 10)),
  ),
  gen.tuple(gen.constantFrom(MINUTE, HOUR, DAY, MONTH, YEAR), gen.int({ min: 0, max: 62 }), gen.int({ min: -50, max: 50 })).map(
    ([unit, count, percent]) => Math.round(unit * count + (unit * percent) / 100),
  ),
  gen.int({ min: -300, max: 300 }),
  gen.int({ min: 0, max: 100 * YEAR }),
)

propTest(
  "timeAgo: reads within half a unit of the time, never as the next unit's count, NaN or Infinity",
  property(elapsed, (seconds, cx) => {
    const text = timeAgo(NOW - seconds * 1000, NOW)
    cx.collect(text.replace(/^\d[\d,]* /, "N "))
    assert.doesNotMatch(text, /NaN|Infinity/)
    assert.doesNotMatch(text, /\b60 min\.|\b24 hr\.|\b30 days\b|\b12 mo\./, `${seconds} s ago reads ${JSON.stringify(text)}`)
    if (seconds < MINUTE) return assert.equal(text, "just now", `${seconds} s ago (ahead of this clock when negative)`)
    const read = ago(text)
    assert.ok(Math.abs(read.seconds - seconds) <= read.unit / 2, `${seconds} s ago reads ${JSON.stringify(text)}`)
  }),
)

propTest(
  "timeAgo: a longer time ago never reads as less",
  property(elapsed, elapsed, (a, b) => {
    const [sooner, later] = a <= b ? [a, b] : [b, a]
    const [x, y] = [timeAgo(NOW - sooner * 1000, NOW), timeAgo(NOW - later * 1000, NOW)]
    assert.ok(ago(x).seconds <= ago(y).seconds, `${sooner} s ago reads ${JSON.stringify(x)} but ${later} s ago reads ${JSON.stringify(y)}`)
  }),
)

const BYTE_UNITS = ["KB", "MB", "GB", "TB", "PB", "EB"]

/** A formatBytes text read back as bytes, and half its last digit (how far rounding may move it). */
function bytesOf(text: string): { bytes: number; slack: number } {
  const plain = /^(\d+) B$/.exec(text)
  if (plain) {
    assert.ok(Number(plain[1]) < 1024, `${JSON.stringify(text)} should be in KB`)
    return { bytes: Number(plain[1]), slack: 0.5 }
  }
  const match = /^(\d+\.\d) ([KMGTPE]B)$/.exec(text)
  assert.ok(match, `formatBytes said ${JSON.stringify(text)}`)
  const value = Number(match[1])
  assert.ok(value >= 1 && value < 1024, `${JSON.stringify(text)} should be in the next unit`)
  const scale = 1024 ** (BYTE_UNITS.indexOf(match[2]!) + 1)
  return { bytes: value * scale, slack: 0.05 * scale }
}

/** Sizes in bytes, often right at a unit's edge: 1020 to 1025 of the unit below (where "1023.9" turns into "1.0"). */
const bytes = gen.oneOf(
  gen.int({ min: 0, max: 3_000 }),
  gen.tuple(gen.int({ min: 1, max: 6 }), gen.int({ min: 1_020, max: 1_024 }), gen.int({ min: 0, max: 99 })).map(
    ([power, whole, hundredths]) => Math.round(1024 ** (power - 1) * (whole + hundredths / 100)),
  ),
  gen.int({ min: 0, max: Number.MAX_SAFE_INTEGER }),
)

propTest(
  "formatBytes: reads within its last digit of the size, never as 1024 of a unit, NaN or Infinity",
  property(bytes, (size, cx) => {
    const text = formatBytes(size)
    cx.collect(text.split(" ")[1] ?? text)
    assert.doesNotMatch(text, /NaN|Infinity|1024\.0/)
    const read = bytesOf(text)
    assert.ok(Math.abs(read.bytes - size) <= read.slack * (1 + 1e-9), `${size} bytes reads ${JSON.stringify(text)}`)
  }),
)

propTest(
  "formatBytes: a bigger size never reads as smaller; below zero it's the same with a sign; nothing for a non-number",
  property(bytes, bytes, (a, b) => {
    const [small, big] = a <= b ? [a, b] : [b, a]
    assert.ok(bytesOf(formatBytes(small)).bytes <= bytesOf(formatBytes(big)).bytes, `${small}: ${formatBytes(small)}, ${big}: ${formatBytes(big)}`)
    if (big > 0) assert.equal(formatBytes(-big), `-${formatBytes(big)}`)
    for (const weird of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) assert.equal(formatBytes(weird), "")
  }),
)

/** A usd text read back as dollars ("<$0.01" as half a cent). */
function dollars(text: string): number {
  if (text.startsWith("-")) return -dollars(text.slice(1))
  if (text === "<$0.01") return 0.005
  const match = /^\$(\d[\d,]*(?:\.\d\d)?)$/.exec(text)
  assert.ok(match, `usd said ${JSON.stringify(text)}`)
  return Number(match[1]!.replaceAll(",", ""))
}

const amounts = gen.oneOf(
  gen.int({ min: -20_000, max: 20_000 }).map((cents) => cents / 100),
  gen.constantFrom(0, 0.001, 0.0049, 0.005, 0.0099, 0.01, 99.99, 99.994, 99.995, 99.996, 100, 100.5, -0.001, -99.996),
  gen.int({ min: -1_000_000_000, max: 1_000_000_000 }).map((tenths) => tenths / 1000),
)

propTest(
  "usd: below zero keeps its sign (never '<$0.01'), a bigger amount never reads as less, never NaN",
  property(amounts, amounts, (a, b, cx) => {
    const [less, more] = a <= b ? [a, b] : [b, a]
    const [x, y] = [usd(less), usd(more)]
    cx.collect(less < 0 ? "negative" : "not negative")
    assert.doesNotMatch(x + y, /NaN|Infinity/)
    if (less < 0) assert.equal(x, `-${usd(-less)}`, `${less} reads ${JSON.stringify(x)}`)
    assert.ok(dollars(x) <= dollars(y), `${less} reads ${JSON.stringify(x)} but ${more} reads ${JSON.stringify(y)}`)
    assert.ok(Math.abs(dollars(x) - less) <= (Math.abs(less) < 99.995 ? 0.005 : 0.5) + 1e-9, `${less} reads ${JSON.stringify(x)}`)
    assert.equal(usd(Number.NaN), "—")
  }),
)
