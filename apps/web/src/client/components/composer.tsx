import { ArrowUp, AudioLines, LoaderCircle, Mic, Paperclip, Square, X } from "lucide-react"
import { memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { type DraftAttachment, uploadAttachment } from "~/client/lib/attachments"
import { ATTACHMENT_LIMITS, type ChatAttachment } from "~/shared/attachments"
import { FileIcon } from "~/client/components/file-icon"
import { useUnsaved } from "~/client/lib/unsaved"
import { canDictate, type Dictation, startComposerDictation } from "~/client/voice/call"
import { MentionMenu, type MentionMenuHandle } from "./mention-menu"
import { SkillMenu, type SkillMenuHandle } from "./skill-menu"

/** Files attached in the composer: each uploads (to be prepared for the model) as soon as it's added. */
function useDraftAttachments() {
  const [drafts, setDrafts] = useState<DraftAttachment[]>([])
  /** Files past the per-message limit that weren't added, said once and gone after a few seconds. */
  const [skipped, setSkipped] = useState(0)
  useEffect(() => {
    if (!skipped) return
    const timer = setTimeout(() => setSkipped(0), 6000)
    return () => clearTimeout(timer)
  }, [skipped])
  const live = useRef(drafts)
  live.current = drafts
  const uploads = useRef(new Map<string, AbortController>())
  // Object URLs for thumbnails and in-flight uploads, freed when they're no longer shown.
  useEffect(
    () => () => {
      for (const controller of uploads.current.values()) controller.abort()
      uploads.current.clear()
      live.current.forEach((draft) => draft.preview && URL.revokeObjectURL(draft.preview))
    },
    []
  )

  const update = (id: string, patch: Partial<DraftAttachment>) =>
    setDrafts((list) => list.map((draft) => (draft.id === id ? { ...draft, ...patch } : draft)))

  const add = (files: Iterable<File>) => {
    const room = Math.max(0, ATTACHMENT_LIMITS.files - live.current.length)
    const all = [...files]
    setSkipped(Math.max(0, all.length - room))
    const added = all.slice(0, room).map((file): DraftAttachment & { file: File } => ({
      id: crypto.randomUUID(),
      name: file.name || "pasted",
      mimeType: file.type,
      ...(file.type.startsWith("image/") && { preview: URL.createObjectURL(file) }),
      status: "uploading",
      file
    }))
    if (added.length === 0) return
    const drafted = added.map(({ file: _file, ...draft }) => draft)
    // Counted at once: another add before the next render (two drops, a drop and a paste) sees these.
    live.current = [...live.current, ...drafted]
    setDrafts((list) => [...list, ...drafted])
    for (const draft of added) {
      const controller = new AbortController()
      uploads.current.set(draft.id, controller)
      uploadAttachment(draft.file, controller.signal).then(
        (attachment) => {
          uploads.current.delete(draft.id)
          if (!controller.signal.aborted) update(draft.id, { status: "ready", attachment })
        },
        (error: unknown) => {
          uploads.current.delete(draft.id)
          if (!controller.signal.aborted) update(draft.id, { status: "error", error: error instanceof Error ? error.message : String(error) })
        }
      )
    }
  }

  const remove = (id: string) => {
    uploads.current.get(id)?.abort()
    uploads.current.delete(id)
    setDrafts((list) => {
      const draft = list.find((each) => each.id === id)
      if (draft?.preview) URL.revokeObjectURL(draft.preview)
      return list.filter((each) => each.id !== id)
    })
  }

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  /**
   * Takes every attachment out of the composer for a message being sent (they're all uploaded by then). Their previews
   * stay alive until `settle`: freed once the message is sent, or the attachments put back if it failed and nothing's
   * been attached since.
   */
  const take = () => {
    const taken = live.current
    live.current = []
    setDrafts([])
    return taken
  }
  const free = (list: ReadonlyArray<DraftAttachment>) => list.forEach((draft) => draft.preview && URL.revokeObjectURL(draft.preview))
  const settle = (taken: ReadonlyArray<DraftAttachment>, putBack: boolean) => {
    if (!putBack || !mounted.current || live.current.length > 0) return free(taken)
    live.current = [...taken]
    setDrafts([...taken])
  }

  /** How many files are attached now, including any added since the last render. */
  const count = () => live.current.length

  return { drafts, add, remove, take, settle, count, skipped }
}

function AttachmentChip({ draft, onRemove }: { draft: DraftAttachment; onRemove: () => void }) {
  const failed = draft.status === "error"
  return (
    <div
      title={failed ? draft.error : draft.name}
      className={`group relative flex h-14 shrink-0 items-center overflow-hidden rounded-lg border bg-zinc-950 ${
        failed ? "border-red-900/80" : "border-zinc-800"
      } ${draft.preview ? "w-14" : "max-w-48 gap-2 pr-7 pl-2.5"}`}
    >
      {draft.preview ? (
        <img src={draft.preview} alt={draft.name} className="size-full object-cover" />
      ) : (
        <>
          <FileIcon mimeType={draft.mimeType} name={draft.name} className={`size-5 shrink-0 ${failed ? "text-red-400" : "text-zinc-400"}`} />
          <span className="min-w-0 truncate text-xs text-zinc-300">{draft.name}</span>
        </>
      )}
      {draft.status === "uploading" && (
        <span className="absolute inset-0 flex items-center justify-center bg-zinc-950/60">
          <LoaderCircle className="size-4 animate-spin text-zinc-300" />
        </span>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${draft.name}`}
        className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-zinc-900/90 text-zinc-300 hover:bg-zinc-800 hover:text-white"
      >
        <X className="size-3" />
      </button>
    </div>
  )
}

const SUPPORTS_FIELD_SIZING = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content")

export const Composer = memo(function Composer(props: {
  /** The box is cleared at once; if the promise rejects, the message and its files go back in it with the reason. */
  onSend: (text: string, attachments: ChatAttachment[]) => void | Promise<void>
  onStop?: () => void
  /** Starts a live voice call from the composer (one tap when text is empty). */
  onVoiceCall?: () => void
  voiceCallTitle?: string
  voiceCallDisabled?: boolean
  running?: boolean
  disabled?: boolean
  placeholder?: string
  autoFocus?: boolean
  toolbar?: ReactNode
  /** Replaces the text when `key` changes, e.g. with a picked agent's starter prompt. */
  draft?: { readonly text: string; readonly key: number }
  /** Shown above the text box, inside the composer (e.g. the selected agent). */
  header?: ReactNode
}) {
  // The text box owns its text and `text` follows it; React never writes it back on a re-render. A controlled box
  // would: iOS dictation puts words in the box before telling React, so any re-render then (a reply streaming in)
  // put the old text back and threw the dictation away. Changes from code go through `replaceText`.
  const [text, setText] = useState("")
  const ref = useRef<HTMLTextAreaElement>(null)
  const replaceText = (value: string) => {
    if (ref.current) ref.current.value = value
    setText(value)
  }
  const picker = useRef<HTMLInputElement>(null)
  const { drafts, add, remove, take, settle, count, skipped } = useDraftAttachments()
  const [dragging, setDragging] = useState(false)
  const [dictating, setDictating] = useState<"idle" | "recording" | "transcribing">("idle")
  const [dictationError, setDictationError] = useState<string | null>(null)
  /** Why the last message wasn't sent (it's back in the box to try again). */
  const [sendError, setSendError] = useState<string | null>(null)
  const dictationRef = useRef<Dictation | null>(null)
  const dictationPrefixRef = useRef("")
  const [supportsDictation, setSupportsDictation] = useState(false)
  useEffect(() => {
    setSupportsDictation(canDictate())
    return () => {
      dictationRef.current?.cancel()
      dictationRef.current = null
    }
  }, [])
  // Attachments and dictation live only in this page: a quiet reload after a deploy would lose them.
  useUnsaved(drafts.length > 0 || dictating !== "idle")

  const toggleDictation = () => {
    if (dictating === "recording") {
      void dictationRef.current?.stop()
      return
    }
    if (dictating === "transcribing" || props.disabled) return
    setDictationError(null)
    const existing = (ref.current?.value ?? text).trim()
    dictationPrefixRef.current = existing
    // Set once startComposerDictation returns (it can end before then, when the microphone won't start).
    let session: Dictation | null = null
    let ended = false
    const current = () => session !== null && dictationRef.current === session
    session = startComposerDictation({
      onStatus: (status) => {
        if (!ended && (session === null || current())) setDictating(status)
      },
      onTranscript: (spoken) => {
        // A session that's been replaced, cancelled by sending, or ended says nothing more into the box.
        if (ended || !current()) return
        const prefix = dictationPrefixRef.current
        const combined = prefix ? `${prefix} ${spoken}`.trim() : spoken
        replaceText(combined)
      },
      onError: (message) => {
        if (!ended && (session === null || current())) setDictationError(message)
      },
      onEnd: () => {
        ended = true
        if (session === null || current()) {
          dictationRef.current = null
          setDictating("idle")
        }
      }
    })
    if (!ended) dictationRef.current = session
  }

  const { uploading, failed, ready } = useMemo(() => {
    let uploading = false
    const failed: DraftAttachment[] = []
    const ready: ChatAttachment[] = []
    for (let i = 0; i < drafts.length; i++) {
      const draft = drafts[i]!
      if (draft.status === "uploading") uploading = true
      else if (draft.status === "error") failed.push(draft)
      else if (draft.status === "ready" && draft.attachment) ready.push(draft.attachment)
    }
    return { uploading, failed, ready }
  }, [drafts])
  // Waits for uploads, and for files that couldn't be attached to be removed, so nothing goes missing unnoticed.
  const canSend = Boolean(text.trim() || ready.length) && !uploading && failed.length === 0 && !props.disabled && dictating !== "transcribing"
  /** When the message box last lost focus: a tap on Send can take it (iOS haptics), and typing should go on. */
  const blurredAt = useRef(0)
  // `/` at the start opens the skill lookup, until a space ends the name or Escape closes it.
  const slash = text.startsWith("/") ? /^\/([a-z0-9-]*)$/i.exec(text)?.[1] : undefined
  const [menuClosed, setMenuClosed] = useState(false)
  const menu = useRef<SkillMenuHandle>(null)
  const menuOpen = slash !== undefined && !menuClosed && !props.disabled
  useEffect(() => {
    if (slash === undefined) setMenuClosed(false)
  }, [slash])

  // `@` at the start or after whitespace opens the context mention picker (files, MCP resources, projects, chats).
  const mentionMatch = !menuOpen && text.includes("@") ? /(?:^|\s)@([^\s@]*)$/.exec(text) : null
  const mentionQuery = mentionMatch?.[1]
  const [mentionClosed, setMentionClosed] = useState(false)
  const mentionMenu = useRef<MentionMenuHandle>(null)
  const mentionOpen = mentionQuery !== undefined && !mentionClosed && !props.disabled
  useEffect(() => {
    if (mentionQuery === undefined) setMentionClosed(false)
  }, [mentionQuery])

  useEffect(() => {
    if (!props.draft) return
    replaceText(props.draft.text)
    const element = ref.current
    if (!element) return
    element.focus()
    // Caret at the end, ready to finish the starter sentence.
    const frame = requestAnimationFrame(() => element.setSelectionRange(element.value.length, element.value.length))
    return () => cancelAnimationFrame(frame)
  }, [props.draft?.key])

  useLayoutEffect(() => {
    // Modern Chromium/Safari auto-size via CSS field-sizing: content without per-keystroke JS reflow.
    if (SUPPORTS_FIELD_SIZING) return
    const element = ref.current
    if (!element) return
    element.style.height = "0px"
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`
  }, [text])

  const submit = () => {
    // If the user taps Send while recording, end dictation cleanly and send what's in the box right away.
    if (dictationRef.current) {
      dictationRef.current.cancel()
      dictationRef.current = null
      setDictating("idle")
    }
    // The box itself, in case dictation hasn't reported its last words yet.
    const value = (ref.current?.value ?? text).trim()
    if (!(value || ready.length) || uploading || failed.length > 0 || props.disabled) return
    setSendError(null)
    replaceText("")
    const attached = take()
    let sending: void | Promise<void>
    try {
      sending = props.onSend(value, ready)
    } catch (error) {
      sending = Promise.reject(error)
    }
    Promise.resolve(sending).then(
      () => settle(attached, false),
      (error: unknown) => {
        setSendError(`Not sent: ${error instanceof Error ? error.message : String(error)}`)
        // Back in the box to try again, unless something new is in it by now.
        const empty = !(ref.current?.value ?? "").trim() && count() === 0
        if (empty) replaceText(value)
        settle(attached, empty)
      }
    )
    // Still inside the tap, so iOS keeps the keyboard up.
    if (Date.now() - blurredAt.current < 500) ref.current?.focus()
  }

  return (
    <div
      className={`relative rounded-2xl border bg-zinc-900/80 shadow-lg shadow-black/20 transition-colors duration-200 focus-within:border-zinc-700 ${
        dragging ? "border-emerald-600" : "border-zinc-800"
      }`}
      onDragOver={(event) => {
        if (props.disabled || !event.dataTransfer.types.includes("Files")) return
        event.preventDefault()
        setDragging(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return
        event.preventDefault()
        setDragging(false)
        if (!props.disabled) add(event.dataTransfer.files)
      }}
    >
      {menuOpen && (
        <SkillMenu
          ref={menu}
          query={slash}
          onClose={() => setMenuClosed(true)}
          onPick={(name) => {
            replaceText(`/${name} `)
            ref.current?.focus()
          }}
        />
      )}
      {mentionOpen && (
        <MentionMenu
          ref={mentionMenu}
          query={mentionQuery}
          onClose={() => setMentionClosed(true)}
          onPick={(insert) => {
            const current = ref.current?.value ?? text
            const updated = current.replace(/(^|\s)@[^\s@]*$/, `$1${insert} `)
            replaceText(updated)
            ref.current?.focus()
          }}
        />
      )}
      {props.header}
      {(drafts.length > 0 || skipped > 0) && (
        <div className="space-y-1.5 px-3 pt-3">
          <div className="scrollbar-none flex gap-2 overflow-x-auto">
            {drafts.map((draft) => (
              <AttachmentChip key={draft.id} draft={draft} onRemove={() => remove(draft.id)} />
            ))}
          </div>
          {skipped > 0 && (
            <p className="text-xs text-amber-300">
              A message takes up to {ATTACHMENT_LIMITS.files} files, so {skipped === 1 ? "1 wasn't" : `${skipped} weren't`} added. Send these, then attach the rest.
            </p>
          )}
          {failed.length > 0 && <p className="text-xs text-red-400">{failed[0]!.error}{failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""}</p>}
        </div>
      )}
      {dictationError && <p className="px-4 pt-2 text-xs text-red-400">{dictationError}</p>}
      {sendError && (
        <p role="alert" className="px-4 pt-2 text-xs text-red-400">
          {sendError}
        </p>
      )}
      <textarea
        ref={ref}
        rows={1}
        defaultValue=""
        autoFocus={props.autoFocus}
        placeholder={props.placeholder ?? "Ask Dex to do anything…"}
        className="block max-h-60 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-base text-zinc-100 [field-sizing:content] md:text-sm placeholder:text-zinc-500 focus:outline-none"
        onChange={(event) => setText(event.target.value)}
        // Dictation can finish without a change event; catch up when it ends or the box is left.
        onCompositionEnd={(event) => setText(event.currentTarget.value)}
        onPaste={(event) => {
          // A pasted screenshot or copied file attaches. Anything with text pastes as text: on iPhone, copied text
          // (and what voice-to-text keyboards paste) can carry other forms too, and taking those as files lost it.
          const files = event.clipboardData.files
          if (files.length === 0 || props.disabled || event.clipboardData.getData("text/plain").trim()) return
          event.preventDefault()
          add(files)
        }}
        onBlur={(event) => {
          blurredAt.current = Date.now()
          setText(event.currentTarget.value)
        }}
        onKeyDown={(event) => {
          if (menuOpen && !event.nativeEvent.isComposing && menu.current?.handleKey(event)) {
            event.preventDefault()
            return
          }
          if (mentionOpen && !event.nativeEvent.isComposing && mentionMenu.current?.onKeyDown(event)) {
            return
          }
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }}
      />
      <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5">
        <button
          type="button"
          onClick={() => picker.current?.click()}
          disabled={props.disabled || drafts.length >= ATTACHMENT_LIMITS.files}
          title="Attach files"
          aria-label="Attach files"
          className="flex size-8 shrink-0 items-center justify-center rounded-full text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40"
        >
          <Paperclip className="size-4" />
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            if (event.target.files) add(event.target.files)
            event.target.value = ""
          }}
        />
        <div className="min-w-0 flex-1">{props.toolbar}</div>
        <div className="flex shrink-0 items-center gap-1.5">
          {supportsDictation && (
            <button
              type="button"
              onClick={toggleDictation}
              disabled={props.disabled || dictating === "transcribing"}
              aria-pressed={dictating === "recording"}
              aria-label={dictating === "recording" ? "Stop recording" : dictating === "transcribing" ? "Transcribing…" : "Record voice message"}
              title={dictating === "recording" ? "Stop recording" : dictating === "transcribing" ? "Transcribing…" : "Dictate message"}
              className={`flex size-8 items-center justify-center rounded-full transition-colors disabled:opacity-40 ${
                dictating === "recording"
                  ? "animate-pulse bg-red-600 text-white hover:bg-red-500"
                  : "text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              }`}
            >
              {dictating === "transcribing" ? <LoaderCircle className="size-4 animate-spin" /> : dictating === "recording" ? <Square className="size-3 fill-current" /> : <Mic className="size-4" />}
            </button>
          )}
          {props.running && props.onStop && (
            <button
              type="button"
              onClick={props.onStop}
              title="Stop"
              className="flex size-8 items-center justify-center rounded-full bg-zinc-800 text-zinc-200 hover:bg-zinc-700"
            >
              <Square className="size-3.5 fill-current" />
            </button>
          )}
          {props.onVoiceCall && !canSend && dictating === "idle" ? (
            <button
              type="button"
              onClick={props.onVoiceCall}
              disabled={props.disabled || props.voiceCallDisabled}
              aria-label={props.voiceCallTitle ?? "Start voice call"}
              title={props.voiceCallTitle ?? "Start voice call"}
              className="flex size-8 items-center justify-center rounded-full bg-emerald-600 text-white hover:bg-emerald-500 disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              <AudioLines className="size-4" />
            </button>
          ) : (
            <button
              type="button"
              onClick={submit}
              disabled={!canSend}
              title={props.running ? "Queue follow-up" : "Send"}
              className="flex size-8 items-center justify-center rounded-full bg-emerald-600 text-white hover:bg-emerald-500 disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              <ArrowUp className="size-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
})
