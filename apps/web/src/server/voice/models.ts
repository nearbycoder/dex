import { Verbalizer } from "verbalis"
import {
  isPresetVoiceId,
  isReverbLanguage,
  REVERB_CODEC_EXECUTORCH_REVISION,
  REVERB_CODEC_RUNNTIME_REVISION,
  REVERB_REVISION,
  type ReverbLanguage,
  TINY_VOCA_REVISION,
  type VoiceModelKey,
  WHISPER_EXECUTORCH_REVISION,
  WHISPER_ONNX_REVISION
} from "../../shared/voice.ts"

export interface UpstreamModelSpec {
  readonly url: string
  readonly contentType: string
  readonly etag: string
}

const HF = "https://huggingface.co"
const REVERB_BASE = `${HF}/software-mansion/Reverb-TTS/resolve/${REVERB_REVISION}`
const HIGGS_RUNNTIME_BASE = `${HF}/software-mansion/higgs-audio-v2-tokenizer-Reverb/resolve/${REVERB_CODEC_RUNNTIME_REVISION}`
const HIGGS_ET_BASE = `${HF}/software-mansion/higgs-audio-v2-tokenizer-ExecuTorch/resolve/${REVERB_CODEC_EXECUTORCH_REVISION}`
const WHISPER_ET_BASE = `${HF}/software-mansion/whisper-base-ExecuTorch/resolve/${WHISPER_EXECUTORCH_REVISION}`
const WHISPER_ONNX_BASE = `${HF}/onnx-community/whisper-base/resolve/${WHISPER_ONNX_REVISION}`
const TINY_VOCA_BASE = `${HF}/n4ze3m/tiny-voca/resolve/${TINY_VOCA_REVISION}`

const BIN = "application/octet-stream"
const JSON_TYPE = "application/json; charset=utf-8"

/** Pinned allowlist of voice model files served by Dex (/api/voice/model/<key>). */
export const VOICE_MODELS: Readonly<Record<VoiceModelKey, UpstreamModelSpec>> = {
  // Web (ruNNtime WebGPU)
  "reverb-runntime-int4.safetensors": {
    url: `${REVERB_BASE}/model/runntime/int4/model.safetensors`,
    contentType: BIN,
    etag: `"reverb-${REVERB_REVISION}-runntime-int4"`
  },
  "reverb-codec-combined.safetensors": {
    url: `${HIGGS_RUNNTIME_BASE}/combined/safetensors/d8e8/model.safetensors`,
    contentType: BIN,
    etag: `"higgs-${REVERB_CODEC_RUNNTIME_REVISION.slice(0, 12)}-d8e8"`
  },
  "reverb-tokenizer.json": {
    url: `${REVERB_BASE}/model/tokenizer.json`,
    contentType: JSON_TYPE,
    etag: `"reverb-${REVERB_REVISION}-tokenizer"`
  },

  // iOS (ExecuTorch MLX + CoreML)
  "reverb-mlx-int4.pte": {
    url: `${REVERB_BASE}/model/executorch/mlx/int4/reverb_mlx_int4.pte`,
    contentType: BIN,
    etag: `"reverb-${REVERB_REVISION}-mlx-int4"`
  },
  "reverb-codec-decoder-coreml-fp16.pte": {
    url: `${HIGGS_ET_BASE}/decoder/coreml/fp16/codec_decoder_coreml_fp16.pte`,
    contentType: BIN,
    etag: `"higgs-et-${REVERB_CODEC_EXECUTORCH_REVISION}-dec-coreml-fp16"`
  },
  "reverb-codec-encoder-coreml-int4.pte": {
    url: `${HIGGS_ET_BASE}/encoder/coreml/int4/codec_encoder_coreml_int4.pte`,
    contentType: BIN,
    etag: `"higgs-et-${REVERB_CODEC_EXECUTORCH_REVISION}-enc-coreml-int4"`
  },
  "whisper-base-coreml-fp16.pte": {
    url: `${WHISPER_ET_BASE}/coreml/whisper_base_coreml_fp16.pte`,
    contentType: BIN,
    etag: `"whisper-et-${WHISPER_EXECUTORCH_REVISION}-base-coreml-fp16"`
  },
  "whisper-base-mlx-int8.pte": {
    url: `${WHISPER_ET_BASE}/mlx/whisper_base_mlx_int8.pte`,
    contentType: BIN,
    etag: `"whisper-et-${WHISPER_EXECUTORCH_REVISION}-base-mlx-int8"`
  },
  "whisper-tokenizer.json": {
    url: `${WHISPER_ET_BASE}/tokenizer.json`,
    contentType: JSON_TYPE,
    etag: `"whisper-et-${WHISPER_EXECUTORCH_REVISION}-tokenizer"`
  },

  // Android (ExecuTorch Vulkan + XNNPACK fallback)
  "reverb-vulkan-int4.pte": {
    url: `${REVERB_BASE}/model/executorch/vulkan/int4/reverb_vulkan_int4.pte`,
    contentType: BIN,
    etag: `"reverb-${REVERB_REVISION}-vulkan-int4"`
  },
  "reverb-xnnpack-8da8w.pte": {
    url: `${REVERB_BASE}/model/executorch/xnnpack/int8a8/reverb_xnnpack_8da8w.pte`,
    contentType: BIN,
    etag: `"reverb-${REVERB_REVISION}-xnnpack-8da8w"`
  },
  "reverb-codec-decoder-vulkan-fp16.pte": {
    url: `${HIGGS_ET_BASE}/decoder/vulkan/fp16/codec_decoder_vulkan_fp16.pte`,
    contentType: BIN,
    etag: `"higgs-et-${REVERB_CODEC_EXECUTORCH_REVISION}-dec-vulkan-fp16"`
  },
  "reverb-codec-decoder-xnnpack-fp16.pte": {
    url: `${HIGGS_ET_BASE}/decoder/xnnpack/fp16/codec_decoder_xnnpack_fp16.pte`,
    contentType: BIN,
    etag: `"higgs-et-${REVERB_CODEC_EXECUTORCH_REVISION}-dec-xnnpack-fp16"`
  },
  "reverb-codec-encoder-vulkan-int4.pte": {
    url: `${HIGGS_ET_BASE}/encoder/vulkan/int4/codec_encoder_vulkan_int4.pte`,
    contentType: BIN,
    etag: `"higgs-et-${REVERB_CODEC_EXECUTORCH_REVISION}-enc-vulkan-int4"`
  },
  "reverb-codec-encoder-xnnpack-int8.pte": {
    url: `${HIGGS_ET_BASE}/encoder/xnnpack/int8/codec_encoder_xnnpack_int8.pte`,
    contentType: BIN,
    etag: `"higgs-et-${REVERB_CODEC_EXECUTORCH_REVISION}-enc-xnnpack-int8"`
  },
  "whisper-base-vulkan-int8.pte": {
    url: `${WHISPER_ET_BASE}/vulkan/whisper_base_vulkan_int8.pte`,
    contentType: BIN,
    etag: `"whisper-et-${WHISPER_EXECUTORCH_REVISION}-base-vulkan-int8"`
  },
  "whisper-base-xnnpack-int8.pte": {
    url: `${WHISPER_ET_BASE}/xnnpack/whisper_base_xnnpack_int8.pte`,
    contentType: BIN,
    etag: `"whisper-et-${WHISPER_EXECUTORCH_REVISION}-base-xnnpack-int8"`
  },

  // Legacy tiny-voca (kept for backward compatibility with older app releases)
  "model.onnx": {
    url: `${TINY_VOCA_BASE}/onnx/model.onnx`,
    contentType: BIN,
    etag: `"${TINY_VOCA_REVISION}-model.onnx"`
  },
  "config.json": {
    url: `${TINY_VOCA_BASE}/config.json`,
    contentType: JSON_TYPE,
    etag: `"${TINY_VOCA_REVISION}-config.json"`
  }
}

/** Allowlisted files within onnx-community/whisper-base for transformers.js browser inference. */
const WHISPER_ONNX_FILES: Readonly<Record<string, string>> = {
  "config.json": JSON_TYPE,
  "generation_config.json": JSON_TYPE,
  "preprocessor_config.json": JSON_TYPE,
  "tokenizer.json": JSON_TYPE,
  "tokenizer_config.json": JSON_TYPE,
  "vocab.json": JSON_TYPE,
  "added_tokens.json": JSON_TYPE,
  "special_tokens_map.json": JSON_TYPE,
  "normalizer.json": JSON_TYPE,
  "quantize_config.json": JSON_TYPE,
  "onnx/encoder_model_quantized.onnx": BIN,
  "onnx/decoder_model_merged_quantized.onnx": BIN,
  "onnx/encoder_model_q4.onnx": BIN,
  "onnx/decoder_model_merged_q4.onnx": BIN,
  "onnx/encoder_model_fp16.onnx": BIN,
  "onnx/decoder_model_merged_fp16.onnx": BIN,
  "onnx/encoder_model.onnx": BIN,
  "onnx/decoder_model_merged.onnx": BIN
}

const WHISPER_PREFIX = "whisper/onnx-community/whisper-base/resolve/main/"

/** Resolves a /api/voice/model/<path> splat to an allowlisted upstream Hugging Face file. */
export function resolveVoiceModel(splat: string): UpstreamModelSpec | null {
  if (Object.hasOwn(VOICE_MODELS, splat)) return VOICE_MODELS[splat as VoiceModelKey]
  if (splat.startsWith(WHISPER_PREFIX)) {
    const rel = splat.slice(WHISPER_PREFIX.length)
    if (Object.hasOwn(WHISPER_ONNX_FILES, rel)) {
      return {
        url: `${WHISPER_ONNX_BASE}/${rel}`,
        contentType: WHISPER_ONNX_FILES[rel]!,
        etag: `"whisper-onnx-${WHISPER_ONNX_REVISION}-${rel}"`
      }
    }
  }
  return null
}

/** Resolves a /api/voice/preset/<name>.json request to a pinned Reverb preset voice JSON. */
export function resolvePresetVoice(rawName: string): UpstreamModelSpec | null {
  const id = rawName.endsWith(".json") ? rawName.slice(0, -5) : rawName
  if (!isPresetVoiceId(id)) return null
  return {
    url: `${REVERB_BASE}/voices/${id}.json`,
    contentType: JSON_TYPE,
    etag: `"reverb-voice-${REVERB_REVISION}-${id}"`
  }
}

/** Proxies an allowlisted upstream model file with full GET/HEAD and HTTP Range support. */
export async function proxyModelFile(request: Request, spec: UpstreamModelSpec, head: boolean): Promise<Response> {
  const range = request.headers.get("range")
  const baseHeaders: Record<string, string> = {
    "cache-control": range ? "private, no-store" : "private, max-age=31536000, immutable",
    etag: spec.etag,
    "content-type": spec.contentType,
    "accept-ranges": "bytes",
    vary: "Range"
  }
  if (!range && !head) {
    const ifNoneMatch = request.headers.get("if-none-match") ?? ""
    if (ifNoneMatch.split(",").some((tag) => tag.trim().replace(/^W\//, "") === spec.etag)) {
      return new Response(null, { status: 304, headers: baseHeaders })
    }
  }
  const upstreamHeaders = new Headers({ "user-agent": "dex/1.0" })
  if (range) upstreamHeaders.set("range", range)
  const upstream = await fetch(spec.url, {
    method: head ? "HEAD" : "GET",
    headers: upstreamHeaders,
    redirect: "follow",
    signal: AbortSignal.timeout(60_000),
    // Let byte-range requests stream straight through without forcing a full-object edge cache fill.
    ...(range ? {} : { cf: { cacheTtl: 365 * 86_400, cacheEverything: true } })
  })
  if (!upstream.ok && upstream.status !== 206) {
    void upstream.body?.cancel()
    return new Response("The voice model isn't available right now.", {
      status: upstream.status === 404 ? 404 : 502,
      headers: { "cache-control": "no-store" }
    })
  }
  const outHeaders = new Headers(baseHeaders)
  const contentLength = upstream.headers.get("content-length")
  const contentRange = upstream.headers.get("content-range")
  if (contentLength) outHeaders.set("content-length", contentLength)
  if (contentRange) outHeaders.set("content-range", contentRange)
  return new Response(head ? null : upstream.body, {
    status: upstream.status === 206 ? 206 : 200,
    headers: outHeaders
  })
}

const verbalizers = new Map<ReverbLanguage, Verbalizer>()

/** Normalizes text into spoken form for Reverb-TTS using Verbalis (numbers, dates, currency, abbreviations, symbols). */
export function prepareReverbText(text: string, language: string): string {
  const lang: ReverbLanguage = isReverbLanguage(language) ? language : "en"
  let instance = verbalizers.get(lang)
  if (!instance) {
    instance = new Verbalizer(lang)
    verbalizers.set(lang, instance)
  }
  return instance.process(text)
}
