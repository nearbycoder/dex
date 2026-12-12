const hasOwn = Object.prototype.hasOwnProperty

/** Zero-allocation structural equality for plain JSON-serializable values (treats `undefined` object props as absent, matching JSON). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return a !== a && b !== b
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false
    return true
  }
  if (Array.isArray(b)) return false
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  let aCount = 0
  for (const key in ao) {
    if (!hasOwn.call(ao, key) || ao[key] === undefined) continue
    aCount++
    if (!hasOwn.call(bo, key) || !jsonEqual(ao[key], bo[key])) return false
  }
  let bCount = 0
  for (const key in bo) {
    if (hasOwn.call(bo, key) && bo[key] !== undefined && ++bCount > aCount) return false
  }
  return aCount === bCount
}
