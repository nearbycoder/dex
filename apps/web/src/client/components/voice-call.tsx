import { AudioLines, Hand, LoaderCircle, Mic, MicOff, PhoneOff, SendHorizontal, Square } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { AgentAvatar, CharacterAvatar } from "~/client/components/agent-avatar"
import { type DisplayItem, displayItemsWithStreaming, recordedDisplayItems, type TranscriptState } from "~/client/lib/transcript"
import { useUnsaved } from "~/client/lib/unsaved"
import { type CallReply, type CallSnapshot, VoiceCall } from "~/client/voice/call"
import type { AgentProfile } from "~/shared/agents"
import type { CharacterProfile } from "~/shared/characters"
import { type CustomVoiceSummary, isPresetVoiceId, VOICE_LABELS, voiceOf } from "~/shared/voice"

export { canCall, prewarmVoice } from "~/client/voice/call"

export type CallTarget =
  | { readonly kind: "character"; readonly character: CharacterProfile }
  | { readonly kind: "agent"; readonly agent: AgentProfile }
  | { readonly kind: "chat"; readonly id: string; readonly name: string; readonly voice?: string | null }

/** Resolves the voice id + human-readable label for a call target. */
export function resolveTargetVoice(
  target: CharacterProfile | CallTarget,
  customVoices: ReadonlyArray<CustomVoiceSummary> = []
) {
  const knownIds = new Set(customVoices.map((v) => v.id))
  const voiceId =
    "kind" in target
      ? target.kind === "character"
        ? voiceOf(target.character, knownIds)
        : target.kind === "agent"
          ? voiceOf(target.agent, knownIds)
          : voiceOf({ id: target.id, voice: target.voice }, knownIds)
      : voiceOf(target, knownIds)
  const custom = customVoices.find((v) => v.id === voiceId)
  const label = custom?.name ?? (isPresetVoiceId(voiceId) ? VOICE_LABELS[voiceId] : "Reverb voice")
  return { voiceId, custom, label }
}

/** Starts a Reverb-TTS voice call with a sidekick, agent, or chat. Call from a user tap/click. */
export function startCall(
  target: CharacterProfile | CallTarget,
  send: (text: string) => Promise<void>,
  customVoices: ReadonlyArray<CustomVoiceSummary> = [],
  options: { readonly onInterrupt?: () => void } = {}
) {
  const { voiceId, custom } = resolveTargetVoice(target, customVoices)
  const call = new VoiceCall({
    voice: voiceId,
    voiceUpdatedAt: custom?.updatedAt,
    language: custom?.language,
    send,
    onInterrupt: options.onInterrupt
  })
  void call.start()
  return call
}

/** The reply after your latest message, as the call reads it: its text so far, and whether it's over. */
const latestReply = (recorded: ReadonlyArray<DisplayItem>, transcript: TranscriptState): CallReply | null => {
  const items = displayItemsWithStreaming(recorded, transcript.streaming)
  const lastUser = items.findLastIndex((item) => item.kind === "user")
  const reply = items.slice(lastUser + 1).find((item) => item.kind === "assistant")
  if (!reply || reply.kind !== "assistant") return null
  const text = reply.messages
    .map((message) => message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""))
    .filter(Boolean)
    .join("\n\n")
  return { key: String(reply.messages[0]?.timestamp ?? reply.id), text, done: !transcript.running && !reply.streaming }
}

/** Human-readable status for any tool currently running during a voice call. */
function activeToolLabel(transcript: TranscriptState): string | null {
  const active = Object.values(transcript.tools).find((tool) => tool.status === "running" || tool.status === "pending")
  if (!active) return null
  const name = active.name
  if (name === "web_search") return "Searching the web…"
  if (name === "web_fetch") return "Reading a page…"
  if (name === "app_call" || name === "app_operations") {
    const args = active.args as Record<string, unknown> | undefined
    const op = typeof args?.operation === "string" ? args.operation : ""
    if (op === "app_message_sidekick") return "Messaging another sidekick…"
    if (op.startsWith("app_")) return `Using ${op.slice(4).replace(/_/g, " ")}…`
    return "Working on Dex…"
  }
  if (name.startsWith("vm_")) return "Working on the machine…"
  if (name === "read_file" || name === "write_file" || name === "edit_file") return "Checking files…"
  if (name === "schedule_prompt") return "Setting a schedule…"
  return `Running ${name.replace(/_/g, " ")}…`
}

const PHASE_LABELS: Record<CallSnapshot["phase"], string> = {
  starting: "Getting voice ready…",
  listening: "Listening",
  thinking: "Thinking…",
  speaking: "Speaking",
  ended: "Call ended",
  failed: "Call ended"
}

/** A call in progress, over the chat: live audio-reactive orb/face, conversation strip, push-to-talk / hands-free, instant send & interrupt. */
export function VoiceCallPanel({
  call,
  character,
  agent,
  title,
  voiceLabel,
  transcript,
  onEnd
}: {
  call: VoiceCall
  character?: CharacterProfile | null
  agent?: AgentProfile | null
  title?: string
  voiceLabel?: string
  transcript: TranscriptState
  onEnd: () => void
}) {
  const [snapshot, setSnapshot] = useState(call.state)
  useEffect(() => call.subscribe(setSnapshot), [call])

  const recorded = useMemo(() => recordedDisplayItems(transcript.entries), [transcript.entries])
  const reply = useMemo(() => latestReply(recorded, transcript), [recorded, transcript.streaming, transcript.running])
  const toolActivity = useMemo(() => activeToolLabel(transcript), [transcript.tools])
  useEffect(() => call.reply(reply), [call, reply])

  const { phase, pushToTalk, holding, muted, heard, saying, turns } = snapshot
  const over = phase === "ended" || phase === "failed"
  // A quiet reload after a deploy would hang up.
  useUnsaved(!over)

  // Animate avatar & live mic aura at 60fps when speaking or listening.
  const face = useRef<HTMLDivElement>(null)
  const micRing = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (over) {
      if (face.current) face.current.style.transform = ""
      if (micRing.current) {
        micRing.current.style.transform = "scale(1)"
        micRing.current.style.opacity = "0"
      }
      return
    }
    let frame = 0
    const tick = () => {
      const outLevel = phase === "speaking" ? call.level() : 0
      const inLevel = !muted && (!pushToTalk || holding) && phase !== "speaking" ? call.micLevel() : 0
      if (face.current) {
        const scale = phase === "speaking" ? 1 + outLevel * 0.13 : 1 + inLevel * 0.04
        face.current.style.transform = `scale(${scale.toFixed(4)})`
      }
      if (micRing.current) {
        if (phase === "speaking") {
          micRing.current.style.transform = `scale(${(1.04 + outLevel * 0.24).toFixed(4)})`
          micRing.current.style.opacity = `${Math.min(0.75, 0.18 + outLevel * 0.7).toFixed(3)}`
        } else if (inLevel > 0.02 || holding) {
          micRing.current.style.transform = `scale(${(1.04 + inLevel * 0.28).toFixed(4)})`
          micRing.current.style.opacity = `${Math.min(0.8, 0.22 + inLevel * 0.75).toFixed(3)}`
        } else {
          micRing.current.style.transform = "scale(1.02)"
          micRing.current.style.opacity = phase === "listening" && !muted && !pushToTalk ? "0.14" : "0"
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [call, phase, over, muted, pushToTalk, holding])

  // Keyboard shortcuts on desktop: Space (hold-to-talk, send now, or interrupt), M (mute), Esc (end).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) return
      if (event.key === "Escape") {
        event.preventDefault()
        call.end()
        onEnd()
      } else if (event.key.toLowerCase() === "m" && !over) {
        event.preventDefault()
        call.setMuted(!call.state.muted)
      } else if (event.code === "Space" && !over) {
        event.preventDefault()
        if (call.state.pushToTalk) {
          call.beginHold()
        } else if (call.state.phase === "speaking") {
          call.interrupt()
        } else if (call.state.heard.trim()) {
          call.sendNow()
        }
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space" && call.state.pushToTalk && call.state.holding) {
        event.preventDefault()
        call.endHold()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("keyup", onKeyUp)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("keyup", onKeyUp)
    }
  }, [call, onEnd, over])

  useEffect(() => () => call.end(), [call])

  const name = character?.name ?? agent?.name ?? title ?? "Dex"
  const statusLine =
    snapshot.downloading !== null
      ? `Downloading Reverb voice… ${Math.round(snapshot.downloading * 100)}%`
      : muted && !over
        ? "Muted"
        : phase === "thinking" && toolActivity
          ? toolActivity
          : pushToTalk && phase === "listening"
            ? holding
              ? "Listening — release to send"
              : "Hold mic or Space to talk"
            : PHASE_LABELS[phase]

  const canSendNow = !over && !pushToTalk && !muted && phase === "listening" && Boolean(heard.trim())
  const canInterrupt = !over && (phase === "speaking" || (phase === "thinking" && Boolean(toolActivity)))
  const recentTurns = turns.slice(-3)

  return (
    <div className="absolute inset-0 z-30 flex flex-col items-center bg-zinc-950/96 px-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] backdrop-blur-md">
      {/* Top bar: active voice badge + hands-free / hold-to-talk switcher */}
      <div className="flex w-full max-w-md items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-800/90 bg-zinc-900/80 px-3 py-1 text-xs text-zinc-400">
          <AudioLines className="size-3.5 text-emerald-400" />
          <span className="truncate max-w-44">{voiceLabel ?? "Reverb voice"}</span>
        </span>
        {!over && (
          <button
            type="button"
            onClick={() => call.setPushToTalk(!pushToTalk)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              pushToTalk
                ? "border-emerald-500/60 bg-emerald-950/70 text-emerald-200"
                : "border-zinc-800 bg-zinc-900/80 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
            }`}
            title={pushToTalk ? "Switch to hands-free continuous listening" : "Switch to Hold-to-Talk for instant 0ms send"}
          >
            <Hand className="size-3.5" />
            {pushToTalk ? "Hold to talk" : "Hands-free"}
          </button>
        )}
      </div>

      {/* Center stage: reactive orb/avatar, status, and live captions */}
      <div className="flex min-h-0 w-full max-w-md flex-1 flex-col items-center justify-center gap-5 text-center">
        <div className="relative flex items-center justify-center">
          <div
            ref={micRing}
            aria-hidden
            className={`pointer-events-none absolute -inset-4 rounded-full border-2 transition-colors duration-200 will-change-transform ${
              phase === "speaking"
                ? "border-emerald-400/80 bg-emerald-500/10"
                : holding
                  ? "border-red-400/80 bg-red-500/15"
                  : "border-emerald-400/70 bg-emerald-500/10"
            }`}
            style={{ opacity: 0 }}
          />
          {phase === "thinking" && (
            <div
              aria-hidden
              className="pointer-events-none absolute -inset-3 animate-pulse rounded-full border border-zinc-400/35"
            />
          )}
          <button
            type="button"
            onClick={() => {
              if (phase === "speaking") call.interrupt()
              else if (canSendNow) call.sendNow()
            }}
            disabled={!canSendNow && phase !== "speaking"}
            aria-label={phase === "speaking" ? "Tap to interrupt" : canSendNow ? "Tap to send now" : name}
            className="relative rounded-full focus:outline-none disabled:cursor-default"
          >
            <div ref={face} className="transition-transform duration-75 will-change-transform">
              {character ? (
                <CharacterAvatar character={character} size={156} mood={phase === "thinking" || phase === "starting" ? "thinking" : "idle"} failed={phase === "failed"} />
              ) : (
                <AgentAvatar icon={agent?.icon ?? "bot"} color={agent?.color ?? "emerald"} size={124} />
              )}
            </div>
          </button>
        </div>

        <div className="space-y-1">
          <h2 className="text-xl font-semibold text-zinc-100">{name}</h2>
          <p
            className={`inline-flex items-center justify-center gap-1.5 text-sm ${
              holding
                ? "text-red-400"
                : phase === "listening" && !muted
                  ? "text-emerald-400"
                  : phase === "speaking"
                    ? "text-emerald-300"
                    : "text-zinc-400"
            }`}
            aria-live="polite"
          >
            {phase === "thinking" && <LoaderCircle className="size-3.5 animate-spin" />}
            {statusLine}
          </p>
        </div>

        {/* Live captions + recent turn context */}
        <div className="min-h-28 w-full space-y-2.5 text-sm">
          {saying ? (
            <p className="text-base leading-relaxed font-medium text-zinc-100">{saying}</p>
          ) : heard ? (
            <p className="leading-relaxed text-zinc-300">“{heard}”</p>
          ) : recentTurns.length > 0 ? (
            <div className="space-y-1.5">
              {recentTurns.slice(-2).map((turn) => (
                <p
                  key={turn.id}
                  className={`line-clamp-2 text-xs leading-relaxed ${turn.role === "user" ? "text-zinc-500" : "text-zinc-400"}`}
                >
                  {turn.role === "user" ? `You: ${turn.text}` : turn.text}
                </p>
              ))}
            </div>
          ) : (
            <p className="text-xs text-zinc-500">
              {pushToTalk ? "Press and hold Talk below (or Space) — release to send instantly." : "Start speaking naturally — tap Space or Interrupt anytime."}
            </p>
          )}
          {snapshot.error && <p className="text-red-400">{snapshot.error}</p>}
        </div>

        {/* Instant contextual action pill (0ms send or 1-tap interrupt) */}
        <div className="flex min-h-9 items-center justify-center gap-2">
          {canSendNow && (
            <button
              type="button"
              onClick={() => call.sendNow()}
              className="inline-flex items-center gap-1.5 rounded-full bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-sm hover:bg-emerald-500"
            >
              <SendHorizontal className="size-3.5" />
              Send now
            </button>
          )}
          {canInterrupt && (
            <button
              type="button"
              onClick={() => call.interrupt()}
              className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
            >
              <Square className="size-3 fill-current" />
              Interrupt
            </button>
          )}
        </div>
      </div>

      {/* Bottom control dock */}
      <div className="flex items-center gap-5">
        {!over &&
          (pushToTalk ? (
            <button
              type="button"
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId)
                call.beginHold()
              }}
              onPointerUp={() => call.endHold()}
              onPointerCancel={() => call.endHold()}
              className={`flex h-14 items-center gap-2.5 rounded-full px-6 text-sm font-semibold select-none transition-all ${
                holding
                  ? "scale-105 bg-red-500 text-white shadow-lg shadow-red-500/30"
                  : "bg-emerald-600 text-white hover:bg-emerald-500"
              }`}
            >
              <Mic className="size-5" />
              {holding ? "Release to send" : "Hold to talk"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => call.setMuted(!muted)}
              aria-pressed={muted}
              aria-label={muted ? "Unmute" : "Mute"}
              title={muted ? "Unmute (M)" : "Mute (M)"}
              className={`flex size-14 items-center justify-center rounded-full transition-colors ${
                muted ? "bg-zinc-100 text-zinc-900" : "bg-zinc-800 text-zinc-100 hover:bg-zinc-700"
              }`}
            >
              {muted ? <MicOff className="size-6" /> : <Mic className="size-6" />}
            </button>
          ))}
        <button
          type="button"
          onClick={() => {
            call.end()
            onEnd()
          }}
          aria-label={over ? "Close" : "End call"}
          title={over ? "Close (Esc)" : "End call (Esc)"}
          className="flex size-14 items-center justify-center rounded-full bg-red-600 text-white hover:bg-red-500"
        >
          <PhoneOff className="size-6" />
        </button>
      </div>
    </div>
  )
}
