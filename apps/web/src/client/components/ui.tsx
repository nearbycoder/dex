import { Link } from "@tanstack/react-router"
import { Check, Copy } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { AGENT_COLORS, AGENT_ICONS, type AgentColor, type AgentIcon } from "~/shared/agents"
import { AGENT_ICON_COMPONENTS } from "./agent-avatar"
import { InfoTip } from "./info-tip"

/**
 * The building blocks settings-style pages share, so every page has the same rhythm: one scroll container, a title
 * with an optional ⓘ, cards with short headings, and explanations behind info tips instead of paragraphs.
 */

/** A scrolling page body with a title row. `actions` sit at the right of the title. */
export function Page({
  title,
  info,
  actions,
  width = "max-w-2xl",
  children
}: {
  title: ReactNode
  info?: ReactNode
  actions?: ReactNode
  width?: string
  children: ReactNode
}) {
  return (
    <div className="scrollbar-thin relative min-h-0 flex-1 overflow-y-auto">
      <div className={`mx-auto ${width} space-y-5 px-4 pt-6 pb-[max(2rem,env(safe-area-inset-bottom))] md:pt-10`}>
        <div className="flex min-h-9 items-center gap-2">
          <h1 className="min-w-0 truncate text-2xl font-semibold tracking-tight">{title}</h1>
          {info && <InfoTip label={`About ${typeof title === "string" ? title : "this page"}`}>{info}</InfoTip>}
          {actions && <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
        {children}
      </div>
    </div>
  )
}

/** A card. Keep `title` to a word or two; anything longer belongs in `info`. */
export function Section({
  title,
  info,
  aside,
  children,
  flush = false
}: {
  title?: ReactNode
  info?: ReactNode
  aside?: ReactNode
  children: ReactNode
  /** No inner padding (for lists that run edge to edge). */
  flush?: boolean
}) {
  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900/40">
      {(title || aside) && (
        <div className={`flex min-h-11 items-center gap-1.5 px-4 pt-3 md:px-5 ${flush ? "pb-1" : ""}`}>
          {title && <h2 className="text-sm font-medium text-zinc-100">{title}</h2>}
          {info && <InfoTip label={typeof title === "string" ? `About ${title}` : "More info"}>{info}</InfoTip>}
          {aside && <div className="ml-auto flex min-w-0 items-center gap-2 text-xs text-zinc-500">{aside}</div>}
        </div>
      )}
      <div className={flush ? "" : `px-4 pb-4 md:px-5 md:pb-5 ${title || aside ? "pt-2" : "pt-4"}`}>{children}</div>
    </section>
  )
}

/** A row in a settings list: label (with optional ⓘ and one short line) on the left, its control on the right. */
export function Row({ icon, label, detail, info, children }: { icon?: ReactNode; label: ReactNode; detail?: ReactNode; info?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center gap-3 py-2.5">
      {icon && <span className="shrink-0 text-zinc-500">{icon}</span>}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1 text-sm text-zinc-100">
          <span className="min-w-0 truncate">{label}</span>
          {info && <InfoTip>{info}</InfoTip>}
        </div>
        {detail && <div className="mt-0.5 truncate text-xs text-zinc-500">{detail}</div>}
      </div>
      {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  )
}

/** An on/off switch. Give `label` for screen readers when there's no visible one. */
export function Switch({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <label className="relative inline-flex shrink-0 cursor-pointer items-center">
      <input type="checkbox" aria-label={label} checked={checked} onChange={(event) => onChange(event.target.checked)} className="peer sr-only" />
      <span
        aria-hidden="true"
        className="relative h-6 w-10 rounded-full bg-zinc-700 transition-colors duration-200 peer-checked:bg-emerald-600 peer-focus-visible:ring-2 peer-focus-visible:ring-emerald-500 after:absolute after:top-0.5 after:left-0.5 after:size-5 after:rounded-full after:bg-white after:shadow after:transition-transform after:duration-200 after:ease-fluid peer-checked:after:translate-x-4"
      />
    </label>
  )
}

/** A labeled form field. Explanations go in `info`; `hint` is for one short line that must stay visible. */
export function Field({ label, info, hint, children, as = "label" }: { label: ReactNode; info?: ReactNode; hint?: ReactNode; children: ReactNode; as?: "label" | "div" }) {
  const Wrapper = as
  return (
    <Wrapper className="block">
      <span className="flex items-center gap-1 text-sm font-medium text-zinc-200">
        {label}
        {info && <InfoTip>{info}</InfoTip>}
      </span>
      {hint && <span className="mt-0.5 block text-xs text-zinc-500">{hint}</span>}
      <div className="mt-2">{children}</div>
    </Wrapper>
  )
}

export const inputClass =
  "w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-base text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-600 focus:outline-none md:text-sm"

/** The save bar at the bottom of an editor: stays in reach while the form scrolls. */
export function FormBar({ children }: { children: ReactNode }) {
  return (
    <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center gap-2 border-t border-zinc-900 bg-zinc-950/90 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur">
      {children}
    </div>
  )
}

/** Clipboard copy state that resets after `ms`. */
export function useCopied(ms = 1_500) {
  const [copied, setCopied] = useState(false)
  const copy = (value: string) =>
    navigator.clipboard.writeText(value).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), ms)
    }).catch(() => undefined)
  return [copied, copy] as const
}

/** Triggers a browser download of a text/SVG/diff string as a file. */
export function downloadText(content: string, filename: string, mime = "text/plain;charset=utf-8") {
  const href = URL.createObjectURL(new Blob([content], { type: mime }))
  const link = document.createElement("a")
  link.href = href
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(href), 1_000)
}

/** A read-only mono value (URL, token, snippet) with a one-click Copy button. */
export function CopyField({ label, value, secret = false }: { label: string; value: string; secret?: boolean }) {
  const [copied, copy] = useCopied()
  return (
    <div className="min-w-0">
      <div className="mb-1 text-xs text-zinc-500">{label}</div>
      <div className="flex min-w-0 items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 pr-1.5 pl-3">
        <code className={`min-w-0 flex-1 truncate font-mono text-xs ${secret ? "text-amber-200" : "text-zinc-200"}`}>{value}</code>
        <button
          type="button"
          onClick={() => void copy(value)}
          className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
        >
          {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />} {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  )
}

/** Shared popover menu state: click-outside and Escape dismissal, plus automatic upward/downward flip. */
export function usePopoverMenu() {
  const [open, setOpen] = useState(false)
  const [upward, setUpward] = useState(true)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false)
    }
    document.addEventListener("pointerdown", close)
    document.addEventListener("keydown", escape)
    return () => {
      document.removeEventListener("pointerdown", close)
      document.removeEventListener("keydown", escape)
    }
  }, [open])
  const toggle = () => {
    const rect = root.current?.getBoundingClientRect()
    if (rect) setUpward(rect.top > window.innerHeight - rect.bottom)
    setOpen((value) => !value)
  }
  return { open, setOpen, upward, root, toggle }
}

/** Empty-state notice for an editor whose item was deleted. */
export function EditorMissing({ what, to, back }: { what: string; to: "/agents" | "/projects" | "/sidekicks" | "/chat" | "/mcp"; back: string }) {
  return (
    <div className="p-8 text-sm text-zinc-500">
      This {what} no longer exists.{" "}
      <Link to={to} className="text-emerald-400 hover:underline">
        Back to {back}
      </Link>
    </div>
  )
}

export function IconPicker({ value, onChange }: { value: AgentIcon; onChange: (icon: AgentIcon) => void }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {AGENT_ICONS.map((icon) => {
        const Icon = AGENT_ICON_COMPONENTS[icon]
        const selected = icon === value
        return (
          <button
            key={icon}
            type="button"
            title={icon}
            aria-pressed={selected}
            onClick={() => onChange(icon)}
            className={`flex size-9 items-center justify-center rounded-lg border ${
              selected ? "border-emerald-500 bg-emerald-950/40 text-emerald-300" : "border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-100"
            }`}
          >
            <Icon className="size-4.5" />
          </button>
        )
      })}
    </div>
  )
}

export function ColorPicker({ value, onChange }: { value: AgentColor; onChange: (color: AgentColor) => void }) {
  return (
    <div className="flex flex-wrap gap-2">
      {(Object.keys(AGENT_COLORS) as AgentColor[]).map((color) => {
        const [background, foreground] = AGENT_COLORS[color]
        const selected = color === value
        return (
          <button
            key={color}
            type="button"
            title={color}
            aria-pressed={selected}
            onClick={() => onChange(color)}
            className={`flex size-9 items-center justify-center rounded-full ring-offset-2 ring-offset-zinc-950 ${selected ? "ring-2 ring-zinc-200" : ""}`}
            style={{ background }}
          >
            <span className="size-3.5 rounded-full" style={{ background: foreground }} />
          </button>
        )
      })}
    </div>
  )
}

/** Shared card layout for the Agents, Projects, and Sidekicks index grids. */
export function EntityCard({
  index,
  avatar,
  name,
  description,
  children,
  actions
}: {
  index: number
  avatar: ReactNode
  name: string
  description: string
  children: ReactNode
  actions: ReactNode
}) {
  return (
    <li
      style={{ animationDelay: `${Math.min(index, 12) * 35}ms` }}
      className="flex min-w-0 animate-rise flex-col rounded-xl border border-zinc-800 bg-zinc-900/40 p-4"
    >
      <div className="flex items-start gap-3">
        {avatar}
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-medium text-zinc-100">{name}</h2>
          <p className="mt-0.5 line-clamp-2 text-sm text-zinc-400">{description}</p>
        </div>
      </div>
      {children}
      <div className="mt-4 flex gap-2">{actions}</div>
    </li>
  )
}

export const primaryCardAction = "flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-zinc-800 px-3 py-1.5 text-sm text-zinc-100 hover:bg-zinc-700"
export const secondaryCardAction = "flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800"
export const newEntityButton = "flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500"

export function countSessionsBy(sessions: ReadonlyArray<{ readonly agentId?: string | null; readonly projectId?: string | null }> | undefined, key: "agentId" | "projectId") {
  const counts = new Map<string, number>()
  for (const session of sessions ?? []) {
    const id = session[key]
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

/** Shared draft/save/error state for Agents, Projects, and Sidekicks editors. */
export function useDraftEditor<T extends object>({
  ready,
  isNew,
  existing,
  createBlank,
  onSave
}: {
  ready: boolean
  isNew: boolean
  existing: T | undefined
  createBlank: () => T
  onSave: (draft: T) => Promise<T>
}) {
  const [draft, setDraft] = useState<T | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (draft || !ready) return
    if (isNew) setDraft(createBlank())
    else if (existing) setDraft({ ...existing })
  }, [ready, existing, isNew, draft])

  const update = (patch: Partial<T>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev))
    setSaved(false)
  }

  const save = async () => {
    if (!draft) return
    setSaving(true)
    setError(null)
    try {
      const result = await onSave(draft)
      setDraft({ ...result })
      setSaved(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSaving(false)
    }
  }

  return { draft, setDraft, update, save, saving, saved, error, setError }
}
