// Dex service worker: fast launches and an offline screen. Fingerprinted /assets/* files are cached for good. App
// pages are served from the last copy at once and refreshed in the background (stale-while-revalidate): the page is
// the app's shell, the same for everyone with nothing personal in it, and its scripts are cached, so a launch doesn't
// wait on the network. After a deploy the app notices (client/lib/updates.tsx) and reloads onto the new shell,
// clearing the page cache first. API calls, sign-in, the agent socket, and the VM desktop are never cached.
const CACHE = "dex-static-v2"
const PAGES = "dex-pages-v1"
const VOICE = "dex-voice"
/**
 * Never served from the page cache: the landing page (it sends signed-in visitors on to their chats), sign-in flows,
 * APIs, agent sockets, the VM desktop page, and the offline screen.
 */
const UNCACHED_PAGES = /^\/($|(auth|api|agents|vm-desktop|login|offline)(\/|$))/
const SHELL = ["/offline", "/favicon.svg", "/icon-192.png"]
const SHELL_SET = new Set(SHELL)
const SHELL_KEY = new Request(`${self.location.origin}/_app-shell`)
let staticCachePromise = null
let pagesCachePromise = null
const openStatic = () => (staticCachePromise ??= caches.open(CACHE))
const openPages = () => (pagesCachePromise ??= caches.open(PAGES))
const offlineResponse = () => caches.match("/offline").then((r) => r || Response.error())

/** Each deploy adds new fingerprinted files; keep the most recent ones so the cache doesn't grow forever. */
const MAX_ENTRIES = 400
let assetInserts = 0
let trimming = null
const scheduleTrim = (cache) => {
  assetInserts++
  if (trimming || assetInserts < 20) return Promise.resolve()
  assetInserts = 0
  trimming = (async () => {
    const keys = await cache.keys()
    let extra = keys.length - MAX_ENTRIES
    if (extra <= 0) return
    const removable = []
    for (const key of keys) {
      if (extra <= 0) break
      if (SHELL_SET.has(new URL(key.url).pathname)) continue
      removable.push(key)
      extra--
    }
    if (removable.length) await Promise.all(removable.map((key) => cache.delete(key)))
  })().finally(() => {
    trimming = null
  })
  return trimming
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE && key !== PAGES && key !== VOICE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  )
})

self.addEventListener("fetch", (event) => {
  const { request } = event
  if (request.method !== "GET") return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // Fingerprinted build output never changes under a URL: cache first.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      openStatic().then(async (cache) => {
        const hit = await cache.match(request)
        if (hit) return hit
        const response = await fetch(request)
        if (response.ok) event.waitUntil(cache.put(request, response.clone()).then(() => scheduleTrim(cache)).catch(() => {}))
        return response
      })
    )
    return
  }

  // Unfingerprinted ONNX/VAD models: stale-while-revalidate so model updates still propagate.
  if (url.pathname.startsWith("/models/")) {
    event.respondWith(
      openStatic().then(async (cache) => {
        const hit = await cache.match(request)
        const refresh = fetch(request).then(async (response) => {
          if (response.ok) await cache.put(request, response.clone()).catch(() => {})
          return response
        })
        if (hit) {
          event.waitUntil(refresh.catch(() => {}))
          return hit
        }
        return refresh
      })
    )
    return
  }

  if (request.mode !== "navigate") return
  if (UNCACHED_PAGES.test(url.pathname)) {
    event.respondWith(fetch(request).catch(offlineResponse))
    return
  }
  // App pages all share one identical client-only HTML shell: cache under one canonical key so any new chat URL
  // or push notification tap is an instant 0ms hit without growing dex-pages-v1 unboundedly.
  const refresh = fetch(request).then(async (response) => {
    const type = response.headers.get("content-type") ?? ""
    const cacheable = response.status === 200 && !response.redirected && type.includes("text/html") && !/no-store/.test(response.headers.get("cache-control") ?? "")
    if (cacheable) await (await openPages()).put(SHELL_KEY, response.clone()).catch(() => {})
    return response
  })
  event.respondWith(
    openPages().then(async (pages) => {
      const hit = (await pages.match(SHELL_KEY)) || (await pages.match(new Request(url.origin + url.pathname)))
      if (hit) {
        event.waitUntil(refresh.catch(() => undefined))
        return hit
      }
      return refresh.catch(offlineResponse)
    })
  )
})

// ── Push notifications ────────────────────────────────────────────────────
// The agent sends a JSON payload (see PushPayload in src/shared/notifications.ts). Android and desktop show
// its action buttons; iOS shows none and opens `url` when tapped. The app icon badge counts what's unread.

self.addEventListener("push", (event) => {
  let data
  try {
    data = event.data ? event.data.json() : {}
  } catch {
    data = { body: event.data ? event.data.text() : "" }
  }
  const title = data.title || "Dex"
  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, {
        body: data.body || "",
        tag: data.tag || undefined,
        // A newer update for the same chat replaces the old one, and still alerts.
        renotify: Boolean(data.tag),
        icon: "/icon-192.png",
        badge: "/badge-96.png",
        timestamp: Date.now(),
        actions: Array.isArray(data.actions) ? data.actions.slice(0, 2) : [],
        data: { url: data.url || "/", sessionId: data.sessionId || null, actionUrls: data.actionUrls || {} }
      })
      const shown = await self.registration.getNotifications()
      // The agent's count of unread chats, when it sent one; else what's in the notification list.
      const count = typeof data.badge === "number" ? data.badge : shown.length
      if (self.navigator.setAppBadge) await self.navigator.setAppBadge(count).catch(() => {})
    })()
  )
})

/** Focuses an open Dex window and takes it to `url`, or opens one (same-origin only). */
async function openDex(url) {
  let resolved
  try {
    resolved = new URL(url, self.location.origin)
  } catch {
    resolved = new URL("/", self.location.origin)
  }
  const target = resolved.origin === self.location.origin ? resolved.href : `${self.location.origin}/`
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  const existing = windows.find((client) => new URL(client.url).origin === self.location.origin)
  if (existing) {
    await existing.focus()
    if (existing.url !== target && "navigate" in existing) await existing.navigate(target).catch(() => {})
    return
  }
  await self.clients.openWindow(target)
}

self.addEventListener("notificationclick", (event) => {
  const notification = event.notification
  const { url, sessionId, actionUrls } = notification.data || {}
  notification.close()
  event.waitUntil(
    (async () => {
      if (event.action === "mute" && sessionId) {
        // Quick action that doesn't open Dex; the session cookie authenticates it.
        await fetch("/api/push/action", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "mute", sessionId })
        }).catch(() => {})
      } else {
        await openDex((actionUrls && actionUrls[event.action]) || url || "/")
      }
      const shown = await self.registration.getNotifications()
      if (self.navigator.setAppBadge) await self.navigator.setAppBadge(shown.length).catch(() => {})
    })()
  )
})
