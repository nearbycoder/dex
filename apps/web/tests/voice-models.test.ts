import assert from "node:assert/strict"
import { test } from "node:test"
import { prepareReverbText, resolvePresetVoice, resolveVoiceModel } from "../src/server/voice/models.ts"

test("resolveVoiceModel resolves web, iOS, Android, Whisper ONNX, and legacy tiny-voca allowlisted files", () => {
  assert.ok(resolveVoiceModel("reverb-runntime-int4.safetensors")?.url.includes("Reverb-TTS"))
  assert.ok(resolveVoiceModel("reverb-mlx-int4.pte")?.url.includes("reverb_mlx_int4.pte"))
  assert.ok(resolveVoiceModel("reverb-vulkan-int4.pte")?.url.includes("reverb_vulkan_int4.pte"))
  assert.ok(resolveVoiceModel("whisper-base-coreml-fp16.pte")?.url.includes("whisper_base_coreml_fp16.pte"))
  assert.ok(resolveVoiceModel("whisper-base-vulkan-int8.pte")?.url.includes("whisper_base_vulkan_int8.pte"))
  assert.ok(resolveVoiceModel("whisper/onnx-community/whisper-base/resolve/main/onnx/encoder_model_quantized.onnx")?.url.includes("onnx-community/whisper-base"))
  assert.ok(resolveVoiceModel("model.onnx")?.url.includes("tiny-voca"))
  assert.equal(resolveVoiceModel("whisper/evil-repo/file.onnx"), null)
  assert.equal(resolveVoiceModel("../etc/passwd"), null)
})

test("resolvePresetVoice allows only known Reverb preset voices", () => {
  assert.ok(resolvePresetVoice("en_female_narrator.json")?.url.endsWith("/voices/en_female_narrator.json"))
  assert.ok(resolvePresetVoice("pl_male_standard")?.url.endsWith("/voices/pl_male_standard.json"))
  assert.equal(resolvePresetVoice("unknown_voice.json"), null)
})

test("prepareReverbText normalizes written text with Verbalis across languages", () => {
  const en = prepareReverbText("It costs $49 today.", "en")
  assert.ok(en.toLowerCase().includes("forty-nine dollars") || en.toLowerCase().includes("forty nine dollars"), `got: ${en}`)
  const de = prepareReverbText("Es ist 21 °C.", "de")
  assert.ok(de.length > 0)
})
