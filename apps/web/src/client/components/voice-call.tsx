import { Mic, MicOff, PhoneOff } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { AgentAvatar, CharacterAvatar } from "~/client/components/agent-avatar"
import { type DisplayItem, displayItemsWithStreaming, recordedDisplayItems, type TranscriptState } from "~/client/lib/transcript"
import { type CallReply, type CallSnapshot, VoiceCall } from "~/client/voice/call"
import type { AgentProfile } from "~/shared/agents"
import type { CharacterProfile } from "~/shared/characters"
import { type CustomVoiceSummary, voiceOf } from "~/shared/voice"

export { canCall } from "~/client/voice/call"

export type CallTarget =
  | { readonly kind: "character"; readonly character: CharacterProfile }
  | { readonly kind: "agent"; readonly agent: AgentProfile }
  | { readonly kind: "chat"; readonly id: string; readonly name: string; readonly voice?: string | null }

/** Starts a Reverb-TTS voice call with a sidekick, agent, or chat. Call from a user tap/click. */
export function startCall(
  target: CharacterProfile | CallTarget,
  send: (text: string) => Promise<void>,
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
  const call = new VoiceCall({
    voice: voiceId,
    voiceUpdatedAt: custom?.updatedAt,
    language: custom?.language,
    send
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

const PHASE_LABELS: Record<CallSnapshot["phase"], string> = {
  starting: "Connecting…",
  listening: "Listening",
  thinking: "Thinking…",
  speaking: "Speaking",
  ended: "Call ended",
  failed: "Call ended"
}

/** A call in progress, over the chat: their face/avatar (moves with their voice), what you said, and what they're saying. */
export function VoiceCallPanel({
  call,
  character,
  agent,
  title,
  transcript,
  onEnd
}: {
  call: VoiceCall
  character?: CharacterProfile | null
  agent?: AgentProfile | null
  title?: string
  transcript: TranscriptState
  onEnd: () => void
}) {
  const [snapshot, setSnapshot] = useState(call.state)
  useEffect(() => call.subscribe(setSnapshot), [call])

  const recorded = useMemo(() => recordedDisplayItems(transcript.entries), [transcript.entries])
  const reply = useMemo(() => latestReply(recorded, transcript), [recorded, transcript.streaming, transcript.running])
  useEffect(() => call.reply(reply), [call, reply])

  const { phase } = snapshot

  const face = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (phase !== "speaking") {
      if (face.current) face.current.style.transform = ""
      return
    }
    let frame = 0
    const tick = () => {
      if (face.current) face.current.style.transform = `scale(${1 + call.level() * 0.12})`
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [call, phase])

  useEffect(() => () => call.end(), [call])

  const over = phase === "ended" || phase === "failed"
  const name = character?.name ?? agent?.name ?? title ?? "Dex"
  return (
    <div className="absolute inset-0 z-30 flex flex-col items-center bg-zinc-950/95 px-6 pt-[max(2rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] backdrop-blur-sm">
      <div className="flex min-h-0 w-full max-w-md flex-1 flex-col items-center justify-center gap-6 text-center">
        <div ref={face} className="transition-transform duration-75 will-change-transform">
          {character ? (
            <CharacterAvatar character={character} size={160} mood={phase === "thinking" || phase === "starting" ? "thinking" : "idle"} failed={phase === "failed"} />
          ) : (
            <AgentAvatar icon={agent?.icon ?? "bot"} color={agent?.color ?? "emerald"} size={120} />
          )}
        </div>
        <div>
          <h2 className="text-xl font-semibold text-zinc-100">{name}</h2>
          <p className={`mt-1 text-sm ${phase === "listening" ? "text-emerald-400" : "text-zinc-500"}`} aria-live="polite">
            {snapshot.downloading !== null ? `Downloading Reverb voice… ${Math.round(snapshot.downloading * 100)}%` : snapshot.muted && !over ? "Muted" : PHASE_LABELS[phase]}
          </p>
        </div>
        <div className="min-h-24 w-full space-y-3 text-sm">
          {snapshot.saying && <p className="text-base leading-relaxed text-zinc-100">{snapshot.saying}</p>}
          {snapshot.heard && !snapshot.saying && <p className="leading-relaxed text-zinc-400">“{snapshot.heard}”</p>}
          {snapshot.error && <p className="text-red-400">{snapshot.error}</p>}
        </div>
      </div>
      <div className="flex items-center gap-6">
        {!over && (
          <button
            type="button"
            onClick={() => call.setMuted(!snapshot.muted)}
            aria-pressed={snapshot.muted}
            aria-label={snapshot.muted ? "Unmute" : "Mute"}
            title={snapshot.muted ? "Unmute" : "Mute"}
            className={`flex size-14 items-center justify-center rounded-full ${snapshot.muted ? "bg-zinc-100 text-zinc-900" : "bg-zinc-800 text-zinc-100 hover:bg-zinc-700"}`}
          >
            {snapshot.muted ? <MicOff className="size-6" /> : <Mic className="size-6" />}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            call.end()
            onEnd()
          }}
          aria-label={over ? "Close" : "End call"}
          title={over ? "Close" : "End call"}
          className="flex size-14 items-center justify-center rounded-full bg-red-600 text-white hover:bg-red-500"
        >
          <PhoneOff className="size-6" />
        </button>
      </div>
    </div>
  )
}
