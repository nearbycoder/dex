/// <reference lib="webworker" />
import { env, pipeline, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers"
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url"
import glueUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url"
import type { ReverbLanguage } from "~/shared/voice"

/**
 * Runs multilingual Whisper (onnx-community/whisper-base) on demand in a Web Worker using transformers.js.
 *
 * All model files stream through Dex's authenticated /api/voice/model/whisper/... proxy so CSP keeps
 * connect-src 'self', and browser Cache Storage keeps the model across visits. It runs on WASM, with q8
 * weights on one thread.
 */

export type WhisperTask = "transcribe" | "translate"

export type WhisperRequest =
  | { type: "load" }
  | {
      type: "transcribe"
      id: number
      /** Mono 16 kHz Float32Array PCM. */
      samples16k: Float32Array
      language?: ReverbLanguage | "auto"
      task?: WhisperTask
    }

export type WhisperReply =
  | { type: "progress"; loaded: number; total: number }
  | { type: "ready" }
  | { type: "result"; id: number; text: string; language?: string }
  | { type: "error"; id?: number; message: string }

declare const self: DedicatedWorkerGlobalScope
const post = (reply: WhisperReply) => self.postMessage(reply)

const MODEL_ID = "onnx-community/whisper-base"

let transcriberPromise: Promise<AutomaticSpeechRecognitionPipeline> | undefined

function configureEnv() {
  env.allowLocalModels = false
  env.allowRemoteModels = true
  env.remoteHost = `${self.location.origin}/api/voice/model/whisper/`
  env.remotePathTemplate = "{model}/resolve/{revision}/"
  env.useBrowserCache = true
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = { wasm: wasmUrl, mjs: glueUrl }
    env.backends.onnx.wasm.numThreads = 1
  }
}

const loadWhisper = () => {
  transcriberPromise ??= (async () => {
    configureEnv()
    const fileProgress = new Map<string, [number, number]>()
    let lastProgressAt = 0
    const onProgress = (info: { status?: string; file?: string; loaded?: number; total?: number }) => {
      if (info.file && typeof info.loaded === "number" && typeof info.total === "number" && info.total > 0) {
        fileProgress.set(info.file, [info.loaded, info.total])
        let loaded = 0
        let total = 0
        for (const [l, t] of fileProgress.values()) {
          loaded += l
          total += t
        }
        const now = performance.now()
        if (loaded >= total || now - lastProgressAt >= 100) {
          lastProgressAt = now
          post({ type: "progress", loaded, total })
        }
      }
    }
    const factory = pipeline as unknown as (
      task: "automatic-speech-recognition",
      model: string,
      opts: Record<string, unknown>
    ) => Promise<AutomaticSpeechRecognitionPipeline>
    return factory("automatic-speech-recognition", MODEL_ID, {
      device: "wasm",
      dtype: { encoder_model: "q8", decoder_model_merged: "q8" },
      progress_callback: onProgress
    })
  })().catch((error: unknown) => {
    transcriberPromise = undefined
    throw error
  })
  return transcriberPromise
}

const WHISPER_LANG_NAMES: Record<ReverbLanguage, string> = {
  en: "english",
  de: "german",
  es: "spanish",
  fr: "french",
  it: "italian",
  pl: "polish",
  pt: "portuguese"
}

let queue: Promise<void> = Promise.resolve()

self.onmessage = ({ data }: MessageEvent<WhisperRequest>) => {
  queue = queue.then(async () => {
    const id = data.type === "transcribe" ? data.id : undefined
    try {
      const asr = await loadWhisper()
      if (data.type === "load") {
        post({ type: "ready" })
        return
      }
      const opts: Record<string, unknown> = {
        task: data.task ?? "transcribe",
        return_timestamps: false,
        chunk_length_s: 30,
        stride_length_s: 5
      }
      if (data.language && data.language !== "auto") {
        opts.language = WHISPER_LANG_NAMES[data.language]
      }
      const raw = await (asr as unknown as (audio: Float32Array, options?: Record<string, unknown>) => Promise<{ text?: string } | Array<{ text?: string }>>)(
        data.samples16k,
        opts
      )
      const text = (Array.isArray(raw) ? raw.map((r) => r.text ?? "").join(" ") : (raw?.text ?? "")).trim()
      post({ type: "result", id: data.id, text, language: data.language && data.language !== "auto" ? data.language : undefined })
    } catch (error) {
      post({ type: "error", id, message: error instanceof Error ? error.message : String(error) })
    }
  })
}
