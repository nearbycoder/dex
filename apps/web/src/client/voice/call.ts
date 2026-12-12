import {
  endOfTurnDelay,
  finished,
  isShortPhrase,
  pauseAfter,
  phraseStream,
  type ReverbLanguage,
  SHORT_PHRASE_HOLD_MS,
  sentences,
  type Voice,
  VOICE_SAMPLE_RATE
} from "~/shared/voice"
import { decodeForWhisper, type MicRecording, startMicRecorder } from "./audio"
import type { ReverbReply, ReverbRequest } from "./reverb.worker"
import type { WhisperReply, WhisperRequest, WhisperTask } from "./whisper.worker"

/**
 * Voice calls, voice cloning, and Whisper transcription in the browser:
 * - Speech synthesis runs Reverb-TTS on WebGPU via ruNNtime + Verbalis in `reverb.worker.ts` (cached in OPFS).
 * - Voice cloning encodes a 3–20 s recording with Reverb's Higgs Audio v2 encoder on demand in `reverb.worker.ts`.
 * - Whisper (`whisper.worker.ts`) transcribes or translates uploaded/recorded voice clips on demand (WebGPU/WASM).
 */
export type CallPhase = "starting" | "listening" | "thinking" | "speaking" | "ended" | "failed"

export interface CallTurn {
  readonly id: number
  readonly role: "user" | "assistant"
  readonly text: string
}

export interface CallSnapshot {
  readonly phase: CallPhase
  /** What you're saying now (recognition's running guess), or just said. */
  readonly heard: string
  /** The phrase they're saying. */
  readonly saying: string
  readonly muted: boolean
  /** Hold-to-talk mode: hold button (or Space) to talk and release to send with zero silence wait. */
  readonly pushToTalk: boolean
  /** True while the user is actively holding to record in push-to-talk mode. */
  readonly holding: boolean
  /** Recent back-and-forth conversation turns on this call. */
  readonly turns: ReadonlyArray<CallTurn>
  /** The voice model's on-demand download, 0 to 1, while it's under way. */
  readonly downloading: number | null
  readonly error: string | null
}

/** The reply after your latest words, as the chat has it now. `key` changes when a new reply starts. */
export interface CallReply {
  readonly key: string
  readonly text: string
  readonly done: boolean
}

export interface ClonedVoiceEncoded {
  readonly codesB64: string
  readonly frames: number
  readonly speechFrames: number
  readonly duration: number
  readonly language: ReverbLanguage
  readonly transcript: string
}

// The Web Speech API's recognition, which TypeScript's DOM types leave out (Chrome and Safari prefix it).
interface Recognition extends EventTarget {
  lang: string
  continuous: boolean
  interimResults: boolean
  start(): void
  stop(): void
  abort(): void
  onresult: ((event: { resultIndex: number; results: RecognitionResults }) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  onspeechstart: (() => void) | null
}
type RecognitionClass = new () => Recognition

const recognitionClass = (): RecognitionClass | undefined => {
  if (typeof window === "undefined") return undefined
  const scope = window as unknown as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass }
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition
}

export const hasWebGpu = () => typeof navigator !== "undefined" && "gpu" in navigator

/** Whether this browser can run voice calls (speech recognition + WebGPU Reverb-TTS + AudioContext). */
export const canCall = () => Boolean(recognitionClass()) && typeof Worker !== "undefined" && typeof AudioContext !== "undefined" && hasWebGpu()

/** Whether this browser can run Reverb-TTS voice synthesis / cloning (WebGPU + Worker). */
export const canUseReverb = () => typeof Worker !== "undefined" && typeof AudioContext !== "undefined" && hasWebGpu()

/** Whether this browser can record/dictate voice messages in the chat composer. */
export const canDictate = () =>
  Boolean(recognitionClass()) || (typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia) && typeof MediaRecorder !== "undefined")

/** How soon recognition starts again after a session ends by itself (a long silence, its time limit). */
const RELISTEN_MS = 150
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []
const tokens = (text: string) => text.trim().split(/\s+/).filter(Boolean)

type RecognitionResults = ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>

// ── Shared Reverb Web Worker ──────────────────────────────────────────────────

let reverbWorker: Worker | undefined
let reverbTtsReady: Promise<void> | undefined
let nextWorkerGeneration = 1
const reverbListeners = new Set<(reply: ReverbReply) => void>()

const ensureReverbWorker = () => {
  if (!reverbWorker) {
    const next = new Worker(new URL("./reverb.worker.ts", import.meta.url), { type: "module" })
    next.onmessage = ({ data }: MessageEvent<ReverbReply>) => {
      for (const listener of reverbListeners) listener(data)
    }
    next.onerror = (event) => {
      const message = event.message || "The Reverb voice engine crashed."
      for (const listener of [...reverbListeners]) listener({ type: "error", message })
      next.terminate()
      if (reverbWorker === next) {
        reverbWorker = undefined
        reverbTtsReady = undefined
      }
    }
    reverbWorker = next
  }
  return reverbWorker
}

/** The pre-warm's listener while one is waiting for the worker's answer. */
let prewarming: ((reply: ReverbReply) => void) | null = null
/** Cached OPFS check so opening chats doesn't spawn the 1.1 MB reverb.worker.ts unless voice weights are downloaded. */
let cachedWeightsCheck: Promise<boolean> | null = null

async function hasOpfsReverbWeights(): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return false
  try {
    const root = await navigator.storage.getDirectory()
    const dir = (await root.getDirectoryHandle("dex-reverb", { create: false })) as FileSystemDirectoryHandle & {
      keys?: () => AsyncIterable<string>
    }
    if (!dir.keys) return false
    let hasModel = false
    let hasCodec = false
    for await (const name of dir.keys()) {
      if (name.includes("reverb-runntime-int4")) hasModel = true
      if (name.includes("reverb-codec-combined")) hasCodec = true
      if (hasModel && hasCodec) return true
    }
    return false
  } catch {
    return false
  }
}

/**
 * Silently pre-warms Reverb-TTS on WebGPU ONLY if weights are already cached in OPFS (zero unrequested download).
 * Checks OPFS on the main thread first so chats without cached weights never download or boot the 1.1 MB worker.
 */
export function prewarmVoice(voiceId?: string, voiceUpdatedAt?: number) {
  if (!canUseReverb()) return
  if (reverbWorker && reverbTtsReady) {
    if (voiceId) reverbWorker.postMessage({ type: "load-tts", voiceId, voiceUpdatedAt } satisfies ReverbRequest)
    return
  }
  const check = (cachedWeightsCheck ??= hasOpfsReverbWeights())
  void check.then((cached) => {
    if (!cached) return
    const worker = ensureReverbWorker()
    if (reverbTtsReady) {
      if (voiceId) worker.postMessage({ type: "load-tts", voiceId, voiceUpdatedAt } satisfies ReverbRequest)
      return
    }
    // One listener however many pages ask meanwhile; it goes with the worker's answer (`not-cached` when there's nothing to load).
    if (!prewarming) {
      const listener = (reply: ReverbReply) => {
        if (reply.type === "ready") reverbTtsReady ??= Promise.resolve()
        else if (reply.type !== "not-cached" && !(reply.type === "error" && reply.id === undefined)) return
        reverbListeners.delete(listener)
        if (prewarming === listener) prewarming = null
      }
      prewarming = listener
      reverbListeners.add(listener)
    }
    worker.postMessage({ type: "prewarm-if-cached", voiceId, voiceUpdatedAt } satisfies ReverbRequest)
  })
}

/** Shared Reverb TTS worker, loaded lazily on demand and kept warm between calls. */
const speechWorker = (onProgress: (fraction: number) => void, warmVoice?: { voiceId: string; voiceUpdatedAt?: number }) => {
  cachedWeightsCheck = null
  const worker = ensureReverbWorker()
  if (reverbTtsReady && warmVoice) {
    // Model is already loaded, but warm the active voice reference in the background.
    worker.postMessage({ type: "load-tts", voiceId: warmVoice.voiceId, voiceUpdatedAt: warmVoice.voiceUpdatedAt } satisfies ReverbRequest)
  }
  reverbTtsReady ??= new Promise<void>((resolve, reject) => {
    const listener = (reply: ReverbReply) => {
      if (reply.type === "progress" && reply.stage === "tts" && reply.total) onProgress(Math.min(1, reply.loaded / reply.total))
      if (reply.type === "ready") resolve()
      if (reply.type === "error" && reply.id === undefined) reject(new Error(reply.message))
      if (reply.type === "ready" || (reply.type === "error" && reply.id === undefined)) reverbListeners.delete(listener)
    }
    reverbListeners.add(listener)
    worker.postMessage({ type: "load-tts", voiceId: warmVoice?.voiceId, voiceUpdatedAt: warmVoice?.voiceUpdatedAt } satisfies ReverbRequest)
  }).catch((error: unknown) => {
    reverbTtsReady = undefined
    throw error
  })
  return { worker, ready: reverbTtsReady }
}

// ── Shared Whisper Web Worker ─────────────────────────────────────────────────

let whisperWorker: Worker | undefined
const whisperListeners = new Set<(reply: WhisperReply) => void>()

const ensureWhisperWorker = () => {
  if (!whisperWorker) {
    const next = new Worker(new URL("./whisper.worker.ts", import.meta.url), { type: "module" })
    next.onmessage = ({ data }: MessageEvent<WhisperReply>) => {
      for (const listener of whisperListeners) listener(data)
    }
    next.onerror = (event) => {
      const message = event.message || "The Whisper transcription engine crashed."
      for (const listener of [...whisperListeners]) listener({ type: "error", message })
      next.terminate()
      if (whisperWorker === next) whisperWorker = undefined
    }
    whisperWorker = next
  }
  return whisperWorker
}

let nextRequest = 1

/**
 * Transcribes or translates a 16 kHz mono audio clip on-device with Whisper.
 * Downloads Whisper ONNX weights on demand through Dex's proxy and caches them in the browser.
 */
export function transcribeWithWhisper(
  samples16k: Float32Array,
  options: { language?: ReverbLanguage | "auto"; task?: WhisperTask } = {},
  onProgress: (fraction: number) => void = () => undefined
): Promise<{ text: string; language?: string }> {
  const worker = ensureWhisperWorker()
  const id = nextRequest++
  const copy = new Float32Array(samples16k)
  return new Promise((resolve, reject) => {
    const listener = (reply: WhisperReply) => {
      if (reply.type === "progress" && reply.total > 0) {
        onProgress(Math.min(1, reply.loaded / reply.total))
        return
      }
      if (reply.type === "error" && (reply.id === undefined || reply.id === id)) {
        whisperListeners.delete(listener)
        reject(new Error(reply.message))
        return
      }
      if (reply.type === "result" && reply.id === id) {
        whisperListeners.delete(listener)
        resolve({ text: reply.text, language: reply.language })
      }
    }
    whisperListeners.add(listener)
    worker.postMessage(
      {
        type: "transcribe",
        id,
        samples16k: copy,
        language: options.language ?? "auto",
        task: options.task ?? "transcribe"
      } satisfies WhisperRequest,
      [copy.buffer]
    )
  })
}

/**
 * Encodes a 3–20 s 24 kHz mono recording + transcript into compact Reverb codec codes on-device.
 * Downloads Reverb's Higgs Audio v2 encoder on demand and caches it in OPFS.
 */
export function cloneVoiceWithReverb(
  samples24k: Float32Array,
  transcript: string,
  language: ReverbLanguage,
  onProgress: (fraction: number) => void = () => undefined
): Promise<ClonedVoiceEncoded> {
  const worker = ensureReverbWorker()
  const id = nextRequest++
  const copy = new Float32Array(samples24k)
  return new Promise((resolve, reject) => {
    const listener = (reply: ReverbReply) => {
      if (reply.type === "progress" && reply.stage === "encoder" && reply.total > 0) {
        onProgress(Math.min(1, reply.loaded / reply.total))
        return
      }
      if (reply.type === "error" && (reply.id === undefined || reply.id === id)) {
        reverbListeners.delete(listener)
        reject(new Error(reply.message))
        return
      }
      if (reply.type === "cloned" && reply.id === id) {
        reverbListeners.delete(listener)
        resolve({
          codesB64: reply.codesB64,
          frames: reply.frames,
          speechFrames: reply.speechFrames,
          duration: reply.duration,
          language: reply.language,
          transcript: reply.transcript
        })
      }
    }
    reverbListeners.add(listener)
    worker.postMessage(
      { type: "clone", id, samples24k: copy, transcript, language } satisfies ReverbRequest,
      [copy.buffer]
    )
  })
}

// ── Live Voice Call ───────────────────────────────────────────────────────────

export class VoiceCall {
  private snapshot: CallSnapshot = {
    phase: "starting",
    heard: "",
    saying: "",
    muted: false,
    pushToTalk: false,
    holding: false,
    turns: [],
    downloading: null,
    error: null
  }
  private readonly audio = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE })
  private readonly output: AnalyserNode
  private readonly levelBuffer = new Uint8Array(512)
  private micAnalyser: AnalyserNode | null = null
  private micStream: MediaStream | null = null
  private readonly micBuffer = new Uint8Array(256)
  private readonly playing = new Set<AudioBufferSourceNode>()
  private playAt = 0
  private recognition: Recognition | null = null
  /**
   * One recognition session hears the whole call (restarting it at each turn would miss the words said meanwhile):
   * its results from `turnFrom` on are what you're saying now, less the first `turnSkip` words, which an earlier turn
   * already took while recognition was still settling on them.
   */
  private turnFrom = 0
  private turnSkip = 0
  /** The session's latest results: how many, where the still-changing ones start, and their words. */
  private session = { length: 0, pendingFrom: 0, pendingWords: 0 }
  /** Whether each settled result was their own voice coming back through the microphone (decided once, by index). */
  private readonly echoes = new Map<number, boolean>()
  /** What an earlier session (it ended by itself) heard that's still part of what you're saying. */
  private carried = ""
  private finalText = ""
  private interim = ""
  /** Your words so far, and when they last changed: a turn ends a pause after that. */
  private lastWords = ""
  private lastWordsAt = 0
  private turnTimer: ReturnType<typeof setTimeout> | undefined
  /** Bumped when they're cut off: work for an older reply is dropped. */
  private generation = 0
  private workerGeneration = nextWorkerGeneration++
  private nextTurnId = 1
  private activeAssistantTurnId: number | null = null
  private readonly captionTimers = new Set<ReturnType<typeof setTimeout>>()
  private speech = Promise.resolve()
  private pending = 0
  /** A short phrase waiting a moment to be read with the next one, so it isn't read alone. */
  private held = ""
  private heldTimer: ReturnType<typeof setTimeout> | undefined
  /** The phrase queued last: the next one starts the pause its end calls for after it. */
  private lastPhrase = ""
  private stream = phraseStream()
  private replyKey: string | null = null
  private unsaid: string | null = null
  private seenChat = false
  private replyDone = true
  private waitingForReply = false
  /** What they said in the last while, so the microphone hearing the speaker isn't taken for you. */
  private recentlySaid: Array<{ words: string[]; at: number }> = []

  private readonly listeners = new Set<(snapshot: CallSnapshot) => void>()

  constructor(
    private readonly options: {
      readonly voice: Voice
      readonly voiceUpdatedAt?: number
      readonly language?: ReverbLanguage
      readonly send: (text: string) => Promise<void>
      readonly onInterrupt?: () => void
    }
  ) {
    this.output = this.audio.createAnalyser()
    this.output.fftSize = 512
    this.output.connect(this.audio.destination)
  }

  get state() {
    return this.snapshot
  }

  /** Calls `listener` whenever the call's state changes; returns the way to stop. */
  subscribe(listener: (snapshot: CallSnapshot) => void) {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  private isOver() {
    return this.snapshot.phase === "ended" || this.snapshot.phase === "failed"
  }

  /** Starts the call. Call it from a tap or click: browsers allow sound and the microphone only then. */
  async start() {
    void this.audio.resume()
    void this.startMicMeter()
    this.listen()
    try {
      const { ready } = speechWorker(
        (fraction) => this.update({ downloading: fraction }),
        { voiceId: this.options.voice, voiceUpdatedAt: this.options.voiceUpdatedAt }
      )
      await ready
      if (this.isOver()) return
      // A reply may have started speaking while the voice downloaded.
      this.update({
        downloading: null,
        phase: this.playing.size ? "speaking" : this.speaking() || this.waitingForReply || !this.replyDone ? "thinking" : "listening"
      })
      this.playCue("ready")
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error))
    }
  }

  /** The reply after your latest words; call it whenever the chat changes. */
  reply(reply: CallReply | null) {
    if (this.isOver()) return
    const first = !this.seenChat
    this.seenChat = true
    if (!reply) return
    if (reply.key === this.unsaid) return
    if (reply.key !== this.replyKey) {
      this.replyKey = reply.key
      this.stream = phraseStream()
      this.activeAssistantTurnId = null
      // A short phrase the last message ended on is still theirs to say, before this one.
      this.flushHeld()
      if (first) {
        this.unsaid = reply.key
        return
      }
    }
    this.replyDone = reply.done
    const phrases = reply.done ? [...this.stream.take(reply.text), ...this.stream.rest(reply.text)] : this.stream.take(reply.text)
    if (phrases.length || reply.done) this.waitingForReply = false
    for (const phrase of phrases) this.queuePhrase(phrase)
    if (reply.done) this.flushHeld()
    this.settle()
  }

  setMuted(muted: boolean) {
    if (muted) {
      clearTimeout(this.turnTimer)
      this.takeHeard()
      this.update({ muted: true, holding: false, heard: "" })
      const recognition = this.recognition
      this.recognition = null
      recognition?.abort()
    } else {
      this.update({ muted: false })
      if (!this.snapshot.pushToTalk || this.snapshot.holding) this.listen()
    }
  }

  /** Switches between hands-free (automatic turn detection) and hold-to-talk (release to send instantly at 0ms). */
  setPushToTalk(enabled: boolean) {
    if (this.isOver() || this.snapshot.pushToTalk === enabled) return
    clearTimeout(this.turnTimer)
    this.takeHeard()
    this.update({ pushToTalk: enabled, holding: false, heard: "" })
    if (enabled) {
      const recognition = this.recognition
      this.recognition = null
      recognition?.abort()
    } else if (!this.snapshot.muted) {
      this.listen()
    }
  }

  /** Starts holding to talk (in push-to-talk mode): cuts off any playing reply and listens until release. */
  beginHold() {
    if (this.isOver() || this.snapshot.muted || !this.snapshot.pushToTalk || this.snapshot.holding) return
    clearTimeout(this.turnTimer)
    this.takeHeard()
    this.cutOff(true)
    this.update({ holding: true, heard: "", saying: "", phase: "listening" })
    this.listen()
  }

  /** Releases hold-to-talk: sends what was heard right away with zero silence timeout. */
  endHold() {
    if (!this.snapshot.holding) return
    this.update({ holding: false })
    if (this.heardText()) {
      this.endTurn()
    } else {
      const recognition = this.recognition
      this.recognition = null
      recognition?.abort()
    }
  }

  /** Flushes whatever you've said so far immediately without waiting for the silence timer. */
  sendNow() {
    if (this.isOver()) return
    if (this.heardText()) this.endTurn()
  }

  /** Cuts off the agent's current reply immediately (silences audio, cancels pending TTS chunks, and aborts the server run). */
  interrupt() {
    if (this.isOver()) return
    this.cutOff(true)
  }

  /** Stops everything. */
  end() {
    this.update({ phase: "ended", holding: false })
    this.generation++
    this.cancelWorkerSpeech()
    clearTimeout(this.turnTimer)
    this.dropHeld()
    this.silence()
    const recognition = this.recognition
    this.recognition = null
    recognition?.abort()
    this.stopMicMeter()
    void this.audio.close().catch(() => undefined)
  }

  /** How loud they are right now, 0 to 1, for the face. */
  level() {
    if (!this.playing.size) return 0
    this.output.getByteTimeDomainData(this.levelBuffer)
    let sum = 0
    for (const value of this.levelBuffer) sum += ((value - 128) / 128) ** 2
    return Math.min(1, Math.sqrt(sum / this.levelBuffer.length) * 4)
  }

  /** How loud your microphone is right now, 0 to 1, for live acoustic feedback. */
  micLevel() {
    if (!this.micAnalyser || this.snapshot.muted || this.isOver()) return 0
    if (this.snapshot.pushToTalk && !this.snapshot.holding) return 0
    this.micAnalyser.getByteTimeDomainData(this.micBuffer)
    let sum = 0
    for (const value of this.micBuffer) sum += ((value - 128) / 128) ** 2
    return Math.min(1, Math.sqrt(sum / this.micBuffer.length) * 5)
  }

  private async startMicMeter() {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || this.isOver()) return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
      if (this.isOver()) {
        for (const t of stream.getTracks()) t.stop()
        return
      }
      this.micStream = stream
      const source = this.audio.createMediaStreamSource(stream)
      const analyser = this.audio.createAnalyser()
      analyser.fftSize = 256
      source.connect(analyser)
      this.micAnalyser = analyser
    } catch {
      // Optional meter: speech recognition continues normally even without a separate stream.
    }
  }

  private stopMicMeter() {
    this.micAnalyser = null
    if (this.micStream) {
      for (const t of this.micStream.getTracks()) t.stop()
      this.micStream = null
    }
  }

  /** Plays a gentle, ultra-short synthesized acoustic cue (tactile feedback for send / ready). */
  private playCue(kind: "send" | "ready") {
    if (this.isOver() || this.audio.state === "closed") return
    try {
      const now = this.audio.currentTime
      const osc = this.audio.createOscillator()
      const gain = this.audio.createGain()
      osc.type = "sine"
      if (kind === "send") {
        osc.frequency.setValueAtTime(520, now)
        osc.frequency.exponentialRampToValueAtTime(660, now + 0.04)
      } else {
        osc.frequency.setValueAtTime(440, now)
        osc.frequency.exponentialRampToValueAtTime(587, now + 0.05)
      }
      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.linearRampToValueAtTime(0.055, now + 0.008)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.065)
      osc.connect(gain)
      gain.connect(this.audio.destination)
      osc.start(now)
      osc.stop(now + 0.07)
    } catch {
      // Ignore if AudioContext is suspended.
    }
  }

  private cancelWorkerSpeech() {
    const stale = this.workerGeneration
    this.workerGeneration = nextWorkerGeneration++
    if (reverbWorker) {
      reverbWorker.postMessage({ type: "cancel", generation: stale } satisfies ReverbRequest)
    }
  }

  private appendTurn(role: "user" | "assistant", text: string) {
    const clean = text.trim()
    if (!clean) return
    if (role === "assistant" && this.activeAssistantTurnId !== null) {
      const turns = this.snapshot.turns.map((turn) =>
        turn.id === this.activeAssistantTurnId ? { ...turn, text: `${turn.text} ${clean}`.trim() } : turn
      )
      this.update({ turns })
      return
    }
    const id = this.nextTurnId++
    if (role === "assistant") this.activeAssistantTurnId = id
    else this.activeAssistantTurnId = null
    const turns = [...this.snapshot.turns, { id, role, text: clean }].slice(-6)
    this.update({ turns })
  }

  private update(patch: Partial<CallSnapshot>) {
    if ((this.snapshot.phase === "ended" || this.snapshot.phase === "failed") && patch.phase !== undefined && patch.phase !== "failed") return
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener(this.snapshot)
  }

  private fail(message: string) {
    this.end()
    this.update({ phase: "failed", error: message })
  }

  // ── Hearing you ─────────────────────────────────────────────────────────────

  private listen() {
    if (this.recognition || this.snapshot.muted || this.isOver()) return
    if (this.snapshot.pushToTalk && !this.snapshot.holding) return
    const Recognition = recognitionClass()
    if (!Recognition) return this.fail("This browser can't do speech recognition. Calls work in Chrome, Edge, and Safari.")
    const recognition = new Recognition()
    recognition.lang = "en-US"
    recognition.continuous = true
    recognition.interimResults = true
    // A new session's results start from nothing.
    this.turnFrom = 0
    this.turnSkip = 0
    this.session = { length: 0, pendingFrom: 0, pendingWords: 0 }
    this.echoes.clear()
    recognition.onresult = (event) => {
      if (this.recognition !== recognition) return
      this.hear(event.results)
    }
    recognition.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") this.fail("Dex needs the microphone for calls. Allow it in the browser's site settings.")
      else if (event.error === "audio-capture") this.fail("No microphone was found.")
    }
    recognition.onend = () => {
      if (this.recognition !== recognition) return
      this.recognition = null
      // The session ended by itself, maybe mid-thought: what it heard stays part of your turn, and the next session's
      // words follow on. The pause timer, not the session, decides when you're done.
      this.carried = this.heardText()
      this.finalText = this.carried
      this.interim = ""
      if (!this.snapshot.pushToTalk || this.snapshot.holding) setTimeout(() => this.listen(), RELISTEN_MS)
      this.armTurnTimer()
    }
    this.recognition = recognition
    try {
      recognition.start()
    } catch {
      this.recognition = null
    }
  }

  /** The session's results so far: this turn's words are the ones from `turnFrom` on, less the skipped ones. */
  private hear(results: RecognitionResults) {
    if (results.length < this.turnFrom) {
      this.turnFrom = 0
      this.turnSkip = 0
    }
    const settled: string[] = []
    const pending: string[] = []
    let skip = this.turnSkip
    let pendingFrom = results.length
    let pendingWords = 0
    for (let index = this.turnFrom; index < results.length; index++) {
      const result = results[index]!
      const said = tokens(result[0]?.transcript ?? "")
      if (!result.isFinal && pendingFrom === results.length) pendingFrom = index
      if (index >= pendingFrom) pendingWords += said.length
      const text = said.slice(skip).join(" ")
      skip = Math.max(0, skip - said.length)
      if (!text) continue
      if (!result.isFinal) {
        pending.push(text)
        continue
      }
      let echo = this.echoes.get(index)
      if (echo === undefined) {
        echo = this.isEcho(text)
        this.echoes.set(index, echo)
      }
      if (!echo) settled.push(text)
    }
    this.session = { length: results.length, pendingFrom, pendingWords }
    this.finalText = [this.carried, ...settled].filter(Boolean).join(" ")
    const interim = pending.join(" ")
    this.interim = this.isEcho(interim) ? "" : interim
    const heard = this.heardText()
    if (!heard) return
    const key = words(heard).join(" ")
    if (key !== this.lastWords) {
      this.lastWords = key
      this.lastWordsAt = Date.now()
    }
    // You talking over them: they stop.
    if (!this.snapshot.pushToTalk && this.speaking() && words(heard).length >= 2) this.cutOff(true)
    this.update({ heard })
    this.armTurnTimer()
  }

  private heardText() {
    return `${this.finalText} ${this.interim}`.trim()
  }

  /**
   * Sends what you've said once you've paused long enough after your last new words: END_OF_TURN_MS, or longer when
   * they trail off mid-thought ("and", "the", "um", a comma). Hold-to-talk sends on release instead.
   */
  private armTurnTimer() {
    clearTimeout(this.turnTimer)
    const heard = this.heardText()
    if (!heard || this.snapshot.pushToTalk || this.isOver()) return
    const wait = Math.max(0, this.lastWordsAt + endOfTurnDelay(heard) - Date.now())
    this.turnTimer = setTimeout(() => this.endTurn(), wait)
  }

  /** What you've said so far is taken (sent, or dropped): the session's later words start a new turn. */
  private takeHeard() {
    const { length, pendingFrom, pendingWords } = this.session
    this.turnFrom = pendingFrom < length ? pendingFrom : length
    this.turnSkip = pendingFrom < length ? pendingWords : 0
    this.carried = ""
    this.finalText = ""
    this.interim = ""
    this.lastWords = ""
  }

  /** Whether recognized words are mostly what they've just been saying (the speaker heard through the microphone). */
  private isEcho(text: string) {
    const heard = words(text)
    if (!heard.length) return false
    const now = Date.now()
    this.recentlySaid = this.recentlySaid.filter((said) => now - said.at < 15_000)
    if (!this.speaking() && !this.recentlySaid.some((said) => now - said.at < 2_000)) return false
    const said = new Set(this.recentlySaid.flatMap((entry) => entry.words))
    return heard.filter((word) => said.has(word)).length / heard.length >= 0.6
  }

  /** You've stopped talking: what you said goes to them. */
  private endTurn() {
    clearTimeout(this.turnTimer)
    const text = this.heardText()
    this.takeHeard()
    if (!text || this.isOver()) return
    if (this.snapshot.pushToTalk) {
      // Hold-to-talk hears only while held. Hands-free keeps the same session going, so no word is missed.
      const recognition = this.recognition
      this.recognition = null
      recognition?.abort()
    }
    this.cutOff(false)
    this.waitingForReply = true
    this.replyDone = false
    this.appendTurn("user", text)
    this.playCue("send")
    this.update({ heard: text, saying: "", phase: this.snapshot.downloading !== null ? "starting" : "thinking" })
    this.options.send(text).catch((error: unknown) => {
      this.waitingForReply = false
      this.update({ error: error instanceof Error ? error.message : "That didn't send.", phase: "listening" })
    })
  }

  // ── Their voice (Reverb-TTS) ────────────────────────────────────────────────

  private speaking() {
    return this.playing.size > 0 || this.pending > 0 || this.held !== ""
  }

  /** Queues a phrase of their reply. A short one ("Got it.") waits a moment to be read with the next one. */
  private queuePhrase(text: string) {
    const phrase = finished(text.trim())
    if (!phrase) return
    this.held = this.held ? `${this.held} ${phrase}` : phrase
    if (!isShortPhrase(this.held)) return this.flushHeld()
    this.heldTimer ??= setTimeout(() => {
      this.heldTimer = undefined
      this.flushHeld()
      this.settle()
    }, SHORT_PHRASE_HOLD_MS)
  }

  private flushHeld() {
    clearTimeout(this.heldTimer)
    this.heldTimer = undefined
    const text = this.held
    this.held = ""
    if (text) this.say(text)
  }

  private dropHeld() {
    clearTimeout(this.heldTimer)
    this.heldTimer = undefined
    this.held = ""
  }

  /** Reads one phrase through Reverb-TTS after whatever is already queued, a beat after the one before it. */
  private say(text: string) {
    const cleaned = finished(text.trim())
    if (!cleaned) return
    const gap = this.lastPhrase ? pauseAfter(this.lastPhrase) : 0
    this.lastPhrase = cleaned
    const generation = this.generation
    const workerGen = this.workerGeneration
    this.pending++
    this.speech = this.speech
      .then(async () => {
        if (generation !== this.generation) return
        const { ready } = speechWorker((fraction) => {
          if (generation === this.generation) this.update({ downloading: fraction })
        })
        await ready
        if (generation !== this.generation) return
        if (this.snapshot.downloading !== null) this.update({ downloading: null })
        await this.speakSentence(cleaned, generation, workerGen, gap)
      })
      .catch((error: unknown) => {
        if (generation === this.generation) this.update({ error: error instanceof Error ? error.message : String(error) })
      })
      .finally(() => {
        this.pending--
        this.settle()
      })
  }

  private speakSentence(text: string, generation: number, workerGen: number, gap: number) {
    const worker = ensureReverbWorker()
    const id = nextRequest++
    return new Promise<void>((resolve) => {
      let captionScheduled = false
      let firstChunk = true
      const listener = (reply: ReverbReply) => {
        if (reply.type === "error" && reply.id === undefined) {
          reverbListeners.delete(listener)
          this.update({ error: reply.message })
          resolve()
          return
        }
        if (!("id" in reply) || reply.id !== id) return
        if (reply.type === "audio" && generation === this.generation) {
          if (!captionScheduled) this.recentlySaid.push({ words: words(text), at: Date.now() })
          const delay = this.play(reply.samples, firstChunk ? gap : 0)
          firstChunk = false
          if (!captionScheduled) {
            captionScheduled = true
            const timer = setTimeout(() => {
              this.captionTimers.delete(timer)
              if (generation === this.generation) {
                this.appendTurn("assistant", text)
                this.update({ saying: text })
              }
            }, delay)
            this.captionTimers.add(timer)
          }
        }
        if (reply.type === "done" || reply.type === "error") {
          reverbListeners.delete(listener)
          if (reply.type === "error") this.update({ error: reply.message })
          resolve()
        }
      }
      reverbListeners.add(listener)
      worker.postMessage({
        type: "speak",
        id,
        generation: workerGen,
        text,
        voiceId: this.options.voice,
        voiceUpdatedAt: this.options.voiceUpdatedAt,
        language: this.options.language
      } satisfies ReverbRequest)
    })
  }

  /**
   * Plays a piece right where the one before it ends; a piece that starts a new phrase comes `gapBefore` seconds after
   * the last one ends (the beat after a sentence), whether that's still ahead or a moment ago. Returns the ms until it.
   */
  private play(samples: Float32Array, gapBefore = 0): number {
    if (!samples.length || this.isOver()) return 0
    const buffer = this.audio.createBuffer(1, samples.length, VOICE_SAMPLE_RATE)
    buffer.getChannelData(0).set(samples)
    const source = this.audio.createBufferSource()
    source.buffer = buffer
    source.connect(this.output)
    source.onended = () => {
      this.playing.delete(source)
      this.settle()
    }
    const now = this.audio.currentTime
    const when = Math.max(this.playAt > 0 ? this.playAt + gapBefore : 0, now + 0.03)
    source.start(when)
    this.playAt = when + buffer.duration
    this.playing.add(source)
    if (this.snapshot.phase !== "speaking") this.update({ phase: "speaking" })
    return Math.max(0, (when - now) * 1000)
  }

  private silence() {
    for (const timer of this.captionTimers) clearTimeout(timer)
    this.captionTimers.clear()
    for (const source of this.playing) {
      source.onended = null
      try {
        source.stop()
      } catch {}
    }
    this.playing.clear()
    this.playAt = 0
  }

  /** You spoke over them (or tapped Interrupt): silence playback, cancel worker synthesis, and optionally abort the server run. */
  private cutOff(abortServer = false) {
    const active = this.speaking() || this.waitingForReply || !this.replyDone
    if (!active) return
    this.generation++
    this.cancelWorkerSpeech()
    this.dropHeld()
    this.silence()
    this.lastPhrase = ""
    this.unsaid = this.replyKey
    this.replyDone = true
    this.waitingForReply = false
    this.update({ saying: "", phase: "listening" })
    if (abortServer) this.options.onInterrupt?.()
  }

  /** Back to listening once they've said everything and the reply is over. */
  private settle() {
    if (this.snapshot.phase === "ended" || this.snapshot.phase === "failed") return
    if (this.speaking()) return
    if (this.waitingForReply || !this.replyDone) {
      if (this.snapshot.phase !== "starting") this.update({ phase: "thinking", saying: "" })
      return
    }
    if (this.snapshot.phase !== "listening" && this.snapshot.phase !== "starting") this.update({ phase: "listening", saying: "" })
  }
}

export interface DictationCallbacks {
  readonly onTranscript: (text: string, isFinal: boolean) => void
  readonly onStatus?: (status: "recording" | "transcribing") => void
  readonly onError?: (message: string) => void
  /** Dictation is over (stopped, cancelled, failed, or it stopped by itself): nothing more is reported after it. */
  readonly onEnd?: () => void
}

export interface Dictation {
  /** Ends dictation and resolves with everything heard; safe to call more than once, and after it ended by itself. */
  stop(): Promise<string>
  cancel(): void
}

/** Timers for dictation, so tests can run them when they choose. */
export interface DictationTimers {
  set(run: () => void, ms: number): unknown
  clear(handle: unknown): void
}

const browserTimers: DictationTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/** How long `stop` waits for recognition's last words (they come just before it ends) before finishing without them. */
const STOP_GRACE_MS = 350

/**
 * Fast voice dictation for the chat composer:
 * - Uses live Web Speech API when available (instant streaming transcript into the composer).
 * - Automatically falls back to recording + on-device Whisper transcription in browsers without Web Speech.
 */
export function startComposerDictation(callbacks: DictationCallbacks, timers: DictationTimers = browserTimers): Dictation {
  const Recognition = recognitionClass()
  return Recognition ? speechDictation(new Recognition(), callbacks, timers) : whisperDictation(callbacks)
}

/**
 * Dictation with the Web Speech API. Recognition ends by itself now and then (its time limit), and then starts again
 * until you stop. Any error ends dictation for good: recognition always ends right after one, and starting again then
 * looped forever (Chrome's `no-speech` after a few silent seconds, Brave's `network`, a denied microphone) with the
 * microphone on and the button already showing stopped. Once `onEnd` is called the microphone is off and nothing
 * recognition still says is reported.
 */
function speechDictation(recognition: Recognition, callbacks: DictationCallbacks, timers: DictationTimers): Dictation {
  recognition.lang = "en-US"
  recognition.continuous = true
  recognition.interimResults = true
  let committed = ""
  let interim = ""
  /** No more restarts: it was stopped, or it failed. */
  let stopped = false
  /** `onEnd` was called. */
  let settled = false
  let grace: unknown
  const waiting: Array<(text: string) => void> = []
  const heard = () => `${committed} ${interim}`.trim()
  /** Turns the microphone off and stops listening to recognition (abort does nothing once it has ended). */
  const silence = () => {
    recognition.onresult = null
    recognition.onerror = null
    recognition.onend = null
    try {
      recognition.abort()
    } catch {}
  }
  const finish = () => {
    if (settled) return
    settled = true
    stopped = true
    if (grace !== undefined) timers.clear(grace)
    silence()
    const full = heard()
    for (const resolve of waiting.splice(0)) resolve(full)
    callbacks.onEnd?.()
  }
  recognition.onresult = (event) => {
    if (settled) return
    let nextInterim = ""
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i]!
      const piece = result[0]?.transcript ?? ""
      if (result.isFinal) committed = `${committed} ${piece}`.trim()
      else nextInterim += piece
    }
    interim = nextInterim.trim()
    callbacks.onTranscript(heard(), !interim)
  }
  recognition.onerror = (event) => {
    if (settled) return
    stopped = true
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      callbacks.onError?.("Allow microphone access in your browser to dictate.")
    } else if (event.error !== "aborted" && event.error !== "no-speech") {
      callbacks.onError?.("Speech recognition stopped.")
    }
    finish()
  }
  recognition.onend = () => {
    if (settled) return
    if (!stopped) {
      try {
        recognition.start()
        return
      } catch {
        // It won't start again: dictation is over.
      }
    }
    finish()
  }
  callbacks.onStatus?.("recording")
  try {
    recognition.start()
  } catch {
    stopped = true
    callbacks.onError?.("Couldn't start microphone dictation.")
    finish()
  }
  return {
    stop: () =>
      new Promise<string>((resolve) => {
        stopped = true
        if (settled) {
          // Over already; make sure the microphone is too.
          silence()
          resolve(heard())
          return
        }
        waiting.push(resolve)
        try {
          recognition.stop()
        } catch {
          finish()
          return
        }
        grace ??= timers.set(finish, STOP_GRACE_MS)
      }),
    cancel: () => {
      stopped = true
      finish()
      silence()
    }
  }
}

/**
 * Dictation in browsers without Web Speech (Firefox): records until you stop, however long or short, then transcribes the
 * whole recording on this device with Whisper. If recording stops by itself (the microphone went away), what it has is
 * transcribed and dictation ends, as if you'd stopped.
 */
function whisperDictation(callbacks: DictationCallbacks): Dictation {
  let recording: MicRecording | null = null
  let ended = false
  let finishing: Promise<string> | null = null
  const end = () => {
    if (ended) return
    ended = true
    callbacks.onEnd?.()
  }
  const transcribe = async (rec: MicRecording) => {
    try {
      callbacks.onStatus?.("transcribing")
      const blob = await rec.stop()
      const samples = blob.size > 0 ? await decodeForWhisper(blob) : new Float32Array()
      const text = samples.length && !ended ? (await transcribeWithWhisper(samples, { language: "auto", task: "transcribe" })).text.trim() : ""
      // Cancelled meanwhile: nothing more is reported.
      if (ended) return ""
      if (text) callbacks.onTranscript(text, true)
      return text
    } catch (err) {
      if (!ended) callbacks.onError?.(err instanceof Error ? err.message : "Couldn't transcribe audio.")
      return ""
    } finally {
      end()
    }
  }
  // Stopped before the microphone even started (still asking for it): nothing was said, so it just ends.
  const finish = (): Promise<string> =>
    (finishing ??= recording
      ? ready.then((rec) => (rec && !ended ? transcribe(rec) : ""))
      : ready.then((rec) => {
          rec?.cancel()
          end()
          return ""
        }))
  callbacks.onStatus?.("recording")
  const ready: Promise<MicRecording | null> = startMicRecorder(null, () => void finish())
    .then((rec) => {
      if (ended) {
        rec.cancel()
        return null
      }
      recording = rec
      return rec
    })
    .catch((err: unknown) => {
      if (!ended) callbacks.onError?.(err instanceof Error ? err.message : "Microphone unavailable.")
      end()
      return null
    })

  return {
    stop: finish,
    cancel: () => {
      recording?.cancel()
      end()
    }
  }
}

/**
 * Says one line in a Reverb preset or custom cloned voice (for voice pickers). Resolves when playback finishes;
 * `stop` cuts it short. Call it from a tap.
 */
export function sayOnce(
  text: string,
  voice: Voice,
  onProgress: (fraction: number) => void = () => undefined,
  options: { voiceUpdatedAt?: number; language?: ReverbLanguage } = {}
) {
  const audio = new AudioContext({ sampleRate: VOICE_SAMPLE_RATE })
  void audio.resume()
  let stopped = false
  const sources: AudioBufferSourceNode[] = []
  let activeListener: ((reply: ReverbReply) => void) | null = null
  let resolveWait: (() => void) | null = null
  let waitTimer: ReturnType<typeof setTimeout> | undefined

  const done = (async () => {
    const { worker, ready } = speechWorker(onProgress)
    await ready
    if (stopped) return
    const parts = sentences(finished(text.trim()))
    if (!parts.length) return
    let at = audio.currentTime + 0.05
    let previous = ""
    for (const part of parts) {
      if (stopped) return
      const id = nextRequest++
      // A beat between sentences, as on a call.
      let gap = previous ? pauseAfter(previous) : 0
      previous = part
      await new Promise<void>((resolve, reject) => {
        resolveWait = resolve
        const listener = (reply: ReverbReply) => {
          if (reply.type === "error" && reply.id === undefined) {
            reverbListeners.delete(listener)
            activeListener = null
            resolveWait = null
            reject(new Error(reply.message))
            return
          }
          if (!("id" in reply) || reply.id !== id) return
          if (reply.type === "audio" && !stopped) {
            const buffer = audio.createBuffer(1, reply.samples.length, VOICE_SAMPLE_RATE)
            buffer.getChannelData(0).set(reply.samples)
            const source = audio.createBufferSource()
            source.buffer = buffer
            source.connect(audio.destination)
            const when = Math.max(at + gap, audio.currentTime + 0.05)
            gap = 0
            source.start(when)
            at = when + buffer.duration
            sources.push(source)
          }
          if (reply.type === "done" || reply.type === "error") {
            reverbListeners.delete(listener)
            activeListener = null
            resolveWait = null
            if (reply.type === "error") reject(new Error(reply.message))
            else resolve()
          }
        }
        activeListener = listener
        reverbListeners.add(listener)
        worker.postMessage({
          type: "speak",
          id,
          text: part,
          voiceId: voice,
          voiceUpdatedAt: options.voiceUpdatedAt,
          language: options.language
        } satisfies ReverbRequest)
      })
    }
    if (stopped) return
    await new Promise<void>((resolve) => {
      resolveWait = resolve
      waitTimer = setTimeout(() => {
        waitTimer = undefined
        resolveWait = null
        resolve()
      }, Math.max(0, (at - audio.currentTime) * 1000))
    })
  })().finally(() => void audio.close().catch(() => undefined))

  return {
    done,
    stop() {
      if (stopped) return
      stopped = true
      clearTimeout(waitTimer)
      waitTimer = undefined
      if (activeListener) {
        reverbListeners.delete(activeListener)
        activeListener = null
      }
      for (const source of sources) {
        try {
          source.stop()
        } catch {}
      }
      resolveWait?.()
      resolveWait = null
      void audio.close().catch(() => undefined)
    }
  }
}
