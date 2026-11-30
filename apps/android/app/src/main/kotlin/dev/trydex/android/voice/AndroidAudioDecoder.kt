package dev.trydex.android.voice

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import dev.trydex.core.client.VoiceException
import dev.trydex.core.model.VoiceCodec
import dev.trydex.core.model.Voices
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.nio.ByteOrder
import kotlin.coroutines.coroutineContext
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Decoded audio clip ready for Whisper transcription (16 kHz), Reverb voice cloning (24 kHz),
 * playback preview, and waveform display (64 peaks).
 */
class DecodedVoiceClip(
    val samples16k: FloatArray,
    val samples24k: FloatArray,
    val duration: Double,
    val peaks: FloatArray,
)

/**
 * Decodes any Android-supported audio file URI (MP3, M4A/AAC, WAV, FLAC, OGG, Opus, WebM) using
 * `MediaExtractor` + `MediaCodec`, mixes to mono float PCM, validates/trims to 3-20 s, and resamples
 * to 16 kHz (Whisper) and 24 kHz (Reverb-TTS).
 */
object AndroidAudioDecoder {
    private const val PEAK_BARS = 64

    suspend fun decodeUri(context: Context, uri: Uri): DecodedVoiceClip = withContext(Dispatchers.IO) {
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(context, uri, null)
            var audioTrack = -1
            var inputFormat: MediaFormat? = null
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val mime = fmt.getString(MediaFormat.KEY_MIME) ?: continue
                if (mime.startsWith("audio/")) {
                    audioTrack = i
                    inputFormat = fmt
                    break
                }
            }
            if (audioTrack < 0 || inputFormat == null) {
                throw VoiceException("No audio track found in that file.")
            }
            extractor.selectTrack(audioTrack)
            val mime = inputFormat.getString(MediaFormat.KEY_MIME)!!
            val codec = MediaCodec.createDecoderByType(mime)
            try {
                codec.configure(inputFormat, null, null, 0)
                codec.start()

                var sampleRate = inputFormat.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                var channelCount = inputFormat.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceAtLeast(1)
                var pcmEncoding = if (Build.VERSION.SDK_INT >= 24 && inputFormat.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                    inputFormat.getInteger(MediaFormat.KEY_PCM_ENCODING)
                } else {
                    AudioFormat.ENCODING_PCM_16BIT
                }

                // Cap decoded mono samples at 20.5 seconds at source sample rate so large files stay fast & bounded.
                var maxMonoSamples = ((VoiceCodec.MAX_SECONDS + 0.5) * sampleRate).roundToInt()
                val chunks = ArrayList<FloatArray>()
                var totalMono = 0
                val info = MediaCodec.BufferInfo()
                var inputDone = false
                var outputDone = false

                while (!outputDone && totalMono < maxMonoSamples) {
                    coroutineContext.ensureActive()
                    if (!inputDone) {
                        val inIdx = codec.dequeueInputBuffer(10_000)
                        if (inIdx >= 0) {
                            val buf = codec.getInputBuffer(inIdx)!!
                            val read = extractor.readSampleData(buf, 0)
                            if (read < 0) {
                                codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                inputDone = true
                            } else {
                                codec.queueInputBuffer(inIdx, 0, read, extractor.sampleTime, 0)
                                extractor.advance()
                            }
                        }
                    }

                    val outIdx = codec.dequeueOutputBuffer(info, 10_000)
                    when {
                        outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            val outFmt = codec.outputFormat
                            if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                                sampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                                maxMonoSamples = ((VoiceCodec.MAX_SECONDS + 0.5) * sampleRate).roundToInt()
                            }
                            if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                                channelCount = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceAtLeast(1)
                            }
                            if (Build.VERSION.SDK_INT >= 24 && outFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                                pcmEncoding = outFmt.getInteger(MediaFormat.KEY_PCM_ENCODING)
                            }
                        }
                        outIdx >= 0 -> {
                            val buf = codec.getOutputBuffer(outIdx)
                            if (buf != null && info.size > 0) {
                                buf.position(info.offset)
                                buf.limit(info.offset + info.size)
                                val mono = pcmBytesToMonoFloat(buf, info.size, channelCount, pcmEncoding)
                                if (mono.isNotEmpty()) {
                                    chunks.add(mono)
                                    totalMono += mono.size
                                }
                            }
                            codec.releaseOutputBuffer(outIdx, false)
                            if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                                outputDone = true
                            }
                        }
                    }
                }

                val mono = FloatArray(totalMono)
                var pos = 0
                for (c in chunks) {
                    System.arraycopy(c, 0, mono, pos, c.size)
                    pos += c.size
                }
                fromMonoPcm(mono, sampleRate)
            } finally {
                runCatching { codec.stop() }
                runCatching { codec.release() }
            }
        } catch (e: VoiceException) {
            throw e
        } catch (e: Exception) {
            throw VoiceException("Couldn't decode that audio file: ${e.message ?: "unsupported format"}")
        } finally {
            runCatching { extractor.release() }
        }
    }

    /** Wraps raw 24 kHz mono PCM samples (e.g. from live mic recording) into a validated [DecodedVoiceClip]. */
    fun fromPcm24k(samples24k: FloatArray): DecodedVoiceClip = fromMonoPcm(samples24k, Voices.SAMPLE_RATE)

    private fun fromMonoPcm(rawMono: FloatArray, sourceSampleRate: Int): DecodedVoiceClip {
        if (rawMono.isEmpty() || sourceSampleRate <= 0) {
            throw VoiceException("Audio clip is empty.")
        }
        val maxSourceSamples = VoiceCodec.MAX_SECONDS * sourceSampleRate
        val trimmedSource = if (rawMono.size > maxSourceSamples) rawMono.copyOf(maxSourceSamples) else rawMono
        val samples24k = resample(trimmedSource, sourceSampleRate, Voices.SAMPLE_RATE)
        val duration = samples24k.size.toDouble() / Voices.SAMPLE_RATE.toDouble()
        if (duration < VoiceCodec.MIN_SECONDS.toDouble()) {
            throw VoiceException("Voice clip must be at least ${VoiceCodec.MIN_SECONDS} seconds long (got ${"%.1f".format(duration)} s).")
        }
        val samples16k = resample(trimmedSource, sourceSampleRate, Voices.WHISPER_SAMPLE_RATE)
        val peaks = computePeaks(samples24k, PEAK_BARS)
        return DecodedVoiceClip(
            samples16k = samples16k,
            samples24k = samples24k,
            duration = (duration * 100.0).roundToInt() / 100.0,
            peaks = peaks,
        )
    }

    private fun pcmBytesToMonoFloat(
        buffer: java.nio.ByteBuffer,
        sizeBytes: Int,
        channels: Int,
        encoding: Int,
    ): FloatArray {
        val slice = buffer.slice().order(ByteOrder.LITTLE_ENDIAN)
        return when (encoding) {
            AudioFormat.ENCODING_PCM_FLOAT -> {
                val frames = sizeBytes / (4 * channels)
                if (frames <= 0) return FloatArray(0)
                val floats = slice.asFloatBuffer()
                FloatArray(frames) {
                    var sum = 0f
                    for (c in 0 until channels) sum += floats.get()
                    (sum / channels).coerceIn(-1f, 1f)
                }
            }
            AudioFormat.ENCODING_PCM_8BIT -> {
                val frames = sizeBytes / channels
                if (frames <= 0) return FloatArray(0)
                FloatArray(frames) {
                    var sum = 0f
                    for (c in 0 until channels) {
                        val u = slice.get().toInt() and 0xFF
                        sum += (u - 128) / 128f
                    }
                    (sum / channels).coerceIn(-1f, 1f)
                }
            }
            else -> {
                val frames = sizeBytes / (2 * channels)
                if (frames <= 0) return FloatArray(0)
                val shorts = slice.asShortBuffer()
                FloatArray(frames) {
                    var sum = 0f
                    for (c in 0 until channels) sum += shorts.get() / 32768f
                    (sum / channels).coerceIn(-1f, 1f)
                }
            }
        }
    }

    /** Linear/box-averaged resampling from [fromRate] to [toRate]. */
    fun resample(input: FloatArray, fromRate: Int, toRate: Int): FloatArray {
        if (input.isEmpty() || fromRate == toRate) return input.copyOf()
        val ratio = fromRate.toDouble() / toRate.toDouble()
        val outLen = max(1, (input.size.toDouble() / ratio).roundToInt())
        val out = FloatArray(outLen)
        if (ratio > 1.0) {
            // Downsampling: average across the input span for anti-aliasing.
            for (i in 0 until outLen) {
                val start = i * ratio
                val end = min(input.size.toDouble(), (i + 1) * ratio)
                val i0 = start.toInt().coerceIn(0, input.lastIndex)
                val i1 = max(i0 + 1, end.toInt().coerceAtMost(input.size))
                var sum = 0f
                for (k in i0 until i1) sum += input[k]
                out[i] = sum / (i1 - i0)
            }
        } else {
            // Upsampling: linear interpolation.
            for (i in 0 until outLen) {
                val src = i * ratio
                val i0 = src.toInt().coerceIn(0, input.lastIndex)
                val i1 = min(i0 + 1, input.lastIndex)
                val frac = (src - i0).toFloat()
                out[i] = input[i0] * (1f - frac) + input[i1] * frac
            }
        }
        return out
    }

    fun computePeaks(samples: FloatArray, bars: Int = PEAK_BARS): FloatArray {
        if (samples.isEmpty() || bars <= 0) return FloatArray(bars)
        val out = FloatArray(bars)
        val step = max(1, samples.size / bars)
        var maxPeak = 0.001f
        for (b in 0 until bars) {
            val from = b * step
            val to = if (b == bars - 1) samples.size else min(samples.size, from + step)
            var peak = 0f
            for (i in from until to) {
                val a = abs(samples[i])
                if (a > peak) peak = a
            }
            out[b] = peak
            if (peak > maxPeak) maxPeak = peak
        }
        for (b in out.indices) out[b] = (out[b] / maxPeak).coerceIn(0.06f, 1f)
        return out
    }
}

/**
 * Simple 24 kHz mono microphone recorder capped at 20 s for zero-shot voice cloning in [CloneVoiceSheet].
 * Caller must already hold `android.permission.RECORD_AUDIO`.
 */
class VoiceClipRecorder {
    private val lock = Any()
    private var recorder: AudioRecord? = null
    private var thread: Thread? = null
    @Volatile private var recording = false
    private val chunks = ArrayList<FloatArray>()
    private var totalSamples = 0

    @SuppressLint("MissingPermission")
    fun start(onProgress: (seconds: Double, level: Float) -> Unit, onAutoStop: (FloatArray) -> Unit) {
        stopInternal(deliver = false)
        val minBuf = AudioRecord.getMinBufferSize(
            Voices.SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        ).coerceAtLeast(Voices.SAMPLE_RATE / 5 * 2)
        val ar = AudioRecord(
            MediaRecorder.AudioSource.MIC,
            Voices.SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            minBuf * 2,
        )
        if (ar.state != AudioRecord.STATE_INITIALIZED) {
            ar.release()
            throw VoiceException("Couldn't open the microphone.")
        }
        synchronized(lock) {
            chunks.clear()
            totalSamples = 0
            recorder = ar
            recording = true
        }
        ar.startRecording()
        val maxSamples = VoiceCodec.MAX_SECONDS * Voices.SAMPLE_RATE
        val worker = Thread({
            val buf = ShortArray(2_400) // 100 ms at 24 kHz
            var reachedMax = false
            while (recording) {
                val read = ar.read(buf, 0, buf.size)
                if (read <= 0) break
                val take = min(read, maxSamples - totalSamples)
                if (take <= 0) {
                    reachedMax = true
                    break
                }
                val floats = FloatArray(take)
                var peak = 0f
                for (i in 0 until take) {
                    val f = buf[i] / 32768f
                    floats[i] = f
                    val a = abs(f)
                    if (a > peak) peak = a
                }
                val secs: Double
                synchronized(lock) {
                    chunks.add(floats)
                    totalSamples += take
                    secs = totalSamples.toDouble() / Voices.SAMPLE_RATE.toDouble()
                }
                onProgress(secs, (peak * 2.5f).coerceIn(0f, 1f))
                if (totalSamples >= maxSamples) {
                    reachedMax = true
                    break
                }
            }
            if (reachedMax) {
                val pcm = stopInternal(deliver = true)
                if (pcm != null) onAutoStop(pcm)
            }
        }, "dex-voice-recorder").apply { isDaemon = true }
        thread = worker
        worker.start()
    }

    fun stop(): FloatArray = stopInternal(deliver = true) ?: FloatArray(0)

    fun cancel() {
        stopInternal(deliver = false)
    }

    private fun stopInternal(deliver: Boolean): FloatArray? {
        recording = false
        val ar: AudioRecord?
        val t: Thread?
        synchronized(lock) {
            ar = recorder
            recorder = null
            t = thread
            thread = null
        }
        ar?.let {
            runCatching { it.stop() }
            runCatching { it.release() }
        }
        if (t != null && t !== Thread.currentThread()) {
            runCatching { t.join(500) }
        }
        if (!deliver) {
            synchronized(lock) { chunks.clear(); totalSamples = 0 }
            return null
        }
        synchronized(lock) {
            val out = FloatArray(totalSamples)
            var pos = 0
            for (c in chunks) {
                System.arraycopy(c, 0, out, pos, c.size)
                pos += c.size
            }
            chunks.clear()
            totalSamples = 0
            return out
        }
    }
}
