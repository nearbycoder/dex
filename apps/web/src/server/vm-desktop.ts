import { getAgentByName } from "agents"
import type { DexAgent } from "~/agent/dex-agent"
import type { DesktopUpstream } from "~/agent/vm"
import { activeViewer } from "./active-session"

/**
 * The VM desktop over Selkies, framed by the Machine page at /vm-desktop/<vm key>/. The page and its client come
 * from Dex (the client is in public/assets/selkies, cached like the app's own files); the stream itself, the one
 * WebSocket at api/websockets, is relayed to the VM. The Worker adds what the VM asks for (boat's port cookie and
 * Selkies' password), so neither reaches the browser, and Safari, which won't send boat's cookie from inside Dex,
 * works too. Same origin, so it's covered by Dex's own sign-in.
 */

export const VM_DESKTOP_PREFIX = "/vm-desktop/"

/**
 * `?view=watch` (the chat's floating preview, which is watch-only): no Selkies touch controls, i.e. its sidebar
 * tab, on-screen keyboard button, and touch gamepad. The Machine page keeps them for taking control.
 */
const WATCH_ONLY = `<style>.toggle-handle,.virtual-keyboard-button,#touch-gamepad-host{display:none!important}</style>`

/** Selkies' own index.html, pointed at the copy of its client that ships with Dex. */
const PAGE_HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Desktop</title>
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<script type="module" crossorigin src="/assets/selkies/index-CPWh3fQ6.js"></script>
<link rel="stylesheet" crossorigin href="/assets/selkies/index-D97fjY6g.css">`
const PAGE_TAIL = `
</head><body><div id="app"></div><div id="root"></div><div id="touch-gamepad-host"></div></body></html>`
const PAGE_FULL = `${PAGE_HEAD}${PAGE_TAIL}`
const PAGE_WATCH_ONLY = `${PAGE_HEAD}${WATCH_ONLY}${PAGE_TAIL}`

/**
 * The client decodes video in workers it makes from blob: and data: URLs and reaches back only to this origin.
 * Framed only by Dex.
 */
const pagePolicy = (url: URL) =>
  [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: data:",
    "worker-src 'self' blob: data:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${url.protocol === "https:" ? `wss://${url.host}` : `ws://${url.host} wss://${url.host}`}`,
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'"
  ].join("; ")

/**
 * What may reach the VM: the stream (a WebSocket) and the Selkies sidebar's few endpoints. Anything else is refused,
 * so a VM can't serve pages of its own under Dex's origin.
 */
const RELAYED = /^api\/(websockets|status|switch|upload|files(\/.*)?|print(\/.*)?)$/
const UNSAFE_PATH = /%2e|%2f|%5c|%00|\\/i

/**
 * Whatever the VM answers (outside the stream) is inert on Dex's origin: the VM runs whatever the agent runs, and a
 * prompt-injected agent could replace Selkies with its own server. No scripts, no framing, no sniffing; files are
 * downloads. Only safe entity headers are copied from the upstream response, preventing headers like
 * Clear-Site-Data, WWW-Authenticate, Set-Cookie, NEL, or Report-To from affecting Dex's origin.
 */
const INERT = {
  "content-security-policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "no-store"
}
const UPSTREAM_ALLOWED = ["content-type", "content-length", "content-disposition", "etag", "last-modified", "accept-ranges", "content-range", "vary"]

/** Headers the browser sent that must not go to the VM: Dex's own cookie and anything naming Dex's host or client IP. */
const DROPPED = [
  "cookie", "authorization", "host", "origin", "referer",
  "cf-connecting-ip", "cf-ray", "cf-ipcountry", "cf-visitor", "true-client-ip",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
  "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user"
]

const agentFor = (env: Env, userId: string) => getAgentByName(env.DexAgent as unknown as DurableObjectNamespace<DexAgent>, userId)

export async function handleVmDesktop(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const [rawKey, ...rest] = url.pathname.slice(VM_DESKTOP_PREFIX.length).split("/")
  let key: string
  try {
    key = decodeURIComponent(rawKey ?? "")
  } catch {
    return new Response("Bad request", { status: 400 })
  }
  if (!key || key.length > 128) return new Response("Not found", { status: 404 })
  // /vm-desktop/<key> → /vm-desktop/<key>/, so the client's relative paths resolve under it.
  if (rest.length === 0) return Response.redirect(`${url.origin}${VM_DESKTOP_PREFIX}${rawKey}/${url.search}`, 302)

  const origin = request.headers.get("origin")
  if (origin && origin !== url.origin) return new Response("Cross-origin requests are not allowed", { status: 403 })
  const viewer = await activeViewer(request, env)
  if (!viewer) return new Response("Unauthorized", { status: 401 })

  const path = rest.join("/")
  if (path === "" || path === "index.html") {
    return new Response(url.searchParams.get("view") === "watch" ? PAGE_WATCH_ONLY : PAGE_FULL, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": pagePolicy(url),
        "x-content-type-options": "nosniff",
        "referrer-policy": "same-origin"
      }
    })
  }

  const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket"
  if (UNSAFE_PATH.test(path) || rest.some((seg) => seg === "." || seg === "..") || !RELAYED.test(path) || (path === "api/websockets") !== upgrade) {
    return new Response("Not found", { status: 404 })
  }

  const agent = await agentFor(env, viewer.id)
  const relay = async (upstream: DesktopUpstream) => {
    const target = new URL(`/${path}${url.search}`, upstream.origin)
    if (target.origin !== upstream.origin) return new Response("Not found", { status: 404 })
    const headers = new Headers(request.headers)
    for (const name of DROPPED) headers.delete(name)
    for (const [name, value] of Object.entries(upstream.headers)) headers.set(name, value)
    headers.set("origin", upstream.origin)
    return fetch(target, { method: request.method, headers, body: request.body, redirect: "manual" })
  }

  try {
    let upstream = await agent.vmDesktopUpstream(key)
    if (!upstream) return new Response("The VM isn't running", { status: 503 })
    let response = await relay(upstream)
    // Selkies stopped answering, or boat's cookie lapsed: set up again once. (A request body can't be sent twice.)
    const retryStatus = response.status
    if ((retryStatus === 401 || retryStatus === 403 || retryStatus === 502 || retryStatus === 503) && !request.body) {
      void response.body?.cancel()
      upstream = await agent.vmDesktopUpstream(key, true)
      if (!upstream) return new Response("The VM isn't running", { status: 503 })
      response = await relay(upstream)
    }
    if (response.status === 101 || response.webSocket) {
      if (!upgrade || !response.webSocket) {
        void response.body?.cancel()
        return new Response("Not found", { status: 404 })
      }
      // The VM's handshake headers stay behind like any other response's: a Set-Cookie on the 101 would land on
      // Dex's origin. Only the subprotocol the browser asked for goes through.
      const protocol = response.headers.get("sec-websocket-protocol")
      return new Response(null, { status: 101, webSocket: response.webSocket, headers: protocol ? { "sec-websocket-protocol": protocol } : {} })
    }
    // No redirects from the VM: they'd make Dex's origin bounce you anywhere.
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel()
      return new Response("The desktop stream sent a redirect", { status: 502 })
    }
    const headers = new Headers(INERT)
    for (const name of UPSTREAM_ALLOWED) {
      const value = response.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    if (path.startsWith("api/files") || path.startsWith("api/print")) headers.set("content-disposition", "attachment")
    return new Response(response.body, { status: response.status, headers })
  } catch (error) {
    // e.g. the agent is still on the build from before this deploy, which has no vmDesktopUpstream yet.
    console.error("VM desktop relay failed:", error instanceof Error ? error.message : String(error))
    return new Response("The desktop stream isn't available right now. Try again in a moment.", { status: 503 })
  }
}
