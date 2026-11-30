import { createFileRoute } from "@tanstack/react-router"
import { env } from "cloudflare:workers"
import { sessionUnavailable, viewerOrUnavailable } from "~/server/active-session"
import { proxyModelFile, resolveVoiceModel } from "~/server/voice/models"

/**
 * Authenticated proxy for on-device voice models (Reverb-TTS, Higgs Audio v2 codec, Whisper, and legacy tiny-voca).
 * Supports GET, HEAD, and HTTP Range requests so browser WebGPU safetensors loaders (ruNNtime), browser Whisper ONNX,
 * and iOS/Android ExecuTorch downloads all stream through Dex's origin under strict connect-src 'self' CSP.
 */
async function handle(request: Request, splat: string, head: boolean) {
  const viewer = await viewerOrUnavailable(request, env)
  if (viewer === "unavailable") return sessionUnavailable()
  if (!viewer) return new Response("Unauthorized", { status: 401, headers: { "cache-control": "no-store" } })
  const spec = resolveVoiceModel(splat)
  if (!spec) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } })
  return proxyModelFile(request, spec, head)
}

export const Route = createFileRoute("/api/voice/model/$")({
  server: {
    handlers: {
      GET: ({ request, params }) => handle(request, params._splat ?? "", false),
      HEAD: ({ request, params }) => handle(request, params._splat ?? "", true)
    }
  }
})
