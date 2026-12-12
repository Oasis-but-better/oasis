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

    /// The Mac's name in an `oasis://connect?host=<dns>` link; nil for any other link.
    static func host(fromLink url: URL) -> String? {
        guard url.scheme?.lowercased() == "oasis", url.host?.lowercased() == "connect" else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        let host = items?.first { $0.name == "host" }?.value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return host.isEmpty ? nil : host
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
struct MachineState: Codable {
    var workspaces: [JSON] = []
    var workerClis: [String: JSON] = [:]
    var tools: [String: JSON] = [:]
    var settings: JSON = .null
    var hostStatus: JSON?
    var readiness: JSON?
    var keepAwake: JSON?
    var machineStatus: JSON?
    var githubLogin: String?
    var workspaceRoot: String?
    var machineStartedAt: Date?
    var machineTailnet: String?
    var machineVersion: String?
    var owner: JSON?
    var githubAccounts: JSON?
    var devices: JSON?
    var prReviews: [String: JSON] = [:]
    var syncedAt: Date?

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        workspaces = try c.decodeIfPresent([JSON].self, forKey: .workspaces) ?? []
        workerClis = try c.decodeIfPresent([String: JSON].self, forKey: .workerClis) ?? [:]
        tools = try c.decodeIfPresent([String: JSON].self, forKey: .tools) ?? [:]
        settings = try c.decodeIfPresent(JSON.self, forKey: .settings) ?? .null
        hostStatus = try c.decodeIfPresent(JSON.self, forKey: .hostStatus)
        readiness = try c.decodeIfPresent(JSON.self, forKey: .readiness)
        keepAwake = try c.decodeIfPresent(JSON.self, forKey: .keepAwake)
        machineStatus = try c.decodeIfPresent(JSON.self, forKey: .machineStatus)
        githubLogin = try c.decodeIfPresent(String.self, forKey: .githubLogin)
        workspaceRoot = try c.decodeIfPresent(String.self, forKey: .workspaceRoot)
        machineStartedAt = try c.decodeIfPresent(Date.self, forKey: .machineStartedAt)
        machineTailnet = try c.decodeIfPresent(String.self, forKey: .machineTailnet)
        machineVersion = try c.decodeIfPresent(String.self, forKey: .machineVersion)
        owner = try c.decodeIfPresent(JSON.self, forKey: .owner)
        githubAccounts = try c.decodeIfPresent(JSON.self, forKey: .githubAccounts)
        devices = try c.decodeIfPresent(JSON.self, forKey: .devices)
        prReviews = try c.decodeIfPresent([String: JSON].self, forKey: .prReviews) ?? [:]
        syncedAt = try c.decodeIfPresent(Date.self, forKey: .syncedAt)
    }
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
