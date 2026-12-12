import { ArrowRight, ArrowUpRight, ChevronDown, Coffee, Menu, Minus, Play, Plus, X } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { skeletonPreview } from "~/client/lib/skeleton-preview"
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
          <a href="#features">Features</a>
          <a href="#apps">Mobile apps</a>
          <a href="#security">Security</a>
          <a href={`${REPO}#readme`}>Docs <ArrowUpRight size={15} /></a>
        </div>
        <div className="nav-actions">
          <a href={REPO} className="source-link" aria-label="Dex on GitHub"><GitHubMark className="size-5" /><span>GitHub</span></a>
          <a href="/login" className="sign-in">Sign in <ArrowRight size={16} /></a>
          <button type="button" aria-label={open ? "Close menu" : "Open menu"} ref={toggle} aria-expanded={open}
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
  return <a className="action deploy" href={`${REPO}#deploy`}>Deploy your own <ArrowUpRight size={19} /></a>
}

const MODELS = [
  ["openai", "OpenAI"], ["anthropic", "Claude"], ["google", "Gemini"],
  ["deepseek", "DeepSeek"], ["xai", "Grok"], ["qwen", "Qwen"]
]

function Hero({ watch }: { watch: Watch }) {
  return (
    <>
      <section className="wrap intro">
        <div>
          <a href={`${REPO}/blob/main/LICENSE`} className="eyeline"><span className="led" />Open source · MIT license</a>
          <h1>Your AI agent,<br />with its own<br /><em>computer.</em></h1>
          <p>Dex browses the web, writes code, and runs tasks on a cloud computer you control. Host Dex on your own Cloudflare account and choose the models it uses.</p>
          <div className="actions">
            <Deploy />
            <a className="action watch" href={TOUR} aria-haspopup="dialog" onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              watch()
            }}><Play size={16} fill="currentColor" /> Watch tour <span>3:00</span></a>
          </div>
        </div>
        <div className="computer">
          <img src="/landing/computer.webp" width={1536} height={1024} fetchPriority="high"
            alt="A smiling pixel-art computer with a green screen, a keyboard and a tiny flowering cactus" />
        </div>
      </section>
      <section className="model-row" aria-label="Supported model families">
        <div className="wrap">
          <span>Works with</span>
          <ul>{MODELS.map(([logo, name]) =>
            <li key={logo}><img src={`/models/${logo}.svg`} width={28} height={28} alt="" />{name}</li>
          )}</ul>
        </div>
      </section>
    </>
  )
}

const FEATURES = [
  {
    title: "Chat with your files", chapter: 1, image: "signups",
    alt: "Dex turns a CSV into a chart of weekly signups with totals by source",
    body: "Drop in a spreadsheet and ask where new users came from. Dex can answer with interactive charts, tables and forms. Expand a reply to see the tools it used."
  },
  {
    title: "Watch the computer work", chapter: 3, image: "cloud",
    alt: "The Machine page shows a site preview, the commands Dex ran and a Take control button",
    body: "When a task needs a desktop, Dex can start an Ubuntu machine on boat.dev. Watch in a floating window, take control of the browser, or inspect each command and code change."
  },
  {
    title: "Run projects in parallel", chapter: 6, image: "space",
    alt: "A launch Space with separate threads for checkout, release notes and accessibility checks",
    body: "Connect GitHub repositories and give an agent a role, like PR reviewer. In a Space, a coordinator splits a goal into parallel chats and collects their results."
  },
  {
    title: "Call a sidekick", chapter: 8, image: "companion",
    alt: "A conversation with Muse about names for a newsletter",
    body: "Give each sidekick a face, a voice and a job. Each keeps a conversation and memory you can edit. Speak aloud, interrupt mid-answer or switch back to typing."
  },
  {
    title: "Connect tools and skills", chapter: 9, image: "workspace",
    alt: "The Workspace with the launch plan open for editing alongside shared files",
    body: "Type / to use a skill, connect a local or remote MCP server, and keep notes and files across chats. Preview Markdown and HTML or edit the source in your workspace."
  },
  {
    title: "Plan ahead and track usage", chapter: 12, image: "activity",
    alt: "Usage across model subscriptions, tokens and cloud machine runtime",
    body: "Queue follow-ups, steer work in progress or snooze a chat. Schedule a daily briefing and get a notification when it’s ready. Check token counts, machine hours and costs by day."
  }
]

function Features({ watch }: { watch: Watch }) {
  const [selected, select] = useState(0)
  const feature = FEATURES[selected]!
  return (
    <section id="features" className="wrap block-space">
      <div className="section-title">
        <h2>See Dex <em>in action.</em></h2>
        <button type="button" className="text-link" onClick={() => watch()}><Play size={14} fill="currentColor" /> Play the full tour</button>
      </div>
      <div className="explore">
        <div>
          {FEATURES.map(({ title, body, chapter }, index) => {
            const active = index === selected
            return (
              <div key={title} className="feature" data-active={active}>
                <h3>
                  <button type="button" aria-expanded={active} aria-disabled={active} aria-controls={`info-${chapter}`} onClick={() => select(index)}>
                    <span>0{index + 1}</span> {title} {active ? <Minus size={18} /> : <Plus size={18} />}
                  </button>
                </h3>
                <div hidden={!active} id={`info-${chapter}`}>
                  <p>{body}</p>
                  <button className="text-link" type="button" onClick={() => watch(chapter)}>
                    <Play size={13} fill="currentColor" /> Watch from {timestamp(startAt(chapter))}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
        <button className="product" type="button" onClick={() => watch(feature.chapter)} aria-label={`Watch the demo for ${feature.title}`}>
          <img key={feature.image} src={`/landing/${feature.image}.webp`} width={1280} height={806} alt={feature.alt} loading="lazy" />
          <span><Play size={22} fill="currentColor" /></span>
        </button>
      </div>
    </section>
  )
}

function Apps({ watch }: { watch: Watch }) {
  return (
    <section id="apps">
      <div className="wrap">
        <div>
          <span className="eyeline">Web · iOS · Android</span>
          <h2>Pick up where<br />you <em>left off.</em></h2>
          <p>Start a task on your laptop. Get a ping when it’s done and review the result on your phone. Your chats, files and machines follow you across devices.</p>
          <p>Install Dex from your browser, or build the native apps from source.</p>
          <div className="actions">
            <a href={`${REPO}/tree/main/apps/ios`} className="text-link">iPhone & iPad <ArrowUpRight size={17} /></a>
            <a href={`${REPO}/tree/main/apps/android`} className="text-link">Android <ArrowUpRight size={17} /></a>
          </div>
        </div>
        <button className="phones" type="button" onClick={() => watch(17)} aria-label="Watch the mobile app chapter">
          <img src="/landing/ios-chat.webp" alt="A confirmation card in the iPhone app" width={786} height={1704} loading="lazy" />
          <img src="/landing/android-chat.webp" alt="A chart in the Android app" width={786} height={1704} loading="lazy" />
        </button>
      </div>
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
    <section id="security" className="wrap block-space">
      <div>
        <span className="eyeline">Hosting & security</span>
        <h2>Under your<br /><em>control.</em></h2>
        <a className="text-link" href={`${REPO}#security`}>Read the security guide <ArrowUpRight size={16} /></a>
      </div>
      <div>
        {QUESTIONS.map(([q, a]) => (
          <details key={q}>
            <summary>{q}<Plus size={19} /></summary>
            <p>{a}</p>
          </details>
        ))}
      </div>
    </section>
  )
}

function Footer() {
  return (
    <footer>
      <div className="wrap">
        <div className="closing">
          <h2>Run your own <em>Dex.</em></h2>
          <div className="actions"><Deploy /><a className="text-link" href="/login">Sign in <ArrowRight size={17} /></a></div>
        </div>
        <div className="foot-links">
          <Brand />
          <a href={REPO}>GitHub</a>
          <a href={`${REPO}#readme`}>Docs</a>
          <a href={`${REPO}/blob/main/LICENSE`}>MIT License</a>
          <a href="https://buymeacoffee.com/nearbycoder"><Coffee size={16} /> Buy me a coffee</a>
        </div>
      </div>
    </footer>
  )
}

/** The player stays unmounted until requested. Native controls handle scrubbing, fullscreen and captions. */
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
  const watch: Watch = (index = 0) => setChapter(index)

  useEffect(() => {
    if (skeletonPreview()) setPreview(true)
    // Keep links to the previous inline tour working.
    const openTour = () => {
      if (window.location.hash === "#tour") setChapter(0)
    }
    openTour()
    window.addEventListener("hashchange", openTour)
    return () => window.removeEventListener("hashchange", openTour)
  }, [])

  if (preview) return <LandingSkeleton />
  return (
    <div id="top" className="dex-site">
      <Navigation />
      <main>
        <Hero watch={watch} />
        <Features watch={watch} />
        <Apps watch={watch} />
        <Security />
      </main>
      <Footer />
      {chapter !== null && <Tour chapter={chapter} close={() => setChapter(null)} />}
    </div>
  )
}
