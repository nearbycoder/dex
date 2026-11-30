package dev.trydex.core.client

import dev.trydex.core.model.CustomVoiceData
import dev.trydex.core.model.DexJson
import dev.trydex.core.model.PhonemesResponse
import dev.trydex.core.model.ReverbLanguage
import dev.trydex.core.model.ReverbVoiceReference
import dev.trydex.core.model.Voice
import dev.trydex.core.model.VoiceCodec
import dev.trydex.core.model.VoiceModelKey
import dev.trydex.core.model.Voices
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.coroutines.coroutineContext

/** Why the voice couldn't be had; `status` is the server's (401: sign in again; 503: try again shortly). */
class VoiceException(message: String, val status: Int? = null) : Exception(message)

/**
 * Dex's authenticated voice endpoints (apps/web/src/routes/api.voice.*):
 * - `/api/voice/model/<key>` for lazy on-demand downloads of Reverb-TTS, Higgs Audio v2 codec, and Whisper `.pte` models
 * - `/api/voice/preset/<id>.json` for Reverb's 16 preset voice references (cached on disk)
 * - `/api/voice/custom/<id>` for synced user-cloned voices
 * - `/api/voice/prepare` for Verbalis text normalization
 * - Legacy `/api/voice/phonemes` & `model.onnx` kept for backward-compatibility tests.
 */
object DexVoice {
    private val presetMemCache = ConcurrentHashMap<String, ReverbVoiceReference>()

    /** Where a versioned ExecuTorch model or tokenizer lives on disk under [dir]. */
    fun modelFile(dir: File, key: VoiceModelKey): File =
        File(File(dir, "models-${key.version}"), key.key)

    /** Legacy tiny-voca file path under [dir]. */
    fun modelFile(dir: File): File = File(dir, "tiny-voca-${Voices.modelVersion}.onnx")

    private fun presetFile(dir: File, id: String): File =
        File(File(dir, "presets-${Voices.REVERB_REVISION}"), "$id.json")

    /** Whether [key] is already cached on disk. */
    fun hasCached(dir: File, key: VoiceModelKey): Boolean {
        val f = modelFile(dir, key)
        return f.isFile && f.length() > 0L
    }

    /**
     * Downloads [key] lazily on demand into [dir] if not already cached, reporting 0..1 progress.
     * Writes to a `.part` temp file and renames atomically so broken downloads never leave corrupt models.
     */
    suspend fun model(
        client: OkHttpClient,
        session: DexSession,
        dir: File,
        key: VoiceModelKey,
        onProgress: (Float) -> Unit = {},
    ): File = withContext(Dispatchers.IO) {
        val file = modelFile(dir, key)
        if (file.isFile && file.length() > 0L) return@withContext file
        file.parentFile?.mkdirs()
        val part = File(file.parentFile, "${file.name}.${System.nanoTime()}.part")
        val url = session.serverUrl.newBuilder()
            .encodedPath("/api/voice/model/${key.key}")
            .addQueryParameter("v", key.version)
            .build()
        val request = Request.Builder()
            .url(url)
            .header("Cookie", "${DexAuth.SESSION_COOKIE}=${session.token}")
            .header("User-Agent", DexAuth.USER_AGENT)
            .get()
            .build()
        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    throw VoiceException(
                        if (response.code == 401) "Sign in again to use voice."
                        else "Couldn't download voice model (${response.code}).",
                        response.code,
                    )
                }
                val total = response.body.contentLength()
                var loaded = 0L
                var reported = -1
                part.outputStream().use { out ->
                    response.body.byteStream().use { input ->
                        val buffer = ByteArray(128 * 1024)
                        while (true) {
                            coroutineContext.ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            out.write(buffer, 0, read)
                            loaded += read
                            if (total > 0) {
                                val percent = (loaded * 100 / total).toInt()
                                if (percent != reported) {
                                    reported = percent
                                    onProgress((loaded.toFloat() / total).coerceIn(0f, 1f))
                                }
                            }
                        }
                    }
                }
                if (total > 0 && loaded != total) {
                    throw VoiceException("Voice model download was cut short. Try again.")
                }
            }
            if (file.exists()) file.delete()
            if (!part.renameTo(file)) throw VoiceException("Couldn't save voice model.")
            cleanupLegacyTinyVoca(dir)
            onProgress(1f)
            file
        } catch (error: IOException) {
            throw VoiceException("Couldn't download voice model: ${error.message ?: "network error"}")
        } finally {
            part.delete()
        }
    }

    /**
     * Ensures every model in [keys] is downloaded and cached on disk, downloading only missing files
     * with smooth weighted 0..1 progress.
     */
    suspend fun ensureBundle(
        client: OkHttpClient,
        session: DexSession,
        dir: File,
        keys: List<VoiceModelKey>,
        onProgress: (Float) -> Unit = {},
    ): Map<VoiceModelKey, File> {
        val result = LinkedHashMap<VoiceModelKey, File>(keys.size)
        val missing = mutableListOf<VoiceModelKey>()
        for (key in keys) {
            val cached = modelFile(dir, key)
            if (cached.isFile && cached.length() > 0L) result[key] = cached else missing += key
        }
        if (missing.isEmpty()) return result
        val totalWeight = missing.sumOf { it.approximateBytes }.coerceAtLeast(1L).toDouble()
        var completedWeight = 0.0
        onProgress(0f)
        for (key in missing) {
            val weight = key.approximateBytes.toDouble()
            val base = completedWeight
            val downloaded = model(client, session, dir, key) { fraction ->
                val overall = ((base + weight * fraction) / totalWeight).toFloat().coerceIn(0f, 1f)
                onProgress(overall)
            }
            result[key] = downloaded
            completedWeight += weight
        }
        onProgress(1f)
        return result
    }

    /** Loads one of Reverb-TTS's 16 preset voice references, cached on disk and in memory. */
    suspend fun presetVoice(
        client: OkHttpClient,
        session: DexSession,
        dir: File,
        id: String,
    ): ReverbVoiceReference = withContext(Dispatchers.IO) {
        presetMemCache[id]?.let { return@withContext it }
        val disk = presetFile(dir, id)
        if (disk.isFile && disk.length() > 0L) {
            runCatching { parsePresetVoice(id, disk.readText()) }.getOrNull()?.let {
                presetMemCache[id] = it
                return@withContext it
            }
        }
        val url = session.serverUrl.newBuilder()
            .encodedPath("/api/voice/preset/$id.json")
            .addQueryParameter("v", Voices.REVERB_REVISION)
            .build()
        val request = Request.Builder()
            .url(url)
            .header("Cookie", "${DexAuth.SESSION_COOKIE}=${session.token}")
            .header("User-Agent", DexAuth.USER_AGENT)
            .get()
            .build()
        val body = fetchText(client, request, notFoundMessage = "Preset voice '$id' not found.")
        val parsed = parsePresetVoice(id, body)
        disk.parentFile?.mkdirs()
        runCatching { disk.writeText(body) }
        presetMemCache[id] = parsed
        parsed
    }

    /** Downloads and decodes a user's synced custom cloned voice (`/api/voice/custom/<id>`). */
    suspend fun customVoice(
        client: OkHttpClient,
        session: DexSession,
        id: String,
        updatedAt: Long? = null,
    ): ReverbVoiceReference = withContext(Dispatchers.IO) {
        val url = session.serverUrl.newBuilder()
            .encodedPath("/api/voice/custom/$id")
            .apply { if (updatedAt != null && updatedAt > 0L) addQueryParameter("v", updatedAt.toString()) }
            .build()
        val request = Request.Builder()
            .url(url)
            .header("Cookie", "${DexAuth.SESSION_COOKIE}=${session.token}")
            .header("User-Agent", DexAuth.USER_AGENT)
            .get()
            .build()
        val body = fetchText(client, request, notFoundMessage = "Custom voice not found.")
        val data = runCatching { DexJson.decodeFromString(CustomVoiceData.serializer(), body) }
            .getOrElse { throw VoiceException("Couldn't read custom voice data.") }
        data.toReference()
    }

    /** Normalizes text for Reverb-TTS via Verbalis on Dex (`POST /api/voice/prepare`), falling back gracefully if offline. */
    suspend fun prepareText(
        client: OkHttpClient,
        session: DexSession,
        text: String,
        language: ReverbLanguage,
    ): String = withContext(Dispatchers.IO) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return@withContext ""
        val clipped = trimmed.take(Voices.MAX_SPOKEN_CHARS)
        val payload = buildJsonObject {
            put("text", clipped)
            put("language", language.id)
        }.toString()
        val request = Request.Builder()
            .url(session.serverUrl.newBuilder().encodedPath("/api/voice/prepare").build())
            .header("Cookie", "${DexAuth.SESSION_COOKIE}=${session.token}")
            .header("User-Agent", DexAuth.USER_AGENT)
            .post(payload.toRequestBody("application/json".toMediaType()))
            .build()
        val quickClient = client.newBuilder()
            .callTimeout(1_500L, TimeUnit.MILLISECONDS)
            .build()
        runCatching {
            quickClient.newCall(request).execute().use { resp ->
                if (!resp.isSuccessful) return@use clipped
                val decoded = DexJson.decodeFromString(PrepareResponse.serializer(), resp.body.string())
                decoded.text.takeIf { it.isNotBlank() } ?: clipped
            }
        }.getOrDefault(clipped)
    }

    @Serializable
    private data class PrepareResponse(val text: String = "")

    @Serializable
    private data class PresetPayload(
        val name: String? = null,
        val language: String? = null,
        val transcript: String = "",
        val frames: Int? = null,
        val speech_frames: Int? = null,
        val codes: List<Int> = emptyList(),
    )

    fun parsePresetVoice(id: String, jsonText: String): ReverbVoiceReference {
        val parsed = DexJson.decodeFromString(PresetPayload.serializer(), jsonText)
        val codes = IntArray(parsed.codes.size) { parsed.codes[it] }
        val frames = parsed.frames ?: (codes.size / VoiceCodec.CODEBOOKS)
        val language = ReverbLanguage.fromId(parsed.language) ?: ReverbLanguage.En
        return ReverbVoiceReference(
            id = id,
            name = parsed.name ?: Voice.fromId(id)?.label ?: id,
            language = language,
            transcript = parsed.transcript,
            frames = frames,
            speechFrames = parsed.speech_frames ?: frames,
            codes = codes,
        )
    }

    /** Legacy `/api/voice/phonemes` endpoint (kept for backward compatibility & tests). */
    suspend fun phonemes(client: OkHttpClient, session: DexSession, text: String, retries: Int = 2): PhonemesResponse = withContext(Dispatchers.IO) {
        val body = buildJsonObject { put("text", text.take(Voices.MAX_SPOKEN_CHARS)) }.toString()
        val request = Request.Builder()
            .url(session.serverUrl.newBuilder().encodedPath("/api/voice/phonemes").build())
            .header("Cookie", "${DexAuth.SESSION_COOKIE}=${session.token}")
            .header("User-Agent", DexAuth.USER_AGENT)
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()
        val textResp = fetchText(client, request, retries = retries, notFoundMessage = "Their voice isn't available right now.")
        runCatching { DexJson.decodeFromString(PhonemesResponse.serializer(), textResp) }
            .getOrElse { throw VoiceException("Dex sent something unexpected.") }
    }

    /** Legacy tiny-voca downloader (kept for backward-compatibility tests). */
    suspend fun model(client: OkHttpClient, session: DexSession, dir: File, onProgress: (Float) -> Unit = {}): File = withContext(Dispatchers.IO) {
        val file = modelFile(dir)
        dir.listFiles()?.filter { it.isFile && it.name.startsWith("tiny-voca-") && it.name != file.name }?.forEach { it.delete() }
        if (file.isFile && file.length() > 0) return@withContext file
        dir.mkdirs()
        val part = File(dir, "${file.name}.part")
        val url = session.serverUrl.newBuilder().encodedPath("/api/voice/model/model.onnx").addQueryParameter("v", Voices.modelVersion).build()
        val request = Request.Builder()
            .url(url)
            .header("Cookie", "${DexAuth.SESSION_COOKIE}=${session.token}")
            .header("User-Agent", DexAuth.USER_AGENT)
            .get()
            .build()
        try {
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) {
                    throw VoiceException(if (response.code == 401) "Sign in again to use calls." else "Couldn't download the voice (${response.code}).", response.code)
                }
                val total = response.body.contentLength()
                var loaded = 0L
                var reported = -1
                part.outputStream().use { out ->
                    response.body.byteStream().use { input ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            coroutineContext.ensureActive()
                            val read = input.read(buffer)
                            if (read < 0) break
                            out.write(buffer, 0, read)
                            loaded += read
                            if (total > 0) {
                                val percent = (loaded * 100 / total).toInt()
                                if (percent != reported) {
                                    reported = percent
                                    onProgress(loaded.toFloat() / total)
                                }
                            }
                        }
                    }
                }
                if (total > 0 && loaded != total) throw VoiceException("The voice's download was cut short. Try again.")
            }
            if (!part.renameTo(file)) throw VoiceException("Couldn't save the voice.")
            file
        } catch (error: IOException) {
            throw VoiceException("Couldn't download the voice: ${error.message ?: "network error"}")
        } finally {
            part.delete()
        }
    }

    private suspend fun fetchText(
        client: OkHttpClient,
        request: Request,
        retries: Int = 2,
        notFoundMessage: String,
    ): String {
        var attempt = 0
        while (true) {
            val (code, text) = try {
                client.newCall(request).execute().use { it.code to it.body.string() }
            } catch (error: IOException) {
                throw VoiceException("Couldn't reach Dex: ${error.message ?: "network error"}")
            }
            when {
                code in 200..299 -> return text
                code == 503 && attempt < retries -> {
                    attempt++
                    delay(1_000L * attempt)
                }
                code == 401 -> throw VoiceException("Sign in again to use calls.", 401)
                code == 404 -> throw VoiceException(notFoundMessage, 404)
                else -> throw VoiceException("Their voice isn't available right now.", code)
            }
        }
    }

    private fun cleanupLegacyTinyVoca(dir: File) {
        dir.listFiles()?.forEach { child ->
            if (child.isFile && child.name.startsWith("tiny-voca-") && child.name.endsWith(".onnx")) {
                child.delete()
            }
        }
    }
}
