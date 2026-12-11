/// <reference lib="webworker" />
import tgpu from "typegpu"
import {
  createOpfsCache,
  createTextToSpeech,
  createVoiceMaker,
  initRunntime,
  type TextToSpeech,
  type Voice as RunntimeVoice,
  type VoiceMaker,
  type WeightCache
} from "runntime/zoo"
import { Verbalizer } from "verbalis"
import {
  type CustomVoiceData,
  customVoiceUrl,
  decodeVoiceCodesB64,
  encodeVoiceCodesB64,
  endsSentence,
  isCustomVoiceId,
  isPresetVoiceId,
  isReverbLanguage,
  normalizeVoiceId,
  pauseAfter,
  presetVoiceUrl,
  REVERB_CODEBOOKS,
  REVERB_CODEC_RUNNTIME_REVISION,
  REVERB_FRAME_RATE,
  REVERB_REVISION,
  type ReverbLanguage,
  splitVoiceChunks,
  VOICE_SAMPLE_RATE,
  voiceModelUrl
} from "~/shared/voice"

/**
 * Runs Reverb-TTS and its Higgs Audio v2 voice-cloning encoder on WebGPU via ruNNtime + Verbalis.
 *
 * Weights download on demand through Dex's /api/voice/model/<key> proxy (keeping connect-src 'self')
 * and persist in OPFS between visits:
 * - TTS synthesis loads Reverb INT4 + Higgs decoder when a call or voice preview starts.
 * - Voice cloning loads Higgs encoder only when the user clones a voice.
 */

export type ReverbRequest =
  | { type: "load-tts"; voiceId?: string; voiceUpdatedAt?: number }
  | { type: "prewarm-if-cached"; voiceId?: string; voiceUpdatedAt?: number }
  | { type: "cancel"; generation: number }
  | {
      type: "speak"
      id: number
      generation?: number
      text: string
      voiceId: string
      voiceUpdatedAt?: number
      language?: ReverbLanguage
      steps?: number
      seed?: number
    }
  | { type: "clone"; id: number; samples24k: Float32Array; transcript: string; language: ReverbLanguage }

export type ReverbReply =
  | { type: "progress"; stage: "tts" | "encoder"; loaded: number; total: number }
  | { type: "ready" }
  /** The answer to `prewarm-if-cached` when the weights aren't downloaded yet: nothing was loaded. */
  | { type: "not-cached" }
  | { type: "audio"; id: number; samples: Float32Array }
  | { type: "done"; id: number }
  | {
      type: "cloned"
      id: number
      codesB64: string
      frames: number
      speechFrames: number
      duration: number
      language: ReverbLanguage
      transcript: string
    }
  | { type: "error"; id?: number; message: string }

declare const self: DedicatedWorkerGlobalScope
const post = (reply: ReverbReply, transfer: Transferable[] = []) => self.postMessage(reply, transfer)

const VOICE_JSON_CACHE = "dex-reverb-voices-v1"
const verbalizers = new Map<ReverbLanguage, Verbalizer>()

function verbalize(text: string, language: ReverbLanguage): string {
  let instance = verbalizers.get(language)
  if (!instance) {
    instance = new Verbalizer(language)
    verbalizers.set(language, instance)
  }
  return instance.process(text)
}

let gpuInit: Promise<void> | undefined
const ensureGpu = () => {
  gpuInit ??= (async () => {
    if (typeof navigator === "undefined" || !("gpu" in navigator)) {
      throw new Error("Reverb-TTS needs WebGPU in this browser. Try Chrome, Edge, or Safari 26+, or use the Dex iOS/Android app.")
    }
    const root = await tgpu.init({ device: { optionalFeatures: ["subgroups", "shader-f16"] } })
    initRunntime(root)
  })().catch((error: unknown) => {
    gpuInit = undefined
    throw error
  })
  return gpuInit
}

let cachePromise: Promise<WeightCache | undefined> | undefined
const getCache = () => {
  cachePromise ??= createOpfsCache("dex-reverb").catch(() => undefined)
  return cachePromise
}

// Pass plain same-origin URLs so ruNNtime's built-in httpRangeSource sends the session cookie, retries transient
// failures, and derives a distinct OPFS cacheId per file (passing a RangeSource for codecPath leaves cacheId undefined).
const MODEL_URL = voiceModelUrl("reverb-runntime-int4.safetensors", REVERB_REVISION)
const CODEC_URL = voiceModelUrl("reverb-codec-combined.safetensors", REVERB_CODEC_RUNNTIME_REVISION)
const TOKENIZER_URL = voiceModelUrl("reverb-tokenizer.json", REVERB_REVISION)

let ttsPromise: Promise<TextToSpeech> | undefined
let makerPromise: Promise<VoiceMaker> | undefined

const loadTts = () => {
  ttsPromise ??= (async () => {
    await ensureGpu()
    const cache = await getCache()
    const totalExpected = 191_000_000 + 25_000_000
    let fetched = 0
    return createTextToSpeech(
      {
        modelPath: MODEL_URL,
        codecPath: CODEC_URL,
        tokenizerPath: TOKENIZER_URL,
        verbalize
      },
      {
        cache,
        onBytes: (chunk) => {
          fetched += chunk
          post({ type: "progress", stage: "tts", loaded: Math.min(fetched, totalExpected), total: totalExpected })
        },
        onProgress: (_name, done, total) => {
          if (total > 0) post({ type: "progress", stage: "tts", loaded: done, total })
        }
      }
    )
  })().catch((error: unknown) => {
    ttsPromise = undefined
    throw error
  })
  return ttsPromise
}

const loadVoiceMaker = () => {
  makerPromise ??= (async () => {
    await ensureGpu()
    const cache = await getCache()
    const totalExpected = 172_000_000
    let fetched = 0
    return createVoiceMaker(
      {
        codecPath: CODEC_URL,
        verbalize
      },
      {
        cache,
        onBytes: (chunk) => {
          fetched += chunk
          post({ type: "progress", stage: "encoder", loaded: Math.min(fetched, totalExpected), total: totalExpected })
        },
        onProgress: (_name, done, total) => {
          if (total > 0) post({ type: "progress", stage: "encoder", loaded: done, total })
        }
      }
    )
  })().catch((error: unknown) => {
    makerPromise = undefined
    throw error
  })
  return makerPromise
}

const voiceCache = new Map<string, RunntimeVoice>()

/** Loads a Reverb voice reference (preset JSON or user's custom cloned voice) and caches it in memory & Cache Storage. */
async function loadVoiceRef(rawVoiceId: string, updatedAt?: number): Promise<RunntimeVoice> {
  const normalized = normalizeVoiceId(rawVoiceId) ?? "en_female_narrator"
  const cacheKey = updatedAt ? `${normalized}@${updatedAt}` : normalized
  const cached = voiceCache.get(cacheKey)
  if (cached) return cached

  if (isCustomVoiceId(normalized)) {
    const url = customVoiceUrl(normalized, updatedAt)
    const response = await fetch(url, { credentials: "same-origin" })
    if (!response.ok) {
      if (response.status === 404) return loadVoiceRef("en_female_narrator")
      throw new Error(response.status === 401 ? "Sign in again to load this voice." : `Couldn't load custom voice (${response.status}).`)
    }
    const data = (await response.json()) as CustomVoiceData
    const codes = decodeVoiceCodesB64(data.codesB64)
    const voice: RunntimeVoice = {
      codes,
      frames: data.frames,
      transcript: data.transcript,
      language: isReverbLanguage(data.language) ? data.language : "en",
      speechFrames: data.speechFrames
    }
    voiceCache.set(cacheKey, voice)
    return voice
  }

  const presetId = isPresetVoiceId(normalized) ? normalized : "en_female_narrator"
  const url = presetVoiceUrl(presetId)
  let jsonText: string | null = null
  let store: Cache | undefined
  try {
    store = await caches.open(VOICE_JSON_CACHE)
    const hit = await store.match(url)
    if (hit) jsonText = await hit.text()
  } catch {
    store = undefined
  }
  if (!jsonText) {
    const response = await fetch(url, { credentials: "same-origin" })
    if (!response.ok) throw new Error(response.status === 401 ? "Sign in again to use voice." : `Couldn't load preset voice (${response.status}).`)
    jsonText = await response.text()
    if (store) void store.put(url, new Response(jsonText, { headers: { "content-type": "application/json" } })).catch(() => undefined)
  }
  const parsed = JSON.parse(jsonText) as { codes: number[]; transcript: string; language: string; frames?: number; speech_frames?: number }
  const codes = Int32Array.from(parsed.codes)
  const frames = parsed.frames ?? codes.length / REVERB_CODEBOOKS
  const voice: RunntimeVoice = {
    codes,
    frames,
    transcript: parsed.transcript,
    language: isReverbLanguage(parsed.language) ? parsed.language : "en",
    ...(parsed.speech_frames ? { speechFrames: parsed.speech_frames } : {})
  }
  voiceCache.set(cacheKey, voice)
  return voice
}

const PEAK = 0.99
const EDGE_FADE_SAMPLES = Math.round(0.006 * VOICE_SAMPLE_RATE) // 6 ms cosine fade to prevent clicks between chunks

function limitPeakAndSmoothEdges(samples: Float32Array) {
  let loudest = 0
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]!)
    if (a > loudest) loudest = a
  }
  if (loudest > PEAK) {
    const scale = PEAK / loudest
    for (let i = 0; i < samples.length; i++) samples[i]! *= scale
  }
  const fade = Math.min(EDGE_FADE_SAMPLES, Math.floor(samples.length / 4))
  for (let i = 0; i < fade; i++) {
    const gain = 0.5 * (1 - Math.cos((Math.PI * (i + 1)) / (fade + 1)))
    samples[i]! *= gain
    samples[samples.length - 1 - i]! *= gain
  }
}

/**
 * Reverb's own number of masked-diffusion passes. Fewer passes synthesize faster but commit more of the audio per
 * pass, which smears consonants and garbles words; calls wait a moment longer for a voice that sounds right.
 */
const SPEAK_STEPS = 8

const TRIM_WINDOW = VOICE_SAMPLE_RATE / 100
/** Windows quieter than this (dBFS) are silence; more than 20 of them (200 ms) split two sounds. */
const SILENCE_DBFS = -50
const GAP_WINDOWS = 20
/** A sound of at most 12 windows (120 ms) alone at an edge is a codec burst. */
const BURST_WINDOWS = 12
/** Silence kept on each side. */
const KEEP_WINDOWS = 10

/**
 * ruNNtime's silence trim without its end cut, for a chunk that ends mid-sentence: the cut takes the last 0.2 s, where
 * a sentence's audio is silent but a chunk cut mid-sentence is still speaking.
 */
function trimEdges(audio: Float32Array): Float32Array {
  const count = Math.floor(audio.length / TRIM_WINDOW)
  const loud: number[] = []
  for (let w = 0; w < count; w++) {
    let sq = 0
    for (let i = w * TRIM_WINDOW; i < (w + 1) * TRIM_WINDOW; i++) sq += audio[i]! * audio[i]!
    if (20 * Math.log10(Math.sqrt(sq / TRIM_WINDOW) + 1e-10) >= SILENCE_DBFS) loud.push(w)
  }
  if (!loud.length) return audio
  let sounds: number[][] = [[loud[0]!]]
  for (let i = 1; i < loud.length; i++) {
    if (loud[i]! - loud[i - 1]! > GAP_WINDOWS) sounds.push([])
    sounds[sounds.length - 1]!.push(loud[i]!)
  }
  if (sounds.length > 1 && sounds[0]!.length <= BURST_WINDOWS) sounds = sounds.slice(1)
  if (sounds.length > 1 && sounds[sounds.length - 1]!.length <= BURST_WINDOWS) sounds = sounds.slice(0, -1)
  const start = Math.max(sounds[0]![0]! - KEEP_WINDOWS, 0) * TRIM_WINDOW
  const end = (sounds[sounds.length - 1]!.at(-1)! + 1 + KEEP_WINDOWS) * TRIM_WINDOW
  return audio.slice(start, Math.min(end, audio.length))
}

/** "the text needs 612 frames, more than the 480 this device runs at once": a chunk too long for this GPU. */
const isTooLong = (error: unknown) => error instanceof Error && /more than the \d+ this device runs at once/.test(error.message)

/**
 * `text` in `voice`, as trimmed audio. A chunk too long for this GPU's buffers in one pass is read in two halves
 * (cut at a sentence, clause, or word near the middle), joined by the pause its mark calls for.
 */
async function synthesizeFitting(tts: TextToSpeech, text: string, voice: RunntimeVoice, steps: number, seed: number, depth = 0): Promise<Float32Array> {
  try {
    if (endsSentence(text)) return await tts.synthesize(text, voice, { steps, seed })
    return trimEdges(await tts.synthesize(text, voice, { steps, seed, raw: true }))
  } catch (error) {
    const halves = isTooLong(error) && depth < 4 ? splitVoiceChunks(text, Math.ceil(text.length / 2), Math.ceil(text.length / 2)) : []
    if (halves.length < 2) throw error
    const parts: Float32Array[] = []
    for (let i = 0; i < halves.length; i++) {
      const part = await synthesizeFitting(tts, halves[i]!, voice, steps, seed + i, depth + 1)
      parts.push(part)
      if (i < halves.length - 1) parts.push(new Float32Array(Math.round(pauseAfter(halves[i]!) * VOICE_SAMPLE_RATE)))
    }
    const joined = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
      joined.set(part, offset)
      offset += part.length
    }
    return joined
  }
}

/** True only if Reverb + codec weights are already present in OPFS (so pre-warming never burns network bandwidth). */
async function hasCachedTtsWeights(): Promise<boolean> {
  if (ttsPromise) return true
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

let cancelledGeneration = 0
let queue: Promise<void> = Promise.resolve()

self.onmessage = ({ data }: MessageEvent<ReverbRequest>) => {
  // Handle cancel synchronously outside the serial GPU queue so interrupted speech drops remaining chunks immediately.
  if (data.type === "cancel") {
    cancelledGeneration = Math.max(cancelledGeneration, data.generation)
    return
  }
  queue = queue.then(async () => {
    const id = "id" in data ? data.id : undefined
    try {
      if (data.type === "prewarm-if-cached") {
        if (await hasCachedTtsWeights()) {
          await Promise.all([loadTts(), data.voiceId ? loadVoiceRef(data.voiceId, data.voiceUpdatedAt).catch(() => undefined) : Promise.resolve()])
          post({ type: "ready" })
        } else post({ type: "not-cached" })
        return
      }
      if (data.type === "load-tts") {
        await Promise.all([loadTts(), data.voiceId ? loadVoiceRef(data.voiceId, data.voiceUpdatedAt).catch(() => undefined) : Promise.resolve()])
        post({ type: "ready" })
        return
      }
      if (data.type === "speak") {
        if (data.generation !== undefined && data.generation <= cancelledGeneration) {
          post({ type: "done", id: data.id })
          return
        }
        const [tts, voice] = await Promise.all([loadTts(), loadVoiceRef(data.voiceId, data.voiceUpdatedAt)])
        if (data.generation !== undefined && data.generation <= cancelledGeneration) {
          post({ type: "done", id: data.id })
          return
        }
        const voiceForLang: RunntimeVoice =
          data.language && data.language !== voice.language ? { ...voice, language: data.language } : voice
        const text = data.text.trim()
        if (text) {
          const chunks = splitVoiceChunks(text)
          const steps = data.steps ?? SPEAK_STEPS
          const baseSeed = data.seed ?? Math.floor(Math.random() * 0x7fffffff)
          for (let i = 0; i < chunks.length; i++) {
            if (data.generation !== undefined && data.generation <= cancelledGeneration) break
            const chunkText = chunks[i]!
            const samples = await synthesizeFitting(tts, chunkText, voiceForLang, steps, baseSeed + i * 7)
            if (data.generation !== undefined && data.generation <= cancelledGeneration) break
            const rawCopy = new Float32Array(samples)
            limitPeakAndSmoothEdges(rawCopy)
            const pause = i < chunks.length - 1 ? pauseAfter(chunkText) : 0
            const pauseSamples = pause > 0 ? Math.round(pause * VOICE_SAMPLE_RATE) : 0
            let copy = rawCopy
            if (pauseSamples > 0) {
              copy = new Float32Array(rawCopy.length + pauseSamples)
              copy.set(rawCopy, 0)
            }
            post({ type: "audio", id: data.id, samples: copy }, [copy.buffer])
          }
        }
        post({ type: "done", id: data.id })
        return
      }
      if (data.type === "clone") {
        const maker = await loadVoiceMaker()
        const maxSamples = Math.floor(maker.maxSeconds * VOICE_SAMPLE_RATE)
        const minSamples = Math.ceil(maker.minSeconds * VOICE_SAMPLE_RATE)
        const clip = data.samples24k.length > maxSamples ? data.samples24k.subarray(0, maxSamples) : data.samples24k
        if (clip.length < minSamples) {
          throw new Error(`Voice recording must be at least ${maker.minSeconds.toFixed(1)} seconds long.`)
        }
        const preparedTranscript = verbalize(data.transcript.trim(), data.language)
        const voice = await maker.fromRecording(clip, {
          sampleRate: VOICE_SAMPLE_RATE,
          transcript: preparedTranscript,
          language: data.language
        })
        const codesB64 = encodeVoiceCodesB64(voice.codes)
        const speechFrames = voice.speechFrames ?? voice.frames
        const duration = Math.round((voice.frames / REVERB_FRAME_RATE) * 100) / 100
        post({
          type: "cloned",
          id: data.id,
          codesB64,
          frames: voice.frames,
          speechFrames,
          duration,
          language: data.language,
          transcript: preparedTranscript
        })
      }
    } catch (error) {
      post({ type: "error", id, message: error instanceof Error ? error.message : String(error) })
    }
  })
}
