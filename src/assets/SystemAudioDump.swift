// SystemAudioDump.swift
// Captures all system audio via ScreenCaptureKit and writes raw PCM
// (Int16, little-endian, mono, 24000 Hz) to stdout.
// Requires macOS 13.0+  •  "Screen & System Audio Recording" permission.

import Foundation
import ScreenCaptureKit

let TARGET_SAMPLE_RATE: Double = 24000.0

// ── Global strong references (prevent ARC deallocation) ──────────────────────
var gStream: SCStream?
var gCapture: AudioCapture?

// ── Audio capture delegate ────────────────────────────────────────────────────
@available(macOS 13.0, *)
class AudioCapture: NSObject, SCStreamDelegate, SCStreamOutput {

    func stream(_ stream: SCStream,
                didOutputSampleBuffer buf: CMSampleBuffer,
                of type: SCStreamOutputType) {
        guard type == .audio else { return }

        guard let fmtDesc = CMSampleBufferGetFormatDescription(buf),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc)
        else { return }

        let asbd             = asbdPtr.pointee
        let srcRate          = asbd.mSampleRate
        let srcChannels      = Int(asbd.mChannelsPerFrame)
        let bitsPerSample    = Int(asbd.mBitsPerChannel)
        let isFloat          = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let numFrames        = CMSampleBufferGetNumSamples(buf)

        guard numFrames > 0, isFloat, bitsPerSample == 32 else { return }

        guard let blockBuf = CMSampleBufferGetDataBuffer(buf) else { return }
        var dataLen = 0
        var rawPtr: UnsafeMutablePointer<CChar>?
        guard CMBlockBufferGetDataPointer(blockBuf, atOffset: 0,
                                          lengthAtOffsetOut: nil,
                                          totalLengthOut: &dataLen,
                                          dataPointerOut: &rawPtr) == noErr,
              let ptr = rawPtr, dataLen >= 4 else { return }

        let totalFloats = dataLen / 4
        let f32 = UnsafeBufferPointer(
            start: UnsafeRawPointer(ptr).assumingMemoryBound(to: Float32.self),
            count: totalFloats)

        // ── Mix to mono ───────────────────────────────────────────────────────
        let ch = max(1, srcChannels)
        var mono = [Float32]()

        if isNonInterleaved {
            let framesPerCh = min(numFrames, totalFloats / ch)
            mono.reserveCapacity(framesPerCh)
            for i in 0..<framesPerCh {
                var s: Float32 = 0
                for c in 0..<ch { let idx = c * numFrames + i; if idx < totalFloats { s += f32[idx] } }
                mono.append(s / Float32(ch))
            }
        } else {
            let framesAvail = min(numFrames, totalFloats / ch)
            mono.reserveCapacity(framesAvail)
            for i in 0..<framesAvail {
                var s: Float32 = 0
                for c in 0..<ch { let idx = i * ch + c; if idx < totalFloats { s += f32[idx] } }
                mono.append(s / Float32(ch))
            }
        }

        guard !mono.isEmpty else { return }

        // ── Resample to 24 kHz ────────────────────────────────────────────────
        let ratio    = srcRate / TARGET_SAMPLE_RATE
        let outCount = max(1, Int(Double(mono.count) / ratio))
        var out      = [Int16](repeating: 0, count: outCount)

        for i in 0..<outCount {
            let pos = Double(i) * ratio
            let lo  = Int(pos)
            let hi  = min(lo + 1, mono.count - 1)
            let t   = Float32(pos - Double(lo))
            let s   = mono[lo] + t * (mono[hi] - mono[lo])
            out[i]  = Int16(max(-32768, min(32767, Int32(s * 32767))))
        }

        out.withUnsafeBytes { FileHandle.standardOutput.write(Data($0)) }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        fputs("SystemAudioDump: stream stopped: \(error.localizedDescription)\n", stderr)
        exit(0)
    }
}

// ── Entry point ───────────────────────────────────────────────────────────────
guard #available(macOS 13.0, *) else {
    fputs("SystemAudioDump: requires macOS 13.0+\n", stderr)
    exit(1)
}

Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(
            false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else {
            fputs("SystemAudioDump: no display found\n", stderr); exit(1)
        }

        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio        = true
        config.sampleRate           = 48000
        config.channelCount         = 2
        config.width                = 2
        config.height               = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)

        // Store in globals so ARC never deallocates them
        let cap    = AudioCapture()
        let stream = SCStream(filter: filter, configuration: config, delegate: cap)
        gCapture   = cap
        gStream    = stream

        try stream.addStreamOutput(cap, type: .audio,
                                   sampleHandlerQueue: .global(qos: .userInteractive))
        try await stream.startCapture()
        fputs("SystemAudioDump: running — writing Int16 mono 24kHz to stdout\n", stderr)

    } catch {
        fputs("SystemAudioDump: failed — \(error.localizedDescription)\n", stderr)
        fputs("  → System Settings → Privacy & Security → Screen & System Audio Recording\n", stderr)
        exit(1)
    }
}

// Block forever — do NOT let main thread exit
RunLoop.main.run()
