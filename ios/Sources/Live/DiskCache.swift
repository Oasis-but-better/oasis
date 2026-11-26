import Foundation

/// A Mac this iPhone talks to. A token, when the Mac issued one, is in the Keychain, not here.
struct PairedMachine: Codable, Identifiable, Hashable {
    /// The daemon's machine id.
    let id: String
    var model: String
    var version: String
    /// What connected: a Tailscale name or IP, or a full `ws://` / `wss://` URL for a local daemon.
    var host: String
    var pairedAt: Date
    /// Display name from the snapshot; missing in caches written before it existed.
    var name: String? = nil

    var url: URL? { Self.url(for: host) }

    /// What the user typed as a tailnet name: the Mac's display name ("MacBook Pro") becomes its MagicDNS name
    /// (`macbook-pro`), the way Tailscale derives it: lowercase, spaces and other symbols to `-`. A URL, an IP or a
    /// `*.ts.net` name keeps its characters (lowercased: DNS ignores case).
    static func tailnetName(_ input: String) -> String {
        let h = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if h.hasPrefix("ws://") || h.hasPrefix("wss://") { return h }
        var out = ""
        for c in h.lowercased() where c != "'" && c != "\u{2019}" { // "Hiten's" → "hitens", as Tailscale does
            if c.isASCII && (c.isLetter || c.isNumber || c == "." || c == ":" || c == "-") { out.append(c) }
            else if out.last != "-" { out.append("-") }
        }
        return out.trimmingCharacters(in: CharacterSet(charactersIn: "-."))
    }

    /// A bare name, a `*.ts.net` name or an IP becomes `ws://<name>:7878` (WireGuard encrypts the tailnet); a full URL stays as typed.
    static func url(for host: String) -> URL? {
        let h = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if h.hasPrefix("ws://") || h.hasPrefix("wss://") { return URL(string: h) }
        guard !h.isEmpty, !h.contains("/"), !h.contains(" ") else { return nil }
        return URL(string: h.contains(":") ? "ws://\(h)" : "ws://\(h):7878")
    }
}

/// Everything the app keeps for one machine between launches, as the daemon last sent it.
/// Entities stay as raw JSON so a field this build does not know survives a round trip.
struct MachineState: Codable {
    var machine: JSON = .null
    /// `workspace`, `task`, `pr`, `plan`, `plan_limit`: entity name, then id, then value.
    var entities: [String: [String: JSON]] = [:]
    var usage: JSON?
    var settings: [String: JSON] = [:]
    /// Last `seq` held per session; sent in `hello`.
    var cursors: [String: Int] = [:]
    var syncedAt: Date?
}

/// The on-disk cache and the outbox, in Application Support. Capped at 200 MB: opened items
/// (diffs, transcripts, evidence) leave oldest first, then worker logs, then the rest of the logs.
final class DiskCache: @unchecked Sendable {
    static let capBytes = 200 * 1024 * 1024
    /// Newest events kept per session; the chat shows the newest 300 items.
    static let eventsPerSession = 2000

    private let root: URL
    private let queue = DispatchQueue(label: "dev.oasis.cache", qos: .utility)

    init(root: URL? = nil) {
        let base = root ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("OasisCache", isDirectory: true)
        self.root = base
        try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        var v = URLResourceValues(); v.isExcludedFromBackup = true
        var b = base; try? b.setResourceValues(v)
    }

    private func dir(_ machine: String) -> URL {
        let safe = machine.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "." ? String($0) : "_" }.joined()
        let d = root.appendingPathComponent("m-\(safe)", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }

    private func logName(_ session: String) -> String { "events-\(session.replacingOccurrences(of: ":", with: "_")).jsonl" }

    // MARK: State

    func loadState(_ machine: String) -> MachineState? {
        guard let data = try? Data(contentsOf: dir(machine).appendingPathComponent("state.json")) else { return nil }
        return try? JSONDecoder().decode(MachineState.self, from: data)
    }

    func saveState(_ state: MachineState, machine: String) {
        guard let data = try? JSONEncoder().encode(state) else { return }
        let url = dir(machine).appendingPathComponent("state.json")
        queue.async { try? data.write(to: url, options: .atomic) }
    }

    // MARK: Event logs

    /// Every cached event line, grouped by session, oldest first.
    func loadEvents(_ machine: String) -> [String: [JSON]] {
        let d = dir(machine)
        var out: [String: [JSON]] = [:]
        let files = (try? FileManager.default.contentsOfDirectory(at: d, includingPropertiesForKeys: nil)) ?? []
        for f in files where f.lastPathComponent.hasPrefix("events-") {
            guard let text = try? String(contentsOf: f, encoding: .utf8) else { continue }
            var lines = text.split(separator: "\n", omittingEmptySubsequences: true)
            if lines.count > Self.eventsPerSession {
                lines = Array(lines.suffix(Self.eventsPerSession))
                let trimmed = lines.joined(separator: "\n") + "\n"
                queue.async { try? trimmed.write(to: f, atomically: true, encoding: .utf8) }
            }
            let events = lines.compactMap { JSON.parse(String($0)) }
            if let session = events.first?["session"]?.string { out[session] = events }
        }
        return out
    }

    func append(events: [String: [JSON]], machine: String) {
        guard !events.isEmpty else { return }
        let d = dir(machine)
        let batch = events.mapValues { $0.compactMap { $0.data } }
        queue.async { [logName] in
            for (session, lines) in batch {
                let url = d.appendingPathComponent(logName(session))
                var blob = Data()
                for l in lines { blob.append(l); blob.append(0x0A) }
                if let h = try? FileHandle(forWritingTo: url) {
                    defer { try? h.close() }
                    _ = try? h.seekToEnd()
                    try? h.write(contentsOf: blob)
                } else {
                    try? blob.write(to: url)
                }
            }
        }
    }

    // MARK: Opened items

    func saveOpened(_ key: String, _ value: JSON, machine: String) {
        guard let data = value.data else { return }
        let url = dir(machine).appendingPathComponent("opened-\(key).json")
        queue.async { try? data.write(to: url, options: .atomic) }
    }

    func loadOpened(_ machine: String) -> [String: JSON] {
        let files = (try? FileManager.default.contentsOfDirectory(at: dir(machine), includingPropertiesForKeys: nil)) ?? []
        var out: [String: JSON] = [:]
        for f in files where f.lastPathComponent.hasPrefix("opened-") {
            let key = String(f.deletingPathExtension().lastPathComponent.dropFirst("opened-".count))
            if let data = try? Data(contentsOf: f), let v = JSON.parse(data) { out[key] = v }
        }
        return out
    }

    // MARK: Outbox

    func loadOutbox() -> [OutCommand] {
        guard let data = try? Data(contentsOf: root.appendingPathComponent("outbox.json")) else { return [] }
        return (try? JSONDecoder().decode([OutCommand].self, from: data)) ?? []
    }

    func saveOutbox(_ outbox: [OutCommand]) {
        guard let data = try? JSONEncoder().encode(outbox) else { return }
        let url = root.appendingPathComponent("outbox.json")
        queue.async { try? data.write(to: url, options: .atomic) }
    }

    // MARK: Forget, cap

    func remove(machine: String) {
        let d = dir(machine)
        queue.async { try? FileManager.default.removeItem(at: d) }
    }

    func removeAll() {
        queue.async { [root] in
            for f in (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? [] { try? FileManager.default.removeItem(at: f) }
        }
    }

    /// Brings the cache under the cap. Returns the size afterwards.
    @discardableResult
    func enforceCap(_ cap: Int = DiskCache.capBytes) -> Int {
        queue.sync {
            let fm = FileManager.default
            var files: [(url: URL, size: Int, date: Date)] = []
            let keys: [URLResourceKey] = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
            if let e = fm.enumerator(at: root, includingPropertiesForKeys: keys) {
                for case let u as URL in e {
                    guard let v = try? u.resourceValues(forKeys: Set(keys)), v.isRegularFile == true else { continue }
                    files.append((u, v.fileSize ?? 0, v.contentModificationDate ?? .distantPast))
                }
            }
            var total = files.reduce(0) { $0 + $1.size }
            guard total > cap else { return total }
            // Never drop state, the outbox or the machine list: only things the Mac can send again.
            func tier(_ u: URL) -> Int {
                let n = u.lastPathComponent
                if n.hasPrefix("opened-") { return 0 }
                if n.hasPrefix("events-worker_") { return 1 }
                if n.hasPrefix("events-") { return 2 }
                return 9
            }
            for f in files.filter({ tier($0.url) < 9 }).sorted(by: { (tier($0.url), $0.date) < (tier($1.url), $1.date) }) {
                if total <= cap { break }
                try? fm.removeItem(at: f.url)
                total -= f.size
            }
            return total
        }
    }
}
