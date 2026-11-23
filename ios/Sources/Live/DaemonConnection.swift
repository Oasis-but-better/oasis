import Foundation

enum PairError: LocalizedError {
    case badHost, badCode, timeout, daemon(String), network(String)

    var errorDescription: String? {
        switch self {
        case .badHost: "That address is not valid. Use the Mac's Tailscale name, like mac-mini.tailnet.ts.net."
        case .badCode: "That code did not match. Run oasis pair again for a new one."
        case .timeout: "The Mac did not answer. Check that Tailscale is on for both devices and that oasis start is running."
        case .daemon(let m): m
        case .network(let m): "Could not reach the Mac. \(m)"
        }
    }
}

/// One WebSocket to one daemon: hello with cursors, then frames until it drops. Reconnects with
/// backoff and reports a link state per docs/connection-and-cache.md:
/// `reconnecting` for the first 30 s after a drop, then `unavailable`; `offline` while the iPhone has no network.
@MainActor
final class DaemonConnection {
    let machine: PairedMachine
    private let token: String
    private let version: String

    var cursors: () -> [String: Int] = { [:] }
    var onFrame: (ServerFrame) -> Void = { _ in }
    var onLink: (LinkState) -> Void = { _ in }
    /// The daemon refused the token. The connection stops; the owner decides what to do.
    var onUnpaired: () -> Void = {}

    private(set) var link: LinkState = .reconnecting
    private var networkUp = true
    private var runner: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    /// The backoff sleep, so a network change can cut it short.
    private var wake: Task<Void, Never>?

    /// Backoff steps in seconds; the last one repeats.
    static let backoff: [Double] = [1, 2, 4, 8, 15, 30]
    /// How long a dropped link counts as `reconnecting` before it counts as `unavailable`.
    static let reconnectWindow: TimeInterval = 30

    init(machine: PairedMachine, token: String, version: String) {
        self.machine = machine; self.token = token; self.version = version
    }

    func start() {
        guard runner == nil else { return }
        runner = Task { [weak self] in await self?.run() }
    }

    func stop() {
        runner?.cancel(); runner = nil
        wake?.cancel()
        socket?.cancel(with: .goingAway, reason: nil); socket = nil
    }

    /// Called by the path monitor. Going down drops the socket; coming back retries at once.
    func networkChanged(up: Bool) {
        networkUp = up
        if up { wake?.cancel() } else { socket?.cancel(with: .goingAway, reason: nil); setLink(.offline) }
    }

    /// Sends one JSON frame; false when there is no open socket or the send fails.
    func send(_ json: JSON) async -> Bool {
        guard link == .live, let socket, let data = json.data, let text = String(data: data, encoding: .utf8) else { return false }
        do { try await socket.send(.string(text)); return true } catch { return false }
    }

    /// Sends a text frame now, queued on the socket in call order (the async `send` can reorder tasks). Dictation uses it.
    @discardableResult
    func sendNow(_ json: JSON) -> Bool {
        guard link == .live, let socket, let data = json.data, let text = String(data: data, encoding: .utf8) else { return false }
        socket.send(.string(text)) { _ in }
        return true
    }

    /// Sends one binary frame now, in call order. Dictation audio: 16-bit little-endian mono PCM at 16 kHz.
    @discardableResult
    func sendBinary(_ data: Data) -> Bool {
        guard link == .live, let socket else { return false }
        socket.send(.data(data)) { _ in }
        return true
    }

    /// Sends one binary frame and waits until the socket took it, so a caller can send in order and show progress.
    func sendBinaryAsync(_ data: Data) async -> Bool {
        guard link == .live, let socket else { return false }
        do { try await socket.send(.data(data)); return true } catch { return false }
    }

    // MARK: Loop

    private func setLink(_ new: LinkState) {
        guard new != link else { return }
        link = new
        onLink(new)
    }

    private func run() async {
        var attempt = 0
        var failingSince: Date?
        while !Task.isCancelled {
            guard networkUp else {
                setLink(.offline)
                await sleep(2)
                continue
            }
            let reachedLive = await connectOnce()
            if Task.isCancelled { return }
            if reachedLive { attempt = 0; failingSince = nil }
            if unpaired { onUnpaired(); return }
            guard networkUp else { continue }
            failingSince = failingSince ?? .now
            setLink(Date.now.timeIntervalSince(failingSince!) < Self.reconnectWindow ? .reconnecting : .unavailable)
            let step = Self.backoff[min(attempt, Self.backoff.count - 1)]
            attempt += 1
            await sleep(step + Double.random(in: 0...0.5))
        }
    }

    private func sleep(_ seconds: Double) async {
        let t = Task<Void, Never> { try? await Task.sleep(for: .seconds(seconds)) }
        wake = t
        await t.value
        wake = nil
    }

    private var unpaired = false

    /// One connection, from open to close. True when the snapshot arrived (the link went live).
    private func connectOnce() async -> Bool {
        guard let url = machine.url else { return false }
        let task = URLSession.shared.webSocketTask(with: url)
        socket = task
        task.resume()
        var live = false
        // A ping every 20 s; a missed pong closes the socket so the loop can retry.
        let ping = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(20))
                task.sendPing { error in if error != nil { task.cancel(with: .abnormalClosure, reason: nil) } }
            }
        }
        defer { ping.cancel(); task.cancel(with: .goingAway, reason: nil); if socket === task { socket = nil } }
        let hello = ClientFrame.hello(token: token, version: version, cursors: cursors())
        guard let data = hello.data, let text = String(data: data, encoding: .utf8) else { return false }
        do {
            try await task.send(.string(text))
            while !Task.isCancelled {
                let message = try await task.receive()
                guard case .string(let s) = message, let json = JSON.parse(s) else { continue }
                let frame = ServerFrame(json)
                if case .error(let code, _) = frame, code == "unpaired" { unpaired = true; return live }
                if case .snapshot = frame {
                    live = true
                    setLink(.live)
                }
                onFrame(frame)
            }
        } catch {}
        return live
    }

    // MARK: Pairing

    /// Opens a socket, sends the 6-digit code and waits for the token.
    static func pair(url: URL, code: String, device: String) async throws -> (token: String, machine: JSON) {
        let task = URLSession.shared.webSocketTask(with: url)
        task.resume()
        defer { task.cancel(with: .normalClosure, reason: nil) }
        guard let data = ClientFrame.pair(code: code, device: device).data, let text = String(data: data, encoding: .utf8) else { throw PairError.badHost }
        return try await withThrowingTaskGroup(of: (String, JSON).self) { group in
            group.addTask {
                do { try await task.send(.string(text)) } catch { throw PairError.network(error.localizedDescription) }
                while true {
                    let message: URLSessionWebSocketTask.Message
                    do { message = try await task.receive() } catch { throw PairError.network(error.localizedDescription) }
                    guard case .string(let s) = message, let json = JSON.parse(s) else { continue }
                    switch ServerFrame(json) {
                    case .paired(let token, let machine): return (token, machine)
                    case .error(let code, let message): throw code == "bad_code" ? PairError.badCode : PairError.daemon(message ?? code)
                    default: continue
                    }
                }
            }
            group.addTask {
                try await Task.sleep(for: .seconds(12))
                throw PairError.timeout
            }
            guard let first = try await group.next() else { throw PairError.timeout }
            group.cancelAll()
            return first
        }
    }
}
