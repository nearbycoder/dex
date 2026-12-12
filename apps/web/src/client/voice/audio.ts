import { REVERB_MAX_SECONDS, REVERB_MIN_SECONDS, VOICE_SAMPLE_RATE, WHISPER_SAMPLE_RATE } from "~/shared/voice"

export interface DecodedClip {
  /** Mono samples at 16 kHz for Whisper transcription/translation. */
  readonly samples16k: Float32Array
  /** Mono samples at 24 kHz for Reverb-TTS Higgs codec voice cloning. */
  readonly samples24k: Float32Array
  /** Original full file duration in seconds. */
  readonly originalDuration: number
  /** Clipped duration used (clamped to REVERB_MAX_SECONDS). */
  readonly duration: number
  /** Whether the audio was trimmed to fit the 20 s limit. */
  readonly trimmed: boolean
  /** 64 normalized peak bars (0..1) for drawing a compact waveform preview. */
  readonly peaks: number[]
}

/** Downmixes an AudioBuffer to mono Float32Array at its native sample rate. */
function toMono(buffer: AudioBuffer): Float32Array {
  const length = buffer.length
  const channels = buffer.numberOfChannels
  if (channels === 1) return new Float32Array(buffer.getChannelData(0))
  const out = new Float32Array(length)
  if (channels === 2) {
    const c0 = buffer.getChannelData(0)
    const c1 = buffer.getChannelData(1)
    for (let i = 0; i < length; i++) out[i] = (c0[i]! + c1[i]!) * 0.5
    return out
  }
  const inv = 1 / channels
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < length; i++) out[i]! += data[i]! * inv
  }
  return out
}

/** Resamples mono Float32Array using OfflineAudioContext's native high-quality resampler. */
export async function resampleMono(samples: Float32Array, fromRate: number, toRate: number): Promise<Float32Array> {
  if (fromRate === toRate) return new Float32Array(samples)
  const targetLength = Math.max(1, Math.round((samples.length * toRate) / fromRate))
  const ctx = new OfflineAudioContext(1, targetLength, toRate)
  const buf = ctx.createBuffer(1, samples.length, fromRate)
  buf.getChannelData(0).set(samples)
  const src = ctx.createBufferSource()
  src.buffer = buf
  src.connect(ctx.destination)
  src.start(0)
  const rendered = await ctx.startRendering()
  return new Float32Array(rendered.getChannelData(0))
}

/** Computes `bars` normalized peak bars (0..1) from mono samples for UI display. */
export function waveformPeaks(samples: Float32Array, bars = 64): number[] {
  const out = new Array<number>(bars).fill(0)
  if (!samples.length) return out
  const step = Math.max(1, Math.floor(samples.length / bars))
  let maxPeak = 1e-6
  for (let b = 0; b < bars; b++) {
    const start = b * step
    const end = Math.min(samples.length, start + step)
    let peak = 0
    for (let i = start; i < end; i++) {
      const v = samples[i]!
      const a = v < 0 ? -v : v
      if (a > peak) peak = a
    }
    out[b] = peak
    if (peak > maxPeak) maxPeak = peak
  }
  const inv = 1 / maxPeak
  for (let b = 0; b < bars; b++) {
    const norm = out[b]! * inv
    out[b] = norm > 1 ? 1 : norm
  }
  return out
}

/**
 * Decodes an uploaded audio File/Blob (WAV, MP3, M4A, AAC, OGG, WebM, FLAC) into mono 16 kHz (Whisper) and
 * mono 24 kHz (Reverb codec) Float32Arrays. Clips longer than `maxSeconds` (default 20 s) are sliced cleanly
 * starting at `startSeconds`.
 */
export async function decodeAudioClip(
  file: Blob | ArrayBuffer,
  options: { startSeconds?: number; maxSeconds?: number } = {}
): Promise<DecodedClip> {
  const bytes = file instanceof ArrayBuffer ? file.slice(0) : await file.arrayBuffer()
  const ctx = new AudioContext()
  try {
    const decoded = await ctx.decodeAudioData(bytes)
    const mono = toMono(decoded)
    const sr = decoded.sampleRate
    const originalDuration = mono.length / sr
    const maxSec = Math.min(REVERB_MAX_SECONDS, Math.max(REVERB_MIN_SECONDS, options.maxSeconds ?? REVERB_MAX_SECONDS))
    const startSec = Math.max(0, Math.min(options.startSeconds ?? 0, Math.max(0, originalDuration - REVERB_MIN_SECONDS)))
    const startIdx = Math.floor(startSec * sr)
    const endIdx = Math.min(mono.length, startIdx + Math.floor(maxSec * sr))
    const slice = mono.subarray(startIdx, endIdx)
    const duration = slice.length / sr
    if (duration < REVERB_MIN_SECONDS) {
      throw new Error(`Audio clip is too short (${duration.toFixed(1)} s). Upload at least ${REVERB_MIN_SECONDS} seconds of clear speech.`)
    }
    const [samples16k, samples24k] = await Promise.all([
      resampleMono(slice, sr, WHISPER_SAMPLE_RATE),
      resampleMono(slice, sr, VOICE_SAMPLE_RATE)
    ])
    return {
      samples16k,
      samples24k,
      originalDuration,
      duration,
      trimmed: originalDuration > maxSec + 0.05,
      peaks: waveformPeaks(samples24k)
    }
  } finally {
    void ctx.close().catch(() => undefined)
  }
}

/**
 * Decodes a recording into mono 16 kHz samples for Whisper, whatever its length: no minimum and no cap (Whisper reads
 * long audio in 30 s windows). Dictation uses this; voice cloning's `decodeAudioClip` wants 3 to 20 s.
 */
export async function decodeForWhisper(file: Blob | ArrayBuffer): Promise<Float32Array> {
  const bytes = file instanceof ArrayBuffer ? file.slice(0) : await file.arrayBuffer()
  const ctx = new AudioContext()
  try {
    const decoded = await ctx.decodeAudioData(bytes)
    const mono = toMono(decoded)
    return decoded.sampleRate === WHISPER_SAMPLE_RATE ? mono : await resampleMono(mono, decoded.sampleRate, WHISPER_SAMPLE_RATE)
  } finally {
    void ctx.close().catch(() => undefined)
  }
}

export interface MicRecording {
  /** Stops recording (if it hasn't stopped by itself) and resolves with everything recorded. */
  stop(): Promise<Blob>
  cancel(): void
}

/**
 * Records mono audio from the user's microphone into a Blob (WebM/MP4) for up to `maxSeconds` (null: no limit).
 * `onEnded` is called when recording stops by itself (the limit, or the microphone went away), not on `stop` or `cancel`.
 */
export async function startMicRecorder(maxSeconds: number | null = REVERB_MAX_SECONDS, onEnded?: () => void): Promise<MicRecording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
  const release = () => {
    for (const track of stream.getTracks()) track.stop()
  }
  let recorder: MediaRecorder
  try {
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) ?? ""
    recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
  } catch (error) {
    release()
    throw error
  }
  const chunks: Blob[] = []
  let resolved = false
  /** `stop` or `cancel` was called: a stop that follows isn't recording stopping by itself. */
  let asked = false
  let onStop: ((blob: Blob) => void) | null = null
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data)
  }
  recorder.onstop = () => {
    release()
    if (!resolved) {
      resolved = true
      onStop?.(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }))
    }
    if (!asked) onEnded?.()
  }
  // A limit past setTimeout's range would fire at once.
  const timer =
    maxSeconds !== null && maxSeconds * 1000 < 2 ** 31
      ? setTimeout(() => {
          if (recorder.state === "recording") recorder.stop()
        }, maxSeconds * 1000)
      : undefined
  try {
    recorder.start(250)
  } catch (error) {
    clearTimeout(timer)
    release()
    throw error
  }
  return {
    stop: () =>
      new Promise<Blob>((resolve) => {
        asked = true
        clearTimeout(timer)
        if (resolved) return resolve(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }))
        onStop = resolve
        if (recorder.state === "recording") recorder.stop()
        else {
          resolved = true
          release()
          resolve(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }))
        }
      }),
    cancel: () => {
      asked = true
      clearTimeout(timer)
      resolved = true
      if (recorder.state === "recording") recorder.stop()
      release()
    }
  }
}
