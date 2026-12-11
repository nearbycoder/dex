import { LoaderCircle, Mic, Play, Plus, Sparkles, Square, Trash2, Upload, Volume2, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { ask } from "~/client/components/confirm-dialog"
import { inputClass } from "~/client/components/ui"
import { useDex } from "~/client/lib/dex"
import { useUnsaved } from "~/client/lib/unsaved"
import { type DecodedClip, decodeAudioClip, startMicRecorder } from "~/client/voice/audio"
import { canUseReverb, cloneVoiceWithReverb, sayOnce, transcribeWithWhisper } from "~/client/voice/call"
import type { WhisperTask } from "~/client/voice/whisper.worker"
import {
  type CustomVoiceSummary,
  isReverbLanguage,
  MAX_VOICE_NAME_CHARS,
  MAX_VOICE_TRANSCRIPT_CHARS,
  PRESET_VOICE_LIST,
  REVERB_LANGUAGE_LABELS,
  REVERB_LANGUAGES,
  REVERB_MAX_SECONDS,
  REVERB_MIN_SECONDS,
  type ReverbLanguage,
  type Voice
} from "~/shared/voice"

interface VoicePickerProps {
  /** Currently selected voice id (Reverb preset id or custom cloned voice id). */
  readonly voice: Voice
  /** Sample line spoken when tapping a voice to preview it. */
  readonly line: string
  readonly onChange: (voice: Voice) => void
}

/**
 * Voice selector & zero-shot voice cloning studio backed by Reverb-TTS + Whisper.
 * Lets the user pick from their cloned personal voices or Reverb's 16 multilingual presets,
 * preview any voice on-device, or upload/record a 3–20 s audio clip to clone a new voice.
 */
export function VoicePicker({ voice, line, onChange }: VoicePickerProps) {
  const { state, stub } = useDex()
  const customVoices = state?.voices ?? []
  const [langFilter, setLangFilter] = useState<ReverbLanguage | "all">("en")
  const [cloningOpen, setCloningOpen] = useState(false)
  const [playing, setPlaying] = useState<{ voice: Voice; stop: () => void; progress: number | null } | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => () => playing?.stop(), [playing])

  const filteredPresets = useMemo(
    () => (langFilter === "all" ? PRESET_VOICE_LIST : PRESET_VOICE_LIST.filter((entry) => entry.language === langFilter)),
    [langFilter]
  )

  const play = (next: Voice, updatedAt?: number, language?: ReverbLanguage) => {
    playing?.stop()
    setError(null)
    if (!canUseReverb()) {
      setError("Voice preview needs WebGPU in this browser (Chrome, Edge, or Safari 26+).")
      return
    }
    const say = sayOnce(
      line,
      next,
      (progress) => setPlaying((current) => (current?.voice === next ? { ...current, progress } : current)),
      { voiceUpdatedAt: updatedAt, language }
    )
    setPlaying({ voice: next, stop: say.stop, progress: null })
    say.done
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setPlaying((current) => (current?.stop === say.stop ? null : current)))
  }

  const removeCustom = async (item: CustomVoiceSummary) => {
    if (!(await ask({ title: `Delete voice “${item.name}”?`, body: "Sidekicks and agents using it will switch back to an automatic voice.", confirm: "Delete" }))) return
    try {
      await stub.deleteVoice(item.id)
      if (voice === item.id) onChange("en_female_narrator")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <div className="space-y-4">
      {/* Custom cloned voices */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Your cloned voices</span>
          <button
            type="button"
            onClick={() => setCloningOpen((open) => !open)}
            className="inline-flex items-center gap-1.5 rounded-full border border-emerald-600/60 bg-emerald-950/40 px-2.5 py-1 text-xs font-medium text-emerald-200 hover:bg-emerald-900/50"
          >
            {cloningOpen ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
            {cloningOpen ? "Close studio" : "Clone a voice"}
          </button>
        </div>

        {cloningOpen && (
          <VoiceCloneStudio
            onCreated={(created) => {
              onChange(created.id)
              setCloningOpen(false)
              play(created.id, created.updatedAt, created.language)
            }}
            onCancel={() => setCloningOpen(false)}
          />
        )}

        {customVoices.length > 0 ? (
          <div className="grid gap-2 sm:grid-cols-2">
            {customVoices.map((item) => {
              const selected = voice === item.id
              const busy = playing?.voice === item.id
              return (
                <div
                  key={item.id}
                  className={`group flex items-center gap-2 rounded-lg border px-3 py-2 text-sm ${
                    selected ? "border-emerald-600/70 bg-emerald-950/40 text-emerald-100" : "border-zinc-800 text-zinc-200 hover:border-zinc-700"
                  }`}
                >
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      onChange(item.id)
                      if (busy) playing.stop()
                      else play(item.id, item.updatedAt, item.language)
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {busy ? <Square className="size-3.5 shrink-0" /> : <Sparkles className="size-4 shrink-0 text-emerald-400" />}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{item.name}</span>
                      <span className="block truncate text-[11px] text-zinc-500">
                        {REVERB_LANGUAGE_LABELS[item.language]} · {item.duration.toFixed(1)}s
                      </span>
                    </span>
                    {busy && playing.progress !== null && playing.progress < 1 && (
                      <span className="text-xs text-zinc-400">{Math.round(playing.progress * 100)}%</span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void removeCustom(item)}
                    title={`Delete ${item.name}`}
                    aria-label={`Delete ${item.name}`}
                    className="rounded p-1 text-zinc-500 opacity-70 hover:bg-zinc-800 hover:text-red-400 hover:opacity-100"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          !cloningOpen && (
            <p className="text-xs text-zinc-500">
              Upload a 3–20 second voice recording (or record one) to clone your own voice with Whisper + Reverb-TTS. Syncs automatically to iOS, Android, and Web.
            </p>
          )
        )}
      </div>

      {/* Reverb built-in presets */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Reverb presets</span>
          <div className="flex flex-wrap gap-1">
            {(["en", ...REVERB_LANGUAGES.filter((l) => l !== "en"), "all"] as const).map((code) => (
              <button
                key={code}
                type="button"
                onClick={() => setLangFilter(code)}
                className={`rounded-full px-2 py-0.5 text-[11px] ${
                  langFilter === code ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {code === "all" ? "All" : code.toUpperCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {filteredPresets.map((option) => {
            const selected = voice === option.id
            const busy = playing?.voice === option.id
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  onChange(option.id)
                  if (busy) playing.stop()
                  else play(option.id, undefined, option.language)
                }}
                className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm ${
                  selected ? "border-emerald-600/70 bg-emerald-950/40 text-emerald-100" : "border-zinc-800 text-zinc-200 hover:border-zinc-700"
                }`}
              >
                {busy ? <Square className="size-3.5 shrink-0" /> : <Volume2 className="size-4 shrink-0 text-zinc-500" />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{option.label}</span>
                  <span className="block truncate text-[11px] text-zinc-500">{option.style}</span>
                </span>
                {busy && playing.progress !== null && playing.progress < 1 && (
                  <span className="text-xs text-zinc-400">{Math.round(playing.progress * 100)}%</span>
                )}
              </button>
            )
          })}
        </div>
      </div>

      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  )
}

function VoiceCloneStudio({ onCreated, onCancel }: { onCreated: (voice: CustomVoiceSummary) => void; onCancel: () => void }) {
  const { stub } = useDex()
  const fileInput = useRef<HTMLInputElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const [name, setName] = useState("")
  const [language, setLanguage] = useState<ReverbLanguage>("en")
  const [task, setTask] = useState<WhisperTask>("transcribe")
  const [transcript, setTranscript] = useState("")
  const [clip, setClip] = useState<DecodedClip | null>(null)
  const [clipUrl, setClipUrl] = useState<string | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [recording, setRecording] = useState<{ stop: () => Promise<Blob>; cancel: () => void; seconds: number } | null>(null)
  const [stage, setStage] = useState<null | { kind: "decoding" | "whisper" | "encoding" | "saving"; progress: number | null }>(null)
  const [error, setError] = useState<string | null>(null)
  // A recording, or a clip not yet saved as a voice: a quiet reload after a deploy would lose it.
  useUnsaved(Boolean(recording || clip || stage))

  useEffect(() => {
    return () => {
      if (clipUrl) URL.revokeObjectURL(clipUrl)
    }
  }, [clipUrl])

  useEffect(() => {
    if (!recording) return
    const interval = setInterval(() => {
      setRecording((curr) => (curr ? { ...curr, seconds: Math.min(REVERB_MAX_SECONDS, curr.seconds + 1) } : null))
    }, 1000)
    return () => clearInterval(interval)
  }, [recording !== null])

  const runWhisper = async (decoded: DecodedClip, lang: ReverbLanguage, mode: WhisperTask) => {
    setError(null)
    setStage({ kind: "whisper", progress: null })
    try {
      const result = await transcribeWithWhisper(
        decoded.samples16k,
        { language: mode === "translate" ? "auto" : lang, task: mode },
        (progress) => setStage((curr) => (curr?.kind === "whisper" ? { ...curr, progress } : curr))
      )
      setTranscript(result.text)
      if (result.language && isReverbLanguage(result.language)) setLanguage(result.language)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setStage(null)
    }
  }

  const loadBlob = async (blob: Blob, label: string) => {
    setError(null)
    setStage({ kind: "decoding", progress: null })
    try {
      const decoded = await decodeAudioClip(blob, { maxSeconds: REVERB_MAX_SECONDS })
      if (clipUrl) URL.revokeObjectURL(clipUrl)
      setClipUrl(URL.createObjectURL(blob))
      setClip(decoded)
      setFileName(label)
      if (!name.trim()) {
        const clean = label.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, MAX_VOICE_NAME_CHARS)
        if (clean && clean !== "Recording") setName(clean)
      }
      await runWhisper(decoded, language, task)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't read that audio file.")
      setStage(null)
    }
  }

  const toggleRecord = async () => {
    if (recording) {
      const active = recording
      setRecording(null)
      const blob = await active.stop()
      await loadBlob(blob, "Recording")
      return
    }
    setError(null)
    try {
      const rec = await startMicRecorder(REVERB_MAX_SECONDS)
      setRecording({ ...rec, seconds: 0 })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Microphone access was denied.")
    }
  }

  const save = async () => {
    if (!clip || !name.trim() || !transcript.trim()) return
    setError(null)
    if (!canUseReverb()) {
      setError("Voice cloning in the browser needs WebGPU (Chrome, Edge, or Safari 26+). You can also clone voices in the Dex iOS or Android app.")
      return
    }
    setStage({ kind: "encoding", progress: null })
    try {
      const encoded = await cloneVoiceWithReverb(clip.samples24k, transcript.trim(), language, (progress) =>
        setStage((curr) => (curr?.kind === "encoding" ? { ...curr, progress } : curr))
      )
      setStage({ kind: "saving", progress: null })
      const created = await stub.saveVoice({
        name: name.trim(),
        language: encoded.language,
        transcript: encoded.transcript,
        frames: encoded.frames,
        speechFrames: encoded.speechFrames,
        codesB64: encoded.codesB64
      })
      onCreated(created)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setStage(null)
    }
  }

  const busy = stage !== null

  return (
    <div className="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
      <div className="space-y-1">
        <p className="text-sm font-medium text-zinc-100">Clone a personal voice</p>
        <p className="text-xs text-zinc-400">
          Upload a clean {REVERB_MIN_SECONDS}–{REVERB_MAX_SECONDS}s recording (WAV, MP3, M4A, OGG, WebM) or record yourself. Whisper transcribes it on-device and Reverb encodes it so it syncs everywhere.
        </p>
      </div>

      <input
        ref={fileInput}
        type="file"
        accept="audio/*,.wav,.mp3,.m4a,.aac,.ogg,.webm,.flac"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ""
          if (file) void loadBlob(file, file.name)
        }}
      />

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy || Boolean(recording)}
          onClick={() => fileInput.current?.click()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
        >
          <Upload className="size-3.5" />
          Upload audio file
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void toggleRecord()}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium ${
            recording
              ? "border-red-500/70 bg-red-950/60 text-red-200 hover:bg-red-900/60"
              : "border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800"
          } disabled:opacity-50`}
        >
          {recording ? <Square className="size-3.5" /> : <Mic className="size-3.5" />}
          {recording ? `Stop (${recording.seconds}s / ${REVERB_MAX_SECONDS}s)` : "Record voice"}
        </button>
      </div>

      {clip && (
        <div className="space-y-3 rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="truncate font-medium text-zinc-200">{fileName ?? "Audio clip"}</span>
            <span className="shrink-0 text-zinc-400">
              {clip.duration.toFixed(1)}s{clip.trimmed ? ` (trimmed from ${clip.originalDuration.toFixed(1)}s)` : ""}
            </span>
          </div>
          {/* Waveform preview */}
          <div className="flex h-10 items-center gap-0.5 px-1" aria-hidden="true">
            {clip.peaks.map((peak, index) => (
              <div
                key={index}
                className="flex-1 rounded-full bg-emerald-500/60"
                style={{ height: `${Math.max(12, Math.round(peak * 100))}%` }}
              />
            ))}
          </div>
          {clipUrl && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const el = audioRef.current
                  if (!el) return
                  if (el.paused) void el.play()
                  else el.pause()
                }}
                className="inline-flex items-center gap-1 text-xs text-emerald-400 hover:text-emerald-300"
              >
                <Play className="size-3" /> Play sample
              </button>
              <audio ref={audioRef} src={clipUrl} className="hidden" />
              {clip.duration > 15 && (
                <span className="text-[11px] text-amber-400/90">Tip: 5–12s clips give the cleanest clone quality.</span>
              )}
            </div>
          )}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className="mb-1 block text-xs text-zinc-400">Voice name</label>
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="My voice"
            maxLength={MAX_VOICE_NAME_CHARS}
            className={inputClass}
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-zinc-400">Spoken language</label>
          <select
            value={language}
            onChange={(event) => {
              const next = event.target.value
              if (isReverbLanguage(next)) setLanguage(next)
            }}
            className={inputClass}
          >
            {REVERB_LANGUAGES.map((code) => (
              <option key={code} value={code}>
                {REVERB_LANGUAGE_LABELS[code]}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs text-zinc-400">Transcript (required by Reverb-TTS — verify word for word)</label>
          {clip && (
            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-md border border-zinc-800 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setTask("transcribe")}
                  className={`rounded px-2 py-0.5 ${task === "transcribe" ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
                >
                  Transcribe
                </button>
                <button
                  type="button"
                  onClick={() => setTask("translate")}
                  className={`rounded px-2 py-0.5 ${task === "translate" ? "bg-zinc-800 text-zinc-100" : "text-zinc-500 hover:text-zinc-300"}`}
                >
                  Translate → EN
                </button>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runWhisper(clip, language, task)}
                className="text-xs text-emerald-400 hover:text-emerald-300 disabled:opacity-50"
              >
                Run Whisper
              </button>
            </div>
          )}
        </div>
        <textarea
          value={transcript}
          onChange={(event) => setTranscript(event.target.value)}
          rows={3}
          maxLength={MAX_VOICE_TRANSCRIPT_CHARS}
          placeholder="Upload or record audio to auto-transcribe with Whisper, or type the exact words spoken…"
          className={`${inputClass} leading-relaxed`}
        />
      </div>

      {stage && (
        <div className="flex items-center gap-2 text-xs text-emerald-300">
          <LoaderCircle className="size-3.5 animate-spin" />
          <span>
            {stage.kind === "decoding" && "Decoding audio…"}
            {stage.kind === "whisper" &&
              (stage.progress !== null && stage.progress < 1
                ? `Downloading Whisper model… ${Math.round(stage.progress * 100)}%`
                : "Transcribing with Whisper…")}
            {stage.kind === "encoding" &&
              (stage.progress !== null && stage.progress < 1
                ? `Downloading Reverb voice encoder… ${Math.round(stage.progress * 100)}%`
                : "Encoding voice with Reverb…")}
            {stage.kind === "saving" && "Saving cloned voice…"}
          </span>
        </div>
      )}

      {error && <p className="text-xs text-red-400">{error}</p>}

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy || !clip || !name.trim() || !transcript.trim()}
          onClick={() => void save()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:bg-zinc-800 disabled:text-zinc-500"
        >
          {busy && <LoaderCircle className="size-3.5 animate-spin" />}
          Clone & save voice
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg px-3 py-2 text-xs text-zinc-400 hover:text-zinc-200"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
