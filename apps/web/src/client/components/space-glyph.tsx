import { Orbit } from "lucide-react"

/** A space's mark: an orbit on violet, the same everywhere a space shows. */
export function SpaceGlyph({ size = 24, className = "" }: { size?: number; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center bg-violet-500/15 text-violet-300 ring-1 ring-violet-500/25 ring-inset ${className}`}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.3) }}
    >
      <Orbit style={{ width: size * 0.58, height: size * 0.58 }} />
    </span>
  )
}
