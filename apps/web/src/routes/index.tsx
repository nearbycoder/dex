import { createFileRoute, redirect } from "@tanstack/react-router"
import { Landing } from "~/client/components/landing"
import landingCss from "~/client/components/landing.css?url"
import { getSiteOrigin, getViewer } from "~/server/viewer"

// Kept inline here so TanStack Router code-splits Landing out of the root entry bundle.
const LANDING_THEME_SCRIPT = `(() => {
  let saved;
  try { saved = localStorage.getItem("dex-landing-theme") } catch {}
  const dark = saved === "dark" || (saved !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.landing = "1";
  document.documentElement.dataset.landingTheme = dark ? "dark" : "light";
})()`

const TITLE = "Dex — An AI agent with its own computer"
const DESCRIPTION =
  "An open-source personal AI agent for your Cloudflare account. Choose your model, watch Dex work on a cloud desktop and pick up the same chat on web, iOS or Android."

/** Signed in: straight to your chats. Otherwise, what Dex is. */
export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    const { viewer } = await getViewer()
    if (viewer) throw redirect({ to: "/chat" })
  },
  // Link previews need absolute URLs, and this deployment's origin is the one being shared.
  loader: () => getSiteOrigin(),
  head: ({ loaderData: origin = "" }) => ({
    scripts: [{ children: LANDING_THEME_SCRIPT }],
    links: [
      { rel: "stylesheet", href: landingCss },
      { rel: "preload", href: "/landing/Geist-Variable.woff2", as: "font", type: "font/woff2", crossOrigin: "anonymous" },
      { rel: "preload", href: "/landing/valley-day.webp", as: "image", type: "image/webp", media: "(min-width: 721px) and (prefers-color-scheme: light)" },
      { rel: "preload", href: "/landing/valley-night.webp", as: "image", type: "image/webp", media: "(min-width: 721px) and (prefers-color-scheme: dark)" }
    ],
    meta: [
      { name: "theme-color", content: "#98d2ff" },
      { name: "color-scheme", content: "light dark" },
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { property: "og:site_name", content: "Dex" },
      { property: "og:url", content: `${origin}/` },
      // Made from assets/og.html.
      { property: "og:image", content: `${origin}/landing/og.png?v=valley` },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: "Dex, an open-source AI agent, illustrated by a smiling pixel-art computer above an alpine valley." },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: TITLE },
      { name: "twitter:description", content: DESCRIPTION },
      { name: "twitter:image", content: `${origin}/landing/og.png?v=valley` }
    ]
  }),
  component: Landing
})
