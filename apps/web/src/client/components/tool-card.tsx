import type { ToolCall, ToolResultMessage } from "@earendil-works/pi-ai"
import { Link, useParams } from "@tanstack/react-router"
import {
  BookOpen,
  Camera,
  Code2,
  Monitor,
  ChevronRight,
  Clock,
  Download,
  FilePen,
  FileText,
  Globe,
  Layers,
  LoaderCircle,
  type LucideIcon,
  Plug,
  Search,
  Terminal,
  Wrench
} from "lucide-react"
import { memo, useEffect, useState } from "react"
import { useDexActions } from "~/client/lib/dex"
import type { LiveTool } from "~/client/lib/transcript"
import { vmKeyFor } from "~/shared/protocol"
import { Collapse } from "./collapse"

const icons: Record<string, LucideIcon> = {
  bash: Terminal,
  read_file: FileText,
  write_file: FilePen,
  edit_file: FilePen,
  web_search: Search,
  web_fetch: Globe,
  schedule_prompt: Clock,
  list_scheduled_prompts: Clock,
  cancel_scheduled_prompt: Clock,
  vm_exec: Monitor,
  vm_read_file: FileText,
  vm_write_file: FilePen,
  vm_expose_port: Globe,
  vm_screenshot: Camera,
  vm_browser: Globe,
  vm_stop: Monitor,
  vm_start: Monitor,
  vm_agents: Monitor,
  vm_agent_send: Monitor,
  vm_agent_stop: Monitor,
  tool_search: Search,
  batch_tools: Layers,
  codemode: Code2
}

const summaryKeys = ["command", "path", "uri", "query", "url", "prompt", "name", "id", "operation"]

export const summarize = (args: unknown) => {
  if (typeof args !== "object" || args === null) return ""
  const record = args as Record<string, unknown>
  for (let i = 0; i < summaryKeys.length; i++) {
    const value = record[summaryKeys[i]!]
    if (typeof value === "string" && value) {
      const nl = value.indexOf("\n")
      return nl === -1 ? value : value.slice(0, nl)
    }
  }
  if (typeof record.code === "string" && record.code) {
    const code = record.code
    let pos = 0
    while (pos < code.length) {
      const nl = code.indexOf("\n", pos)
      const end = nl === -1 ? code.length : nl
      const line = code.slice(pos, end).trim()
      if (line && !line.startsWith("// @options:")) return line.slice(0, 120)
      if (nl === -1) break
      pos = nl + 1
    }
    return code.trim().slice(0, 120)
  }
  return JSON.stringify(args).slice(0, 120)
}

export const resultText = (result: ToolResultMessage | undefined) =>
  result?.content.flatMap((part) => (part.type === "text" ? [part.text] : ["[image]"])).join("\n") ?? ""

/** What a tool call is doing, in words: "Running a command", "Searching the web", "Using github". */
export const toolActivity = (name: string) => {
  if (name.includes("skill")) return "Reading a skill"
  if (name.includes("__")) return `Using ${name.split("__")[0]}`
  return activities[name] ?? `Using ${name}`
}

const activities: Record<string, string> = {
  bash: "Running a command",
  read_file: "Reading a file",
  write_file: "Writing a file",
  edit_file: "Editing a file",
  web_search: "Searching the web",
  web_fetch: "Reading a page",
  schedule_prompt: "Scheduling a prompt",
  list_scheduled_prompts: "Checking the schedule",
  cancel_scheduled_prompt: "Cancelling a scheduled prompt",
  vm_exec: "Running on the VM",
  vm_read_file: "Reading a file on the VM",
  vm_write_file: "Writing a file on the VM",
  vm_expose_port: "Opening a port",
  vm_screenshot: "Looking at the VM's screen",
  vm_browser: "Browsing on the VM",
  vm_stop: "Stopping the VM",
  vm_start: "Starting VMs",
  vm_agents: "Starting helpers on the VMs",
  vm_agent_send: "Messaging a VM helper",
  vm_agent_stop: "Stopping VM helpers",
  share_media: "Sharing a file from the VM",
  app_operations: "Looking up app operations",
  app_call: "Managing Dex",
  tool_search: "Loading tools",
  batch_tools: "Running tools in parallel",
  codemode: "Running a script"
}

/** Images fetched this session, by ref, so reopening a step or scrolling back doesn't fetch again. */
const screenshots = new Map<string, string>()
const inflightScreenshots = new Map<string, Promise<string | null>>()

const rememberScreenshot = (key: string, url: string) => {
  screenshots.delete(key)
  screenshots.set(key, url)
  if (screenshots.size > 40) screenshots.delete(screenshots.keys().next().value!)
}

/**
 * An image left out of the chat's transcript (it can be large; see withoutImages): a screenshot in a tool step or a
 * photo attached to a message, fetched when it's shown.
 */
export function TranscriptImage({
  chatId,
  ref_,
  alt = "VM screenshot",
  className = "block w-full border-t border-zinc-800",
  placeholderClassName = "flex aspect-video items-center justify-center border-t border-zinc-800 bg-zinc-950 text-zinc-600"
}: {
  chatId: string
  ref_: string
  alt?: string
  className?: string
  placeholderClassName?: string
}) {
  const { stub } = useDexActions()
  const key = `${chatId}:${ref_}`
  const cached = screenshots.get(key) ?? null
  if (cached) rememberScreenshot(key, cached)
  const [loaded, setLoaded] = useState<{ key: string; src: string | null; failed: boolean }>(() => ({
    key,
    src: cached,
    failed: false
  }))
  const src = cached ?? (loaded.key === key ? loaded.src : null)
  const failed = !src && loaded.key === key && loaded.failed
  useEffect(() => {
    if (cached) return
    let current = true
    let req = inflightScreenshots.get(key)
    if (!req) {
      req = stub
        .transcriptImage(chatId, ref_)
        .then((image) => {
          if (!image) return null
          const url = `data:${image.mimeType};base64,${image.data}`
          rememberScreenshot(key, url)
          return url
        })
        .catch(() => null)
        .finally(() => {
          inflightScreenshots.delete(key)
        })
      inflightScreenshots.set(key, req)
    }
    void req.then((url) => {
      if (!current) return
      setLoaded({ key, src: url, failed: !url })
    })
    return () => {
      current = false
    }
  }, [chatId, ref_, key, cached, stub])
  if (src) {
    const ext = /^data:image\/([a-z0-9+]+);/i.exec(src)?.[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") ?? "png"
    return (
      <span className="relative inline-block max-w-full">
        <img src={src} alt={alt} loading="lazy" decoding="async" className={className} />
        <a
          href={src}
          download={`image-${ref_.slice(0, 8)}.${ext}`}
          onClick={(event) => event.stopPropagation()}
          title="Download image"
          aria-label="Download image"
          className="absolute top-1.5 right-1.5 inline-flex items-center justify-center rounded-md bg-black/65 p-1.5 text-zinc-100 ring-1 ring-white/15 backdrop-blur hover:bg-black/85"
        >
          <Download className="size-3.5" />
        </a>
      </span>
    )
  }
  return <div className={placeholderClassName}>{failed ? "Image unavailable" : <LoaderCircle className="size-4 animate-spin" />}</div>
}

export const ToolCard = memo(function ToolCard({ call, result, live }: { call: ToolCall; result?: ToolResultMessage; live?: LiveTool }) {
  const [open, setOpen] = useState(false)
  const params = useParams({ strict: false })
  const chatId = "sessionId" in params ? params.sessionId : undefined
  const Icon = call.name.includes("skill") ? BookOpen : (icons[call.name] ?? (call.name.includes("__") ? Plug : Wrench))
  const pending = !result
  const running = pending && live?.status === "running"
  // Avoid concatenating potentially large tool output strings while collapsed.
  const output = open ? (result ? resultText(result) : (live?.output ?? "")) : pending ? (live?.output ?? "") : ""
  const failed = result?.isError
  const images = result?.content.flatMap((part) => (part.type === "image" ? [part] : [])) ?? []
  const onVm = call.name.startsWith("vm_")
  const rawVm = typeof call.arguments === "object" && call.arguments !== null ? (call.arguments as Record<string, unknown>).vm : undefined
  const vmNum = typeof rawVm === "number" && Number.isInteger(rawVm) && rawVm > 1 ? rawVm : 1
  const watchKey = chatId ? vmKeyFor(chatId, vmNum) : undefined
  const isCodeMode = call.name === "codemode"
  const codeSource =
    isCodeMode && typeof call.arguments === "object" && call.arguments !== null && typeof (call.arguments as Record<string, unknown>).code === "string"
      ? ((call.arguments as Record<string, unknown>).code as string)
      : null
  const detailSource = result?.details ?? live?.details
  const rawCalls =
    isCodeMode && detailSource && typeof detailSource === "object" && !Array.isArray(detailSource)
      ? (detailSource as { calls?: Array<{ id?: number; name: string; args?: string; status: string; durationMs?: number; error?: string }> }).calls
      : undefined
  const nestedCalls = Array.isArray(rawCalls) ? rawCalls : []
  // Stream a running VM command open so its output is visible as it arrives.
  const showLive = onVm && pending && output.length > 0

  return (
    <div className="my-2 animate-fade overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/60 text-xs">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-zinc-800/50"
      >
        <ChevronRight className={`size-3.5 shrink-0 text-zinc-500 transition-transform ${open ? "rotate-90" : ""}`} />
        <Icon className={`size-3.5 shrink-0 ${failed ? "text-red-400" : "text-emerald-400"}`} />
        {call.name.includes("__") ? (
          <>
            <span className="shrink-0 rounded bg-emerald-950/60 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300 ring-1 ring-emerald-800/50">
              {call.name.slice(0, call.name.indexOf("__"))}
            </span>
            <span className="shrink-0 font-medium text-zinc-300">{call.name.slice(call.name.indexOf("__") + 2)}</span>
          </>
        ) : (
          <span className="shrink-0 font-medium text-zinc-300">{call.name}</span>
        )}
        <span className="truncate font-mono text-zinc-500">{summarize(call.arguments)}</span>
        {nestedCalls.length > 0 && (
          <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
            {nestedCalls.length} {nestedCalls.length === 1 ? "call" : "calls"}
          </span>
        )}
        {onVm && (
          <Link
            to={watchKey ? "/machine/$vmKey" : "/machine"}
            params={watchKey ? { vmKey: watchKey } : {}}
            onClick={(event) => event.stopPropagation()}
            className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            title="Watch this chat's VM live"
          >
            watch
          </Link>
        )}
        <span className={onVm ? "shrink-0" : "ml-auto shrink-0"}>
          {pending ? (
            <LoaderCircle className={`size-3.5 text-zinc-500 ${running || !live ? "animate-spin" : ""}`} />
          ) : failed ? (
            <span className="text-red-400">failed</span>
          ) : null}
        </span>
      </button>
      {images.map((image, index) => {
        const ref = (image as { ref?: string }).ref
        if (image.data) {
          const dataUrl = `data:${image.mimeType};base64,${image.data}`
          const ext = image.mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "png"
          return (
            <span key={index} className="relative block border-t border-zinc-800">
              <img src={dataUrl} alt="VM screenshot" className="block w-full" />
              <a
                href={dataUrl}
                download={`screenshot-${index + 1}.${ext}`}
                onClick={(event) => event.stopPropagation()}
                title="Download screenshot"
                aria-label="Download screenshot"
                className="absolute top-2 right-2 inline-flex items-center justify-center rounded-md bg-black/65 p-1.5 text-zinc-100 ring-1 ring-white/15 backdrop-blur hover:bg-black/85"
              >
                <Download className="size-3.5" />
              </a>
            </span>
          )
        }
        return ref && chatId ? <TranscriptImage key={index} chatId={chatId} ref_={ref} /> : null
      })}
      {showLive && !open && (
        <pre className="scrollbar-thin max-h-48 overflow-auto border-t border-zinc-800 bg-zinc-950 px-3 py-2 font-mono whitespace-pre-wrap text-zinc-300">
          {output.slice(-4000)}
        </pre>
      )}
      <Collapse open={open}>
        {() => (
          <div className="space-y-2 border-t border-zinc-800 px-3 py-2">
            <pre className="scrollbar-thin max-h-64 overflow-auto rounded bg-zinc-950/60 p-2 font-mono whitespace-pre-wrap text-zinc-300">
              {codeSource ?? JSON.stringify(call.arguments, null, 2)}
            </pre>
            {nestedCalls.length > 0 && (
              <ul className="space-y-1 rounded border border-zinc-800/80 bg-zinc-950/50 p-2 font-mono text-[11px]">
                {nestedCalls.map((nested, idx) => (
                  <li key={nested.id ?? idx} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className={nested.status === "error" ? "text-red-400" : nested.status === "cancelled" ? "text-amber-400" : "text-emerald-400"}>
                      {nested.status === "error" ? "✗" : nested.status === "cancelled" ? "◌" : "✓"}
                    </span>
                    <span className="text-zinc-200">{nested.name}</span>
                    {nested.args && <span className="truncate text-zinc-500">{nested.args}</span>}
                    {typeof nested.durationMs === "number" && <span className="ml-auto shrink-0 text-zinc-600">{nested.durationMs}ms</span>}
                    {nested.error && <span className="w-full pl-4 text-red-400/90">{nested.error}</span>}
                  </li>
                ))}
              </ul>
            )}
            {output && (
              <pre
                className={`scrollbar-thin max-h-96 overflow-auto rounded bg-zinc-950 p-2 font-mono whitespace-pre-wrap ${failed ? "text-red-300" : "text-zinc-300"}`}
              >
                {output}
              </pre>
            )}
          </div>
        )}
      </Collapse>
    </div>
  )
})
