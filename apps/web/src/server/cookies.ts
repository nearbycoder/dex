export const readCookie = (header: string | null, name: string): string | undefined => {
  if (!header) return undefined
  let start = 0
  const len = header.length
  while (start < len) {
    let end = header.indexOf(";", start)
    if (end === -1) end = len
    const eq = header.indexOf("=", start)
    if (eq !== -1 && eq < end) {
      let keyStart = start
      while (keyStart < eq && header.charCodeAt(keyStart) <= 32) keyStart++
      let keyEnd = eq
      while (keyEnd > keyStart && header.charCodeAt(keyEnd - 1) <= 32) keyEnd--
      if (keyEnd - keyStart === name.length && header.slice(keyStart, keyEnd) === name) {
        const raw = header.slice(eq + 1, end).trim()
        if (!raw.includes("%")) return raw
        try {
          return decodeURIComponent(raw)
        } catch {
          return undefined
        }
      }
    }
    start = end + 1
  }
  return undefined
}

export interface CookieOptions {
  readonly maxAge?: number
  readonly secure: boolean
}

export const serializeCookie = (name: string, value: string, { maxAge, secure }: CookieOptions) =>
  [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    secure ? "Secure" : undefined,
    maxAge === undefined ? undefined : `Max-Age=${maxAge}`
  ]
    .filter(Boolean)
    .join("; ")

export const clearCookie = (name: string, secure: boolean) => serializeCookie(name, "", { maxAge: 0, secure })

export const isSecureRequest = (request: Request) => request.url.startsWith("https://")
