@preconcurrency import AVFoundation
import DexCore
import Foundation

/// Decoded audio clip prepared for both Whisper transcription (16 kHz mono) and Reverb-TTS voice cloning (24 kHz mono).
public struct DecodedVoiceClip: Sendable, Hashable {
    public let samples16k: [Float]
    public let samples24k: [Float]
    public let duration: Double
    public let peaks: [Float]

    public init(samples16k: [Float], samples24k: [Float], duration: Double, peaks: [Float]) {
        self.samples16k = samples16k
        self.samples24k = samples24k
        self.duration = duration
        self.peaks = peaks
    }
}

/// Decodes uploaded audio files (WAV, M4A, MP3, AAC, FLAC, CAF, AIFF) or raw PCM recordings into
/// normalized 16 kHz + 24 kHz mono Float32 buffers ready for Whisper and Reverb-TTS voice cloning.
public enum VoiceAudioDecoder {
    /// Decodes an audio file URL (handling security-scoped file picker URLs automatically).
    public static func decodeFile(at url: URL) async throws -> DecodedVoiceClip {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }

        let (mono, sampleRate) = try await readMonoPCM(from: url)
        return try prepareClip(mono: mono, sampleRate: sampleRate)
    }

    /// Resamples and validates an already-decoded mono PCM buffer (e.g. from microphone capture).
    public static func prepareClip(mono: [Float], sampleRate: Double) throws -> DecodedVoiceClip {
        guard !mono.isEmpty, sampleRate > 0 else {
            throw VoiceError("That audio clip is empty or unreadable.")
        }
        let rawDuration = Double(mono.count) / sampleRate
        guard rawDuration >= Double(VoiceCodec.minSeconds) - 0.05 else {
            throw VoiceError("Voice clips need to be at least \(VoiceCodec.minSeconds) seconds long (got \(String(format: "%.1f", rawDuration))s).")
        }

        // Trim to at most 20 seconds so both Whisper (<=29s) and Reverb Higgs encoder (<=20s) process it in one pass.
        let maxInputSamples = Int(Double(VoiceCodec.maxSeconds) * sampleRate)
        let trimmed: [Float] = mono.count > maxInputSamples ? Array(mono.prefix(maxInputSamples)) : mono

        var samples24k = resample(trimmed, from: sampleRate, to: Double(VoiceText.sampleRate))
        var samples16k = resample(trimmed, from: sampleRate, to: Double(VoiceText.whisperSampleRate))

        let max24k = VoiceCodec.maxFrames * VoiceCodec.frameSamples
        if samples24k.count > max24k { samples24k = Array(samples24k.prefix(max24k)) }
        let max16k = VoiceCodec.maxSeconds * VoiceText.whisperSampleRate
        if samples16k.count > max16k { samples16k = Array(samples16k.prefix(max16k)) }

        guard samples24k.count >= VoiceCodec.minFrames * VoiceCodec.frameSamples else {
            throw VoiceError("Voice clips need to be at least \(VoiceCodec.minSeconds) seconds long.")
        }

        let duration = Double(samples24k.count) / Double(VoiceText.sampleRate)
        let peaks = computePeaks(samples24k, bars: 64)
        return DecodedVoiceClip(samples16k: samples16k, samples24k: samples24k, duration: duration, peaks: peaks)
    }

    /// Reads any supported audio file into a mono Float32 buffer using `AVAudioFile` (fast path) with `AVAssetReader` fallback.
    private static func readMonoPCM(from url: URL) async throws -> ([Float], Double) {
        if let file = try? AVAudioFile(forReading: url) {
            let format = file.processingFormat
            let frameCount = AVAudioFrameCount(min(file.length, Int64(format.sampleRate * Double(VoiceCodec.maxSeconds + 2))))
            if frameCount > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) {
                try file.read(into: buffer, frameCount: frameCount)
                if let channels = buffer.floatChannelData {
                    let frames = Int(buffer.frameLength)
                    let chCount = Int(format.channelCount)
                    var mono = [Float](repeating: 0, count: frames)
                    if chCount == 1 {
                        mono.withUnsafeMutableBufferPointer { dst in
                            dst.baseAddress?.update(from: channels[0], count: frames)
                        }
                    } else {
                        let inv = 1.0 / Float(chCount)
                        for c in 0..<chCount {
                            let src = channels[c]
                            for i in 0..<frames { mono[i] += src[i] * inv }
                        }
                    }
                    if !mono.isEmpty { return (mono, format.sampleRate) }
                }
            }
        }

        // Fallback via AVAssetReader for compressed containers (MP3, M4A, AAC, MOV audio tracks).
        let asset = AVURLAsset(url: url)
        let tracks = try await asset.loadTracks(withMediaType: .audio)
        guard let track = tracks.first else {
            throw VoiceError("No audio track found in that file.")
        }
        let reader = try AVAssetReader(asset: asset)
        let outputSettings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
            AVNumberOfChannelsKey: 1,
            AVSampleRateKey: VoiceText.sampleRate
        ]
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: outputSettings)
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { throw VoiceError("Couldn't decode that audio format.") }
        reader.add(output)
        guard reader.startReading() else { throw VoiceError("Couldn't read that audio file.") }

        var samples: [Float] = []
        let maxSamples = (VoiceCodec.maxSeconds + 2) * VoiceText.sampleRate
        while reader.status == .reading, samples.count < maxSamples, let sampleBuffer = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sampleBuffer) else { continue }
            let byteLen = CMBlockBufferGetDataLength(block)
            let count = byteLen / MemoryLayout<Float>.stride
            var chunk = [Float](repeating: 0, count: count)
            chunk.withUnsafeMutableBytes { ptr in
                if let base = ptr.baseAddress {
                    CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: byteLen, destination: base)
                }
            }
            samples.append(contentsOf: chunk)
        }
        reader.cancelReading()
        guard !samples.isEmpty else { throw VoiceError("Couldn't read audio samples from that file.") }
        return (samples, Double(VoiceText.sampleRate))
    }

    /// High-quality linear-interpolated resampler with anti-aliasing box filter when downsampling.
    public static func resample(_ input: [Float], from srcRate: Double, to dstRate: Double) -> [Float] {
        guard !input.isEmpty else { return [] }
        if abs(srcRate - dstRate) < 1.0 { return input }
        let ratio = srcRate / dstRate
        let outCount = max(1, Int(floor(Double(input.count) / ratio)))
        var out = [Float](repeating: 0, count: outCount)

        if ratio > 1.05 {
            // Simple windowed averaging filter for downsampling to reduce aliasing.
            let halfWidth = max(1, Int(ceil(ratio * 0.5)))
            for i in 0..<outCount {
                let center = Double(i) * ratio
                let lo = max(0, Int(floor(center)) - halfWidth)
                let hi = min(input.count - 1, Int(ceil(center)) + halfWidth)
                var sum: Float = 0
                var weightSum: Float = 0
                for j in lo...hi {
                    let dist = abs(Double(j) - center) / Double(halfWidth + 1)
                    let w = Float(max(0.0, 1.0 - dist))
                    sum += input[j] * w
                    weightSum += w
                }
                out[i] = weightSum > 0 ? sum / weightSum : 0
            }
        } else {
            for i in 0..<outCount {
                let pos = Double(i) * ratio
                let idx = Int(floor(pos))
                let frac = Float(pos - Double(idx))
                let a = input[min(idx, input.count - 1)]
                let b = input[min(idx + 1, input.count - 1)]
                out[i] = a + (b - a) * frac
            }
        }
        return out
    }

    /// Computes normalized 0...1 waveform peaks for UI preview bars.
    public static func computePeaks(_ samples: [Float], bars: Int = 64) -> [Float] {
        guard !samples.isEmpty, bars > 0 else { return [] }
        let step = max(1, samples.count / bars)
        var peaks = [Float](repeating: 0, count: bars)
        var maxPeak: Float = 0.001
        for b in 0..<bars {
            let start = b * step
            let end = min(samples.count, start + step)
            var peak: Float = 0
            for i in start..<end {
                let v = abs(samples[i])
                if v > peak { peak = v }
            }
            peaks[b] = peak
            if peak > maxPeak { maxPeak = peak }
        }
        return peaks.map { min(1, $0 / maxPeak) }
    }
}
