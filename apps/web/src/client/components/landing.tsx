import { ArrowRight, ArrowUpRight, Blocks, ChevronDown, Coffee, Menu, MessagesSquare, Monitor, Moon, Play, Plus, SlidersHorizontal, Sun, X } from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { skeletonPreview } from "~/client/lib/skeleton-preview"
import { LandingDemo } from "./landing-demo"
import { LandingSkeleton } from "./skeleton"
import { GitHubMark } from "./github-mark"

const REPO = "https://github.com/nearbycoder/dex"
const TOUR = "/tour.mp4?v=launch"
const CHAPTERS = [
  "Introduction", "Chat & files", "Models", "Cloud computers", "Machines", "Code review", "Projects & agents",
  "Spaces", "Sidekicks & voice", "Skills", "MCP servers", "Workspace", "Queue & inbox", "Schedules & access",
  "Secrets & VPNs", "Usage", "Media & notifications", "Mobile", "Deploy Dex"
]
// The film opens with a five-second title, then each demo lasts ten seconds.
const startAt = (chapter: number) => chapter === 0 ? 0 : chapter * 10 - 5
const timestamp = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
type Watch = (chapter?: number) => void

const THEME_KEY = "dex-landing-theme"
const DARK_QUERY = "(prefers-color-scheme: dark)"

// Apply the saved choice before first paint, without changing the app's own dark theme.
export const landingThemeScript = `(() => {
  let saved;
  try { saved = localStorage.getItem("${THEME_KEY}") } catch {}
  const dark = saved === "dark" || (saved !== "light" && matchMedia("${DARK_QUERY}").matches);
  document.documentElement.dataset.landingTheme = dark ? "dark" : "light";
})()`

function ThemeSwitch() {
  const [dark, setDark] = useState(false)

  function apply(isDark: boolean) {
    document.documentElement.dataset.landingTheme = isDark ? "dark" : "light"
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
    if (meta) meta.content = getComputedStyle(document.documentElement).getPropertyValue("--sky").trim()
    setDark(isDark)
  }

  useLayoutEffect(() => {
    const system = matchMedia(DARK_QUERY)
    const sync = () => {
      let saved
      try { saved = localStorage.getItem(THEME_KEY) } catch { /* Storage may be disabled. */ }
      apply(saved === "dark" || (saved !== "light" && system.matches))
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_KEY || event.key === null) sync()
    }
    sync()
    system.addEventListener("change", sync)
    window.addEventListener("storage", onStorage)
    return () => {
      system.removeEventListener("change", sync)
      window.removeEventListener("storage", onStorage)
    }
  }, [])

  return (
    <button type="button" className="theme-switch" aria-label="Dark mode" aria-pressed={dark}
      title={dark ? "Switch to light mode" : "Switch to dark mode"} onClick={() => {
        apply(!dark)
        try { localStorage.setItem(THEME_KEY, dark ? "light" : "dark") } catch { /* Keep the change for this page. */ }
      }}>
      <Sun size={20} /><Moon size={19} />
    </button>
  )
}

function Brand() {
  return (
    <a className="dex-brand" href="#top" aria-label="Dex home">
      <img src="/favicon.svg" alt="" width={38} height={38} />Dex
    </a>
  )
}

function Navigation() {
  const [open, setOpen] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const nav = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (!nav.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener("pointerdown", dismiss)
    return () => document.removeEventListener("pointerdown", dismiss)
  }, [open])

  return (
    <header ref={nav} className="dex-nav" onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }} onKeyDown={(event) => {
      if (open && event.key === "Escape") {
        setOpen(false)
        toggle.current?.focus()
      }
    }}>
      <nav className="wrap" aria-label="Main">
        <Brand />
        <div id="dex-links" data-open={open} onClick={() => setOpen(false)}>
          <a href="#demo">Demo</a>
          <a href="#features">Features</a>
          <a href="#apps">Mobile apps</a>
          <a href="#security">FAQ</a>
          <a href={`${REPO}#readme`}>Docs <ArrowUpRight size={15} /></a>
        </div>
        <div className="nav-actions">
          <ThemeSwitch />
          <a href={REPO} className="source-link" aria-label="Dex on GitHub"><GitHubMark className="size-5" /><span>GitHub</span></a>
          <a href="/login" className="sign-in">Sign in <ArrowRight size={16} /></a>
          <button type="button" className="menu-toggle" aria-label={open ? "Close menu" : "Open menu"} ref={toggle} aria-expanded={open}
            aria-controls="dex-links" onClick={() => {
              setOpen(!open)
              if (!open) requestAnimationFrame(() => nav.current?.querySelector<HTMLAnchorElement>("#dex-links a")?.focus())
            }}>{open ? <X /> : <Menu />}</button>
        </div>
      </nav>
    </header>
  )
}

function Deploy() {
  return <a className="action deploy" href={`${REPO}#deploy`}>Deploy Dex <ArrowUpRight size={19} /></a>
}

function Hero({ watch }: { watch: Watch }) {
  return (
    <section className="intro" aria-labelledby="dex-intro">
      <div className="mascot" aria-hidden="true">
        <img src="/landing/dex.svg" alt="" width={84} height={71} />
        <i /><i /><i />
      </div>
      <h1 id="dex-intro" className="intro-title">An AI agent with<br />its own computer.</h1>
      <p className="intro-copy">Dex browses the web, writes code, and runs tasks for you. <span>It’s open source and self-hosted on Cloudflare.</span></p>
      <div className="actions">
        <Deploy />
        <a className="action watch" href={TOUR} aria-haspopup="dialog" onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          watch()
        }}><Play size={16} fill="currentColor" /> Watch tour <span>3:00</span></a>
      </div>
    </section>
  )
}

const MODELS = [
  ["openai", "OpenAI"], ["anthropic", "Claude"], ["google", "Gemini"],
  ["deepseek", "DeepSeek"], ["xai", "Grok"], ["qwen", "Qwen"]
]

function Models() {
  return (
    <section className="model-row wrap" aria-label="Supported model families">
      <p>Works with your favorite models</p>
      <ul>{MODELS.map(([logo, name]) =>
        <li key={logo}><img src={`/models/${logo}.svg`} width={28} height={28} loading="lazy" decoding="async" alt="" />{name}</li>
      )}</ul>
    </section>
  )
}

const GROUPS = [
  {
    name: "Chat & voice", icon: MessagesSquare,
    clips: [
      [1, "Turn a CSV into an interactive chart and explore the numbers in chat."],
      [2, "Switch models and choose how much time they spend thinking."],
      [8, "Give a sidekick a voice, a role and a memory. Call it from a chat."],
      [16, "Play media in a reply and choose which updates reach your phone."]
    ]
  },
  {
    name: "Computers & code", icon: Monitor,
    clips: [
      [3, "Watch Dex test a site in a live browser. Take control whenever you want."],
      [4, "Start more computers in parallel or resume a saved disk."],
      [5, "Inspect files and review the changes Dex made, line by line."],
      [6, "Connect a GitHub repository and assign a reviewer to your project."]
    ]
  },
  {
    name: "Tools & teamwork", icon: Blocks,
    clips: [
      [7, "Give a coordinator one goal and follow several chats working on it."],
      [9, "Save a workflow as a skill and call it with a slash command."],
      [10, "Connect local or remote tools and decide when Dex needs approval."],
      [11, "Edit shared files, preview Markdown and keep notes across chats."]
    ]
  },
  {
    name: "Automation & access", icon: SlidersHorizontal,
    clips: [
      [12, "Queue a follow-up, steer a running task or snooze a busy chat."],
      [13, "Schedule a weekday briefing and review pending approvals."],
      [14, "Save keys by name and choose a VPN for the cloud computer."],
      [15, "Track tokens, machine hours and spending across providers."]
    ]
  }
] as const

function Features({ watch }: { watch: Watch }) {
  const [group, setGroup] = useState(0)
  const current = GROUPS[group]!
  return (
    <section id="features" className="wrap">
      <div>
        <h2>Inside Dex</h2>
        <p>Pick a chapter to see how it works.</p>
        <div className="groups" role="group" aria-label="Feature categories">
          {GROUPS.map(({ name, icon: Icon }, i) =>
            <button key={name} type="button" aria-pressed={i === group} aria-controls="dex-chapters" onClick={() => setGroup(i)}>
              <Icon size={19} /> {name} <ArrowRight size={18} />
            </button>
          )}
        </div>
      </div>
      <div id="dex-chapters">
        <ul key={current.name} aria-label={current.name}>
          {current.clips.map(([chapter, body]) =>
            <li key={chapter}>
              <button type="button" onClick={() => watch(chapter)} aria-haspopup="dialog">
                <span className="thumb">
                  <img src={`/landing/chapters/${chapter}.webp`} alt="" width={320} height={180} loading="lazy" decoding="async" />
                  <Play size={22} fill="currentColor" />
                </span>
                <span className="chapter-copy"><strong>{CHAPTERS[chapter]}</strong>{body}</span>
                <span className="chapter-time"><Play size={12} fill="currentColor" />{timestamp(startAt(chapter))}</span>
              </button>
            </li>
          )}
        </ul>
      </div>
    </section>
  )
}

function Apps({ watch }: { watch: Watch }) {
  return (
    <section id="apps" className="wrap">
      <div className="mobile-copy">
        <h2>Take Dex <br />with you.</h2>
        <p>Start a task on the web and get a ping when it’s ready. Pick up the same chat on your phone or tablet, even while your computer sleeps.</p>
        <button type="button" className="action deploy" onClick={() => watch(17)}><Play size={15} fill="currentColor" /> Watch mobile demo</button>
        <div className="platforms">
          <a href={`${REPO}/tree/main/apps/ios`}>iPhone & iPad <ArrowUpRight size={16} /></a>
          <a href={`${REPO}/tree/main/apps/android`}>Android <ArrowUpRight size={16} /></a>
        </div>
      </div>
      <button className="phones" type="button" onClick={() => watch(17)} aria-label="Watch the mobile app chapter">
        <img src="/landing/ios-chat.webp" alt="A confirmation card in the iPhone app" width={786} height={1704} loading="lazy" decoding="async" />
        <img src="/landing/android-chat.webp" alt="A chart in the Android app" width={786} height={1704} loading="lazy" decoding="async" />
      </button>
    </section>
  )
}

const QUESTIONS = [
  ["Where does Dex run?", "You deploy Dex to your Cloudflare account. Each user gets a separate agent in a Durable Object. Tasks that need a computer use boat.dev. Ordinary questions can run without starting a machine."],
  ["Which models can I use?", "Connect ChatGPT, ClinePass, OpenCode Go, Command Code or OpenRouter in Settings. Pick a model and thinking level per chat. The menu shows which models can see images and flags providers that may train on your prompts."],
  ["Who can access my deployment?", "You choose which GitHub accounts can sign in. You can also set an owner password and sign out every device at once. Give external agents scoped, expiring MCP tokens and review their activity in Access & API."],
  ["What needs my approval?", "Dex can browse, run commands and edit files while it works. When a chat asks to change settings, install skills, set up recurring schedules or delete chats, Dex shows a confirmation first. You can also require approval for MCP tools."],
  ["How does Dex handle secrets?", "Dex stores saved keys encrypted and gives machines environment variables to use in commands. Password fields in chat forms keep values out of the transcript. You can route a machine’s browser through a saved WireGuard VPN."],
  ["What does it cost?", "The code is free under the MIT license. You pay your providers for the services you use, including Cloudflare, model access and optional cloud machines. Idle machines stop automatically and keep their disks."]
]

function Security() {
  return (
    <section id="security" className="wrap">
      <h2>Common questions</h2>
      <div>
        {QUESTIONS.map(([q, a]) => (
          <details key={q}>
            <summary>{q}<Plus size={20} /></summary>
            <p>{a}</p>
          </details>
        ))}
      </div>
      <a href={`${REPO}#security`}>Read the security guide <ArrowUpRight size={16} /></a>
    </section>
  )
}

function Footer() {
  return (
    <footer>
      <div className="closing">
        <h2>Run your own Dex.</h2>
        <p>Choose your model. Host it on Cloudflare.</p>
        <div className="actions">
          <Deploy />
          <a className="action watch" href={REPO}><GitHubMark className="size-5" /> GitHub</a>
        </div>
      </div>
      <div className="wrap foot-links">
        <Brand />
        <a href="/login">Sign in</a>
        <a href={`${REPO}#readme`}>Docs</a>
        <a href={`${REPO}/blob/main/LICENSE`}>MIT License</a>
        <a href="https://buymeacoffee.com/nearbycoder"><Coffee size={16} /> Buy me a coffee</a>
      </div>
    </footer>
  )
}

function Tour({ chapter, close }: { chapter: number; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [current, setCurrent] = useState(chapter)
  const [error, setError] = useState(false)
  const play = (index: number) => {
    const player = video.current!
    player.currentTime = startAt(index)
    void player.play().catch(() => {
      // Autoplay may be blocked. Leave the native play button available.
    })
  }

  // Close while the dialog is still in the document so the browser restores focus to its opener.
  useLayoutEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    play(chapter)
    return () => modal.close()
  }, [chapter])

  return (
    <dialog className="film" aria-label="Dex product tour" ref={dialog} onCancel={close} onClick={(e) => {
      if (e.target === e.currentTarget) close()
    }}>
      <div>
        <div className="film-bar">
          <label>
            <span className="sr-only">Jump to chapter</span>
            <select value={current} onChange={(e) => play(Number(e.target.value))}>
              {CHAPTERS.map((title, i) => <option key={title} value={i}>{timestamp(startAt(i))}　{title}</option>)}
            </select>
            <ChevronDown size={16} />
          </label>
          <button type="button" aria-label="Close tour" onClick={close}><X size={20} /></button>
        </div>
        <video ref={video} controls playsInline width={1440} height={900} poster="/landing/tour-poster.webp?v=launch"
          src={TOUR} aria-label="A tour of Dex using a sample workspace"
          onTimeUpdate={(e) => setCurrent(Math.min(CHAPTERS.length - 1, Math.floor((e.currentTarget.currentTime + 5) / 10)))}
          onError={() => setError(true)}>
          <track kind="captions" srcLang="en" label="English" src="/landing/tour.vtt" />
        </video>
        {error && <p>Couldn’t load the video. <a href={`${REPO}/blob/main/docs/media/dex-promo.mp4`}>Watch on GitHub</a></p>}
      </div>
    </dialog>
  )
}

/** Only the public homepage uses this theme. Signed-in visitors are routed directly to their chats. */
export function Landing() {
  const [chapter, setChapter] = useState<number | null>(null)
  const [preview, setPreview] = useState(false)
  const watch = useCallback<Watch>((index = 0) => setChapter(index), [])
  const closeTour = useCallback(() => setChapter(null), [])

  useEffect(() => {
    document.documentElement.dataset.landing = "1"
    if (skeletonPreview()) setPreview(true)
    // Keep links to the previous inline tour working.
    const openTour = () => {
      if (window.location.hash === "#tour") setChapter(0)
    }
    openTour()
    window.addEventListener("hashchange", openTour)
    return () => {
      window.removeEventListener("hashchange", openTour)
      delete document.documentElement.dataset.landing
    }
  }, [])

  if (preview) return <LandingSkeleton />
  return (
    <div id="top" className="dex-site">
      <div className="landscape">
        <Navigation />
        <Hero watch={watch} />
      </div>
      <main>
        <LandingDemo watch={watch} covered={chapter !== null} />
        <Models />
        <Features watch={watch} />
        <Apps watch={watch} />
        <Security />
      </main>
      <Footer />
      {chapter !== null && <Tour chapter={chapter} close={closeTour} />}
    </div>
  )
}
