import { ChartColumn, FilePenLine, Maximize2, Monitor, Network, Pause, Play } from "lucide-react"
import { useEffect, useRef, useState } from "react"

// Four consecutive silent excerpts from the product tour. See assets/landing.md.
const SECONDS = 6
const DEMOS = [
  { name: "Build a site", icon: Monitor, image: "cloud", chapter: 3, description: "Dex builds a site and checks it in a cloud browser." },
  { name: "Chart data", icon: ChartColumn, image: "signups", chapter: 1, description: "Dex turns a spreadsheet of signups into an interactive chart." },
  { name: "Run in parallel", icon: Network, image: "space", chapter: 7, description: "Dex coordinates three chats working on a launch." },
  { name: "Edit files", icon: FilePenLine, image: "workspace", chapter: 11, description: "Dex previews a shared launch plan and opens the Markdown source." }
]

export function LandingDemo({ watch, covered }: { watch: (chapter: number) => void; covered: boolean }) {
  const player = useRef<HTMLVideoElement>(null)
  const progress = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [paused, setPaused] = useState(true)
  const [visible, setVisible] = useState(false)
  const [failed, setFailed] = useState(false)
  const demo = DEMOS[index]!

  useEffect(() => {
    const motion = matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => setPaused(motion.matches)
    sync()
    motion.addEventListener("change", sync)
    const observer = new IntersectionObserver(([entry]) => setVisible(entry!.isIntersecting))
    observer.observe(player.current!)
    return () => {
      observer.disconnect()
      motion.removeEventListener("change", sync)
    }
  }, [])

  useEffect(() => {
    const video = player.current!
    if (covered || !visible || paused || failed) return
    let cancelled = false
    let handle: number | undefined
    const start = () => {
      if (cancelled) return
      void video.play().catch(() => {
        if (!cancelled) setPaused(true)
      })
    }
    // Defer the 1.3 MB preview stream until after initial paint so hero artwork & fonts win LCP.
    if (typeof requestIdleCallback === "function") {
      handle = requestIdleCallback(start, { timeout: 600 })
    } else {
      handle = window.setTimeout(start, 200)
    }
    return () => {
      cancelled = true
      if (handle !== undefined) {
        if (typeof cancelIdleCallback === "function") cancelIdleCallback(handle)
        else clearTimeout(handle)
      }
      video.pause()
    }
  }, [covered, visible, paused, failed])

  function show(next: number) {
    setIndex(next)
    player.current!.currentTime = next * SECONDS
  }

  function update() {
    const time = player.current!.currentTime
    const next = Math.min(Math.floor(time / SECONDS), DEMOS.length - 1)
    setIndex(next)
    progress.current?.style.setProperty("--played", String(time / SECONDS - next))
  }

  return (
    <section id="demo" className="demo" aria-label="Interactive product previews">
      <div className="demo-window">
        <div className="demo-bar">
          <div className="demo-options" ref={progress} role="group" aria-label="Choose a demo">
            {DEMOS.map(({ name, icon: Icon }, i) => (
              <button key={name} type="button" aria-pressed={index === i} onClick={() => show(i)}>
                <Icon size={17} />{name}
              </button>
            ))}
          </div>
          {!failed && <button type="button" className="icon-button" onClick={() => setPaused(!paused)}
            aria-label={paused ? "Play previews" : "Pause previews"}>
            {paused ? <Play size={16} fill="currentColor" /> : <Pause size={16} fill="currentColor" />}
          </button>}
        </div>
        <button type="button" className="demo-screen" onClick={() => watch(demo.chapter)}
          aria-label={`Watch “${demo.name}” in the full tour. ${demo.description}`}>
          <video ref={player} preload="none" muted playsInline loop aria-hidden="true"
            poster="/landing/cloud.webp" src="/tour.mp4?cut=preview"
            onTimeUpdate={update} onError={() => setFailed(true)} hidden={failed} />
          {failed && <img src={`/landing/${demo.image}.webp`} alt="" decoding="async" />}
          <span><Maximize2 size={15} /> Watch chapter</span>
        </button>
      </div>
    </section>
  )
}
