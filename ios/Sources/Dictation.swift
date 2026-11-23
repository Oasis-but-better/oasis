import AVFoundation
import Speech
import SwiftUI

/// Dictation in the composer. Tap the mic to start and the square to stop (a tap toggles; holding is awkward
/// next to the text field and its keyboard).
///
/// With a live Mac, the iPhone streams 16 kHz mono 16-bit PCM over the Mac's WebSocket (docs/protocol.md,
/// `dictation.start`, binary frames, `dictation.stop`). The Mac transcribes with Groq Whisper and answers with `draft`
/// frames about every 1.5 s (the latest 10 s) and one `final` for the whole recording. Otherwise (demo mode, or the
/// Mac out of reach) Apple's recognizer runs on this iPhone, on-device when the language supports it.
/// Recordings stop at 2 minutes.
@MainActor @Observable
final class Dictation {
    enum Phase: Equatable {
        case idle, recording, transcribing
    }

    static let limitTenths = 1200
    private static let barCount = 64

    var phase: Phase = .idle
    var levels = Array(repeating: CGFloat(0), count: Dictation.barCount)
    var interim = ""
    var onDevice = false
    /// A short inline problem (permission off, no speech, Mac error). Cleared when the next recording starts.
    var message: String?
    private var tenths = 0
    private var loop: Task<Void, Never>?
    private var finish: ((String) -> Void)?

    private var capture: AudioCapture?
    private var live: LiveSync?
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var lastText = ""
    private var timeout: Task<Void, Never>?
    /// Bumped on each start and cancel; a late callback from an older recording sees a different value and does nothing.
    private var generation = 0

    var clock: String { String(format: "%d:%02d", tenths / 600, (tenths / 10) % 60) }
    var prompt: String {
        phase == .transcribing ? "Transcribing…" : onDevice ? "Listening on this iPhone…" : "Listening…"
    }

    /// Where an automatic stop at the time limit delivers its text.
    func onLimit(_ deliver: @escaping (String) -> Void) { finish = deliver }

    func start(live: LiveSync?) {
        guard phase == .idle else { return }
        generation += 1
        let gen = generation
        message = nil
        interim = ""
        lastText = ""
        tenths = 0
        levels = Array(repeating: 0, count: Self.barCount)
        phase = .recording
        Task {
            guard await Self.micAllowed() else { return fail("Microphone access is off. Turn it on in Settings.", gen) }
            guard gen == generation, phase == .recording else { return }
            if let live, live.canDictate, begin(remote: live, gen) { return }
            await beginOnDevice(gen)
        }
    }

    func stop(_ deliver: @escaping (String) -> Void) {
        guard phase == .recording else { return }
        finish = deliver
        loop?.cancel()
        capture?.stop(); capture = nil
        phase = .transcribing
        let gen = generation
        if let live, onDevice == false {
            live.dictationStop()
        } else {
            request?.endAudio()
        }
        // Whatever the recognizer or the Mac does, the composer does not wait for ever.
        timeout = Task {
            try? await Task.sleep(for: .seconds(onDevice ? 3 : 20))
            guard gen == generation, phase == .transcribing else { return }
            complete(lastText, gen)
        }
    }

    func cancel() {
        generation += 1
        tearDown()
        live?.dictationCancel(); live = nil
        reset()
    }

    // MARK: Mac

    /// True when the Mac took the recording.
    private func begin(remote sync: LiveSync, _ gen: Int) -> Bool {
        let id = sync.dictationStart { [weak self] event in
            guard let self, gen == self.generation else { return }
            switch event {
            case .draft(let t): self.lastText = t; self.interim = t
            case .final(let t): self.complete(t, gen)
            case .failed(let m): self.fail(m, gen)
            }
        }
        guard id != nil else { return false }
        live = sync
        onDevice = false
        guard startCapture(gen, onPCM: { [weak sync] pcm in sync?.dictationPush(pcm) }, onBuffer: nil) else {
            sync.dictationCancel(); live = nil
            return false
        }
        startClock(gen)
        return true
    }

    // MARK: On this iPhone

    private func beginOnDevice(_ gen: Int) async {
        guard await Self.speechAllowed() else { return fail("Speech recognition is off. Turn it on in Settings.", gen) }
        guard gen == generation, phase == .recording else { return }
        let r = SFSpeechRecognizer(locale: Locale.current) ?? SFSpeechRecognizer()
        guard let r, r.isAvailable else { return fail("Speech recognition is not available right now.", gen) }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if r.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        recognizer = r; request = req
        onDevice = true
        task = r.recognitionTask(with: req) { [weak self] result, error in
            // The callback arrives on an arbitrary queue; read the plain values here.
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let failed = error != nil
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self, gen == self.generation else { return }
                    if let text { self.lastText = text; if self.phase == .recording { self.interim = text } }
                    if self.phase == .transcribing, isFinal || failed { self.complete(self.lastText, gen) }
                }
            }
        }
        guard startCapture(gen, onPCM: nil, onBuffer: { [weak req] buffer in req?.append(buffer) }) else {
            return fail("Could not start the microphone.", gen)
        }
        startClock(gen)
    }

    // MARK: Shared

    private func startCapture(_ gen: Int, onPCM: ((Data) -> Void)?, onBuffer: ((AVAudioPCMBuffer) -> Void)?) -> Bool {
        let c = AudioCapture()
        c.onPCM = { pcm in DispatchQueue.main.async { onPCM?(pcm) } }
        c.onBuffer = onBuffer
        c.onLevel = { level in
            DispatchQueue.main.async {
                MainActor.assumeIsolated { [weak self] in
                    guard let self, gen == self.generation, self.phase == .recording else { return }
                    self.levels.removeFirst()
                    self.levels.append(CGFloat(level))
                }
            }
        }
        guard (try? c.start()) != nil else { return false }
        capture = c
        return true
    }

    private func startClock(_ gen: Int) {
        loop = Task {
            while !Task.isCancelled && phase == .recording && gen == generation {
                try? await Task.sleep(for: .milliseconds(100))
                tenths += 1
                if tenths >= Self.limitTenths, let finish { stop(finish) }
            }
        }
    }

    private func complete(_ text: String, _ gen: Int) {
        guard gen == generation, phase != .idle else { return }
        let deliver = finish
        tearDown()
        reset()
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { message = "No speech heard." } else { deliver?(text) }
    }

    private func fail(_ m: String, _ gen: Int) {
        guard gen == generation else { return }
        generation += 1
        tearDown()
        live?.dictationCancel(); live = nil
        reset()
        message = m
    }

    private func tearDown() {
        loop?.cancel(); timeout?.cancel()
        capture?.stop(); capture = nil
        task?.cancel(); task = nil
        request = nil; recognizer = nil
        live = nil
    }

    private func reset() {
        phase = .idle
        interim = ""
        levels = Array(repeating: 0, count: Self.barCount)
    }

    private static func micAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default: return await AVAudioApplication.requestRecordPermission()
        }
    }

    private static func speechAllowed() async -> Bool {
        if SFSpeechRecognizer.authorizationStatus() == .authorized { return true }
        return await withCheckedContinuation { c in
            SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0 == .authorized) }
        }
    }
}

/// The microphone through AVAudioEngine. Every tap buffer goes out as 16 kHz mono 16-bit little-endian PCM
/// (`onPCM`, what the Mac expects) and as the raw input buffer (`onBuffer`, for Apple's recognizer), with a 0...1 level.
/// Callbacks run on the audio thread.
final class AudioCapture: @unchecked Sendable {
    var onPCM: ((Data) -> Void)?
    var onBuffer: ((AVAudioPCMBuffer) -> Void)?
    var onLevel: ((Float) -> Void)?

    private let engine = AVAudioEngine()
    private var running = false

    func start() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)
        let input = engine.inputNode
        let inFormat = input.outputFormat(forBus: 0)
        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: inFormat, to: outFormat) else { throw CocoaError(.featureUnsupported) }
        input.installTap(onBus: 0, bufferSize: 4096, format: inFormat) { [weak self] buffer, _ in
            guard let self else { return }
            self.onBuffer?(buffer)
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16_000 / inFormat.sampleRate) + 32
            guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
            var fed = false
            var error: NSError?
            converter.convert(to: out, error: &error) { _, status in
                if fed { status.pointee = .noDataNow; return nil }
                fed = true
                status.pointee = .haveData
                return buffer
            }
            guard error == nil, out.frameLength > 0, let samples = out.int16ChannelData?[0] else { return }
            let count = Int(out.frameLength)
            self.onPCM?(Data(bytes: samples, count: count * 2))
            var sum: Float = 0
            for i in 0..<count { let v = Float(samples[i]) / 32768; sum += v * v }
            let rms = (sum / Float(count)).squareRoot()
            self.onLevel?(min(1, max(0.04, rms * 6)))
        }
        engine.prepare()
        try engine.start()
        running = true
    }

    func stop() {
        guard running else { return }
        running = false
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
