import { createFileRoute } from "@tanstack/react-router"
import { env } from "cloudflare:workers"
import { readBoundedText, sessionUnavailable, viewerOrUnavailable } from "~/server/active-session"
import { prepareReverbText } from "~/server/voice/models"
import { isReverbLanguage, MAX_SPOKEN_CHARS, type ReverbLanguage } from "~/shared/voice"

const noStore = { "cache-control": "no-store" }
const MAX_BODY_BYTES = MAX_SPOKEN_CHARS * 4 + 1024

/**
 * Normalizes written text into spoken form for Reverb-TTS using Verbalis (numbers, dates, currency, symbols,
 * abbreviations). Used by native apps (or any client) alongside local Verbalis normalization.
 */
export const Route = createFileRoute("/api/voice/prepare")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const origin = request.headers.get("origin")
        if (origin && origin !== new URL(request.url).origin) {
          return Response.json({ error: "Cross-origin requests are not allowed" }, { status: 403, headers: noStore })
        }
        const viewer = await viewerOrUnavailable(request, env)
        if (viewer === "unavailable") return sessionUnavailable()
        if (!viewer) return Response.json({ error: "Sign in again" }, { status: 401, headers: noStore })
        const raw = await readBoundedText(request, MAX_BODY_BYTES)
        if (raw === "too-large") return Response.json({ error: `At most ${MAX_SPOKEN_CHARS} characters at a time` }, { status: 413, headers: noStore })
        let body: { text?: unknown; language?: unknown } | null = null
        try {
          body = JSON.parse(raw) as { text?: unknown; language?: unknown } | null
        } catch {
          body = null
        }
        const text = typeof body?.text === "string" ? body.text : ""
        const language: ReverbLanguage = typeof body?.language === "string" && isReverbLanguage(body.language) ? body.language : "en"
        if (!text.trim()) return Response.json({ text: "", language }, { headers: noStore })
        if (text.length > MAX_SPOKEN_CHARS) return Response.json({ error: `At most ${MAX_SPOKEN_CHARS} characters at a time` }, { status: 413, headers: noStore })
        try {
          return Response.json({ text: prepareReverbText(text, language), language }, { headers: noStore })
        } catch (cause) {
          console.error("Verbalis prepare failed:", cause)
          return Response.json({ text, language }, { headers: noStore })
        }
      }
    }
  }
})
