import { Clock, Context, Effect, Layer, Option, Result, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { Keys, verifyHmac } from "./crypto"

export const SESSION_COOKIE = "dex_session"
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30

export class SessionUser extends Schema.Class<SessionUser>("SessionUser")({
  /** Stable id; also the name of this user's DexAgent instance. */
  id: Schema.String,
  login: Schema.String,
  name: Schema.String,
  avatarUrl: Schema.NullOr(Schema.String)
}) {}

const Claims = Schema.Struct({
  user: SessionUser,
  exp: Schema.Number,
  /** Issued at (seconds), so "sign out everywhere" can reject older sessions. Tokens from before it lack it. */
  iat: Schema.optional(Schema.Number)
})
const ClaimsJson = Schema.fromJsonString(Claims)
const decodeClaims = Schema.decodeUnknownOption(ClaimsJson)
const encodeClaims = Schema.encodeSync(ClaimsJson)

export interface VerifiedSession {
  readonly user: SessionUser
  readonly issuedAt: number
}

/** Signed, stateless session tokens: `base64url(claims).signature`. */
export class Sessions extends Context.Service<Sessions, {
  issue(user: SessionUser): Effect.Effect<string>
  /** The user, or none when the token is missing, forged, malformed, or expired. */
  verify(token: string | undefined): Effect.Effect<Option.Option<SessionUser>>
  /** The user and token issue time (seconds) in one decode. */
  verifyWithIssuedAt(token: string | undefined): Effect.Effect<Option.Option<VerifiedSession>>
}>()("dex/server/Sessions") {
  static readonly layer = Layer.effect(
    Sessions,
    Effect.gen(function*() {
      const keys = yield* Keys

      const issue = Effect.fn("Sessions.issue")(function*(user: SessionUser) {
        const now = yield* Clock.currentTimeMillis
        const iat = Math.floor(now / 1000)
        const payload = Base64Url.encode(encodeClaims({ user, exp: iat + SESSION_TTL_SECONDS, iat }))
        const signature = yield* keys.sign(payload)
        return `${payload}.${signature}`
      })

      const verifyWithIssuedAt = Effect.fn("Sessions.verifyWithIssuedAt")(function*(token: string | undefined) {
        const parts = token?.split(".")
        if (!parts || parts.length !== 2) return Option.none<VerifiedSession>()
        const [payload, signature] = parts
        if (!payload || !signature) return Option.none<VerifiedSession>()
        if (!(yield* keys.verify(payload, signature))) return Option.none<VerifiedSession>()
        const json = Base64Url.decodeString(payload)
        if (Result.isFailure(json)) return Option.none<VerifiedSession>()
        const now = yield* Clock.currentTimeMillis
        return decodeClaims(json.success).pipe(
          Option.filter((claims) => claims.exp * 1000 > now),
          Option.map((claims) => ({ user: claims.user, issuedAt: claims.iat ?? claims.exp - SESSION_TTL_SECONDS }))
        )
      })

      const verify = Effect.fn("Sessions.verify")(function*(token: string | undefined) {
        return Option.map(yield* verifyWithIssuedAt(token), (session) => session.user)
      })

      return Sessions.of({ issue, verify, verifyWithIssuedAt })
    })
  )
}

/** When a token (already verified) was issued, in seconds. Older tokens without `iat` are dated from their expiry. */
export const tokenIssuedAt = (token: string): number => {
  const json = Base64Url.decodeString(token.split(".")[0] ?? "")
  if (Result.isFailure(json)) return 0
  return Option.match(decodeClaims(json.success), { onNone: () => 0, onSome: (claims) => claims.iat ?? claims.exp - SESSION_TTL_SECONDS })
}

/** Fast session token verification without entering the Effect runtime (for per-request auth gates). */
export async function verifySessionTokenFast(secret: string, token: string | undefined): Promise<VerifiedSession | null> {
  if (!token || !secret) return null
  const dot = token.indexOf(".")
  if (dot <= 0 || dot === token.length - 1 || token.indexOf(".", dot + 1) !== -1) return null
  const payload = token.slice(0, dot)
  const signature = token.slice(dot + 1)
  if (!(await verifyHmac(secret, payload, signature))) return null
  const json = Base64Url.decodeString(payload)
  if (Result.isFailure(json)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(json.success)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const claims = parsed as { user?: unknown; exp?: unknown; iat?: unknown }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) return null
  if (claims.iat !== undefined && (typeof claims.iat !== "number" || !Number.isFinite(claims.iat))) return null
  const u = claims.user as Record<string, unknown> | null | undefined
  if (
    !u ||
    typeof u !== "object" ||
    typeof u.id !== "string" ||
    typeof u.login !== "string" ||
    typeof u.name !== "string" ||
    (u.avatarUrl !== null && typeof u.avatarUrl !== "string")
  ) {
    return null
  }
  const user = new SessionUser({ id: u.id, login: u.login, name: u.name, avatarUrl: u.avatarUrl })
  return { user, issuedAt: claims.iat ?? claims.exp - SESSION_TTL_SECONDS }
}
