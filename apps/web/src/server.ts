import handler from "@tanstack/react-start/server-entry"
import { routeAgentRequest } from "agents"
import { SESSION_ISSUED_AT_HEADER, sessionUnavailable, viewerSessionOrUnavailable } from "./server/active-session"
import { serveTour, TOUR_PATH } from "./server/tour"
import { handleWorkspacePreview, WORKSPACE_PREVIEW_PATH } from "./server/workspace-preview"
import { handleVmDesktop, VM_DESKTOP_PREFIX } from "./server/vm-desktop"

export { DexAgent } from "./agent/dex-agent"

const sameOrigin = (origin: string, url: URL) => {
  try {
    return new URL(origin).origin === url.origin
  } catch {
    // e.g. `Origin: null` from a sandboxed frame or a file.
    return false
  }
}

/** Agent requests need a current (not revoked) session cookie for the same user the instance belongs to. */
const authorizeAgent = (env: Env, url: URL) => async (request: Request, route: { name: string }) => {
  const origin = request.headers.get("origin")
  if (origin && !sameOrigin(origin, url)) {
    return new Response("Cross-origin agent requests are not allowed", { status: 403 })
  }
  // A 401 tells the apps the session is gone (they sign out); a check that couldn't run is a 503 to retry.
  const checked = await viewerSessionOrUnavailable(request, env)
  if (checked === "unavailable") return sessionUnavailable()
  if (!checked) return new Response("Unauthorized", { status: 401 })
  if (checked.user.id !== route.name) return new Response("Forbidden", { status: 403 })
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return
  // The socket opens a moment after this check: tell the agent which session it was, so it can check again then.
  const headers = new Headers(request.headers)
  headers.delete(SESSION_ISSUED_AT_HEADER)
  if (checked.issuedAt) headers.set(SESSION_ISSUED_AT_HEADER, String(checked.issuedAt))
  return new Request(request, { headers })
}

/**
 * Defense in depth for a page that renders model-written content:
 * - connect-src 'self': even injected script couldn't send chat content anywhere but Dex.
 * - img-src: images only from Dex (and GitHub avatars), so a prompt-injected "image" URL can't leak data.
 * - script-src 'self' 'unsafe-inline': no third-party scripts (TanStack Start inlines its hydration scripts).
 * - frame-src: the VM desktop (Dex's own /vm-desktop/ page, or boat.dev's players) and the YouTube/Vimeo players.
 *   Only /vm-desktop/ may be framed, and only by Dex.
 * - media-src https:: video elsewhere, loaded only when the user taps play.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://avatars.githubusercontent.com https://i.ytimg.com",
  "font-src 'self' data:",
  "connect-src 'self'",
  // Video from other sites only loads after a tap (client/components/media.tsx), never from model output alone.
  "media-src 'self' blob: https:",
  "frame-src 'self' https://boat.dev https://*.boat.dev https://www.youtube-nocookie.com https://player.vimeo.com",
  "worker-src 'self'",
  "manifest-src 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join("; ")

const withSecurityHeaders = (response: Response, url: URL) => {
  // WebSocket upgrades and the like can't be copied.
  if (response.status === 101 || response.webSocket) return response
  const secured = new Response(response.body, response)
  // Responses with their own (stricter) policy keep it, e.g. sandboxed media.
  if (!secured.headers.has("Content-Security-Policy")) secured.headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY)
  secured.headers.set("X-Content-Type-Options", "nosniff")
  // Preserve stricter per-route Referrer-Policy (e.g. `no-referrer` on workspace preview, `same-origin` on VM desktop).
  if (!secured.headers.has("Referrer-Policy")) secured.headers.set("Referrer-Policy", "strict-origin-when-cross-origin")
  // The microphone is Dex's own, for calls with sidekicks; nothing it frames or opens gets it.
  secured.headers.set("Permissions-Policy", "camera=(), microphone=(self), geolocation=()")
  // Pages opened from Dex (links in chats) get no handle back to it, and Dex none to them.
  secured.headers.set("Cross-Origin-Opener-Policy", "same-origin")
  if (url.protocol === "https:") secured.headers.set("Strict-Transport-Security", "max-age=31536000")
  return secured
}

/**
 * With a custom domain (CUSTOM_DOMAIN in .deploy.vars), pages opened at any other address of this Worker (its
 * workers.dev one, or another of the custom domains such as www) move to the main one, so old links and bookmarks land where sign-in works. Only page loads: API clients, MCP
 * connections, and agent sockets on the old address keep working.
 */
const toCustomDomain = (request: Request, url: URL, env: Env) => {
  if (request.method !== "GET" || request.headers.get("sec-fetch-mode") !== "navigate") return undefined
  // A comma-separated list (e.g. "example.com,www.example.com"); the first is the main one.
  const raw = env.CUSTOM_DOMAIN
  if (!raw) return undefined
  const comma = raw.indexOf(",")
  const domain = (comma === -1 ? raw : raw.slice(0, comma)).trim()
  if (!domain || url.hostname === domain || url.hostname === "localhost" || url.hostname === "127.0.0.1") return undefined
  return Response.redirect(`https://${domain}${url.pathname}${url.search}`, 301)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const moved = toCustomDomain(request, url, env)
    if (moved) return moved
    // Agent sockets live at /agents/<class>/<instance>. Other /agents/* paths (the Agents pages, e.g.
    // /agents/pr-reviewer) don't match the SDK's two-segment route and fall through to the app.
    if (url.pathname.startsWith("/agents/")) {
      const authorize = authorizeAgent(env, url)
      const response = await routeAgentRequest(request, env, { onBeforeConnect: authorize, onBeforeRequest: authorize })
      if (response) return withSecurityHeaders(response, url)
    }
    if (url.pathname.startsWith(VM_DESKTOP_PREFIX)) return withSecurityHeaders(await handleVmDesktop(request, env), url)
    if (url.pathname === TOUR_PATH) return withSecurityHeaders(await serveTour(request, env), url)
    if (url.pathname === WORKSPACE_PREVIEW_PATH) return withSecurityHeaders(await handleWorkspacePreview(request, env), url)
    return withSecurityHeaders(await handler.fetch(request), url)
  }
} satisfies ExportedHandler<Env>
