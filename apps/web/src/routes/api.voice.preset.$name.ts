import { createFileRoute } from "@tanstack/react-router"
import { env } from "cloudflare:workers"
import { sessionUnavailable, viewerOrUnavailable } from "~/server/active-session"
import { proxyModelFile, resolvePresetVoice } from "~/server/voice/models"

/** Authenticated immutable proxy for Reverb-TTS preset voice JSON files (voices/<id>.json). */
async function handle(request: Request, name: string, head: boolean) {
  const viewer = await viewerOrUnavailable(request, env)
  if (viewer === "unavailable") return sessionUnavailable()
  if (!viewer) return new Response("Unauthorized", { status: 401, headers: { "cache-control": "no-store" } })
  const spec = resolvePresetVoice(name)
  if (!spec) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } })
  return proxyModelFile(request, spec, head)
}

export const Route = createFileRoute("/api/voice/preset/$name")({
  server: {
    handlers: {
      GET: ({ request, params }) => handle(request, params.name, false),
      HEAD: ({ request, params }) => handle(request, params.name, true)
    }
  }
})
