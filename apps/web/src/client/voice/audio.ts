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
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < length; i++) out[i]! += data[i]! / channels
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
  if (!samples.length) return Array.from({ length: bars }, () => 0)
  const step = Math.max(1, Math.floor(samples.length / bars))
  const raw: number[] = []
  let maxPeak = 1e-6
  for (let b = 0; b < bars; b++) {
    const start = b * step
    const end = Math.min(samples.length, start + step)
    let peak = 0
    for (let i = start; i < end; i++) {
      const a = Math.abs(samples[i]!)
      if (a > peak) peak = a
    }
    raw.push(peak)
    if (peak > maxPeak) maxPeak = peak
  }
  return raw.map((v) => Math.min(1, v / maxPeak))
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

/** Records mono audio from the user's microphone into a Blob (WebM/MP4) for up to `maxSeconds`. */
export async function startMicRecorder(maxSeconds = REVERB_MAX_SECONDS): Promise<{
  stop(): Promise<Blob>
  cancel(): void
}> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
  const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)) ?? ""
  const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
  const chunks: Blob[] = []
  let resolved = false
  let onStop: ((blob: Blob) => void) | null = null
  const release = () => {
    for (const track of stream.getTracks()) track.stop()
  }
  recorder.ondataavailable = (event) => {
    if (event.data.size > 0) chunks.push(event.data)
  }
  recorder.onstop = () => {
    release()
    if (!resolved) {
      resolved = true
      onStop?.(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }))
    }
  }
  const timer = setTimeout(() => {
    if (recorder.state === "recording") recorder.stop()
  }, maxSeconds * 1000)
  recorder.start(250)
  return {
    stop: () =>
      new Promise<Blob>((resolve) => {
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
      clearTimeout(timer)
      resolved = true
      if (recorder.state === "recording") recorder.stop()
      release()
    }
  }
}
