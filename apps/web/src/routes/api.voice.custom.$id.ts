import { createFileRoute } from "@tanstack/react-router"
import { getAgentByName } from "agents"
import { env } from "cloudflare:workers"
import type { DexAgent } from "~/agent/dex-agent"
import { sessionUnavailable, viewerOrUnavailable } from "~/server/active-session"

const noStore = { "cache-control": "no-store" }

/**
 * Serves a user's cloned custom voice (including its compact base64 Higgs codec codes) for Web, iOS, and Android.
 * Signed in via activeViewer (session cookie, works with no Origin from native apps).
 */
export const Route = createFileRoute("/api/voice/custom/$id")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const viewer = await viewerOrUnavailable(request, env)
        if (viewer === "unavailable") return sessionUnavailable()
        if (!viewer) return Response.json({ error: "Sign in again" }, { status: 401, headers: noStore })
        const agent = await getAgentByName(env.DexAgent as unknown as DurableObjectNamespace<DexAgent>, viewer.id)
        try {
          const voice = await agent.getVoice(params.id)
          if (!voice) return Response.json({ error: "Voice not found" }, { status: 404, headers: noStore })
          const etag = `"voice-${voice.id}-${voice.updatedAt}"`
          const headers = { "cache-control": "private, max-age=31536000, immutable", etag }
          const ifNoneMatch = request.headers.get("if-none-match") ?? ""
          if (ifNoneMatch.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag)) {
            return new Response(null, { status: 304, headers })
          }
          return Response.json(voice, { headers })
        } catch (cause) {
          console.error("Custom voice fetch failed:", cause)
          return Response.json({ error: "Voice data isn't available right now." }, { status: 503, headers: { ...noStore, "retry-after": "2" } })
        }
      }
    }
  }
})
