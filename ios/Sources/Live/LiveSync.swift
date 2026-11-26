import Foundation
import Network
import SwiftUI

/// The real store behind the views: one connection per Mac, a reducer from snapshot, state
/// and event frames into `AppStore`'s model types, the disk cache and the outbox.
///
/// `AppStore` stays the object the views read. In live mode it holds no scripted data: this class
/// writes `workspaces`, `tasks`, `prs`, `plans`, the machine list and the link states into it.
@MainActor
final class LiveSync {
    private unowned let store: AppStore
    private let cache = DiskCache()
    private let defaults = UserDefaults.standard
    private static let machinesKey = "oasis.pairedMachines"

    private(set) var machines: [PairedMachine] = []
    private var conns: [String: DaemonConnection] = [:]
    private var states: [String: MachineState] = [:]
    private var agents: [String: [String: AgentProjector]] = [:]
    private var workers: [String: [Int: WorkerProjector]] = [:]
    private var transcripts: [String: [Int: WorkerProjector]] = [:]
    private var diffs: [String: [Int: [String: [String]]]] = [:]
    /// Reads made while a machine was connecting, by machine, deduped by command and args.
    private var pendingReads: [String: [String: OutCommand]] = [:]
    /// `evidence.get` replies, by machine and PR id.
    private var evidence: [String: [Int: [Evidence]]] = [:]
    private var links: [String: LinkState] = [:]
    private var monitor: NWPathMonitor?

    /// Commands that queue while away, oldest first, until the daemon acks them.
    private var outbox: [OutCommand] = []
    /// Commands that need the Mac and went out live; kept only to report a failed ack.
    private var inflight: [String: OutCommand] = [:]
    /// Chat messages shown before the daemon logs them, by command id.
    private var pendingSends: [String: PendingSend] = [:]
    /// Asks and approvals answered here, hidden until the daemon's state catches up. Value: the command id.
    private var answered: [String: String] = [:]

    /// The lead's reply while it streams, by machine then workspace. Memory only: never cached.
    private var streams: [String: [String: Stream]] = [:]

    private struct Stream {
        var turn: Int
        var text: String
        let item = UUID()
    }

    private var unsavedEvents: [String: [String: [JSON]]] = [:]
    private var publishScheduled = false

    struct PendingSend {
        let machine: String, workspace: String, text: String, created: Date
        var attachments: [Attachment] = []
    }

    init(store: AppStore) {
        self.store = store
        if let data = defaults.data(forKey: Self.machinesKey), let list = try? JSONDecoder().decode([PairedMachine].self, from: data) {
            machines = list
        }
        outbox = cache.loadOutbox().filter { c in machines.contains { $0.id == c.machine } }
    }

    private var cacheLoaded: Set<String> = []

    var hasPairedMachines: Bool { !machines.isEmpty }

    // MARK: Lifecycle

    func start() {
        for m in machines { loadCache(m.id) }
        for m in machines where conns[m.id] == nil { connect(m) }
        if monitor == nil {
            let mon = NWPathMonitor()
            mon.pathUpdateHandler = { [weak self] path in
                let up = path.status == .satisfied
                Task { @MainActor in self?.networkChanged(up: up) }
            }
            mon.start(queue: DispatchQueue(label: "dev.oasis.path"))
            monitor = mon
        }
        publish()
    }

    func stop() {
        monitor?.cancel(); monitor = nil
        for c in conns.values { c.stop() }
        conns = [:]
    }

    private func connect(_ m: PairedMachine) {
        // A token from an earlier code pairing still goes along; on the tailnet there is none.
        let c = DaemonConnection(machine: m, token: Keychain.token(for: m.id), version: Self.appVersion)
        c.cursors = { [weak self] in self?.states[m.id]?.cursors ?? [:] }
        c.onFrame = { [weak self] f in self?.receive(f, from: m.id) }
        c.onLink = { [weak self] l in self?.linkChanged(l, m.id) }
        c.onUnpaired = { [weak self] in
            self?.links[m.id] = .unavailable
            self?.store.flash("\(m.id) did not accept this iPhone. Check Tailscale is on and signed in to the same account as the Mac.")
            self?.publish()
        }
        conns[m.id] = c
        links[m.id] = .reconnecting
        c.start()
    }

    private func networkChanged(up: Bool) {
        for c in conns.values { c.networkChanged(up: up) }
    }

    private func linkChanged(_ l: LinkState, _ id: String) {
        links[id] = l
        if l != .live { streams[id] = nil }
        if l != .live, dictation?.machine == id { endDictation(.failed("Lost the connection to the Mac.")) }
        // An upload cut off by a drop is not rejected: its message still waits in the outbox and uploads again.
        if l != .live { for w in uploadWaits.values { w.fulfil(ok: false, error: nil) } }
        // Reads asked for while connecting (a screen opened at launch) go out once the link is up.
        if l == .live, let reads = pendingReads.removeValue(forKey: id) { for c in reads.values { transmit(c) } }
        publish()
    }

    // MARK: Joining

    private static var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1" }
    private static let forgottenKey = "oasis.forgottenHosts"
    /// Peers tried lately, by host, so a snapshot does not retry a Mac that just failed.
    private var peerTried: [String: Date] = [:]

    /// Connects to the Mac named `input` on the tailnet: no code, no token. Success is a snapshot.
    @discardableResult
    func connect(name input: String) async throws -> PairedMachine {
        let host = PairedMachine.tailnetName(input)
        let m = try await join(host: host, name: host)
        var gone = Set(defaults.stringArray(forKey: Self.forgottenKey) ?? [])
        gone.remove(m.id); gone.remove(host.lowercased())
        defaults.set(Array(gone), forKey: Self.forgottenKey)
        return m
    }

    /// Opens a tokenless socket to `host` and, on a snapshot, adds the machine. A known machine id is not added twice.
    private func join(host: String, name: String) async throws -> PairedMachine {
        guard let url = PairedMachine.url(for: host), url.host != nil else { throw ConnectError.badHost }
        let snap: JSON
        do { snap = try await DaemonConnection.probe(url: url, name: name, version: Self.appVersion) }
        catch ConnectError.unreachable {
            // The first try often only wakes the tailnet path; the second finds it warm.
            snap = try await DaemonConnection.probe(url: url, name: name, version: Self.appVersion)
        }
        guard let id = snap["machine"]?["id"]?.string, !id.isEmpty else {
            throw ConnectError.daemon("The Mac sent an unexpected reply. Update Oasis on the Mac and try again.")
        }
        if let known = machines.first(where: { $0.id == id }) { return known }
        let info = snap["machine"]
        let m = PairedMachine(id: id, model: info?["model"]?.string ?? "Mac", version: info?["version"]?.string ?? "", host: host, pairedAt: .now, name: info?["name"]?.string)
        machines.append(m)
        saveMachines()
        loadCache(id)
        connect(m)
        publish()
        return m
    }

    /// Joins every peer in a snapshot that is not a known machine yet, quietly. The user typed one Mac; the rest follow.
    private func joinPeers(_ peers: JSON?, from m: String) {
        let gone = Set(defaults.stringArray(forKey: Self.forgottenKey) ?? [])
        for p in peers?.array ?? [] {
            guard let host = p["host"]?.string?.lowercased(), !host.isEmpty else { continue }
            let names = Set([host, p["dns"]?.string?.lowercased()].compactMap { $0 })
            if names.contains(where: { gone.contains($0) }) { continue }
            if machines.contains(where: { k in names.contains(k.id) || names.contains(Self.bareHost(k.host)) }) { continue }
            if let t = peerTried[host], Date.now.timeIntervalSince(t) < 120 { continue }
            peerTried[host] = .now
            Task { [weak self] in _ = try? await self?.join(host: host, name: host) }
        }
    }

    private static func bareHost(_ host: String) -> String {
        (PairedMachine.url(for: host)?.host ?? host).lowercased()
    }

    /// Forgets one machine here: its token, cache, queued commands and workspaces leave the phone.
    /// A machine that issued a token is told to drop it (when reachable). A tailnet machine is only forgotten here.
    func revoke(_ id: String) {
        var gone = Set(defaults.stringArray(forKey: Self.forgottenKey) ?? [])
        gone.insert(id)
        if let h = machines.first(where: { $0.id == id })?.host { gone.insert(Self.bareHost(h)) }
        defaults.set(Array(gone), forKey: Self.forgottenKey)
        if Keychain.token(for: id) != nil, links[id] == .live, let conn = conns[id] {
            let frame = OutCommand(machine: id, cmd: "device.revoke", args: .obj(["device": .string(UIDevice.current.model)])).frame
            Task { _ = await conn.send(frame); unpair(id) }
        } else {
            unpair(id)
        }
    }

    func unpair(_ id: String) {
        conns[id]?.stop(); conns[id] = nil
        Keychain.removeToken(for: id)
        cache.remove(machine: id)
        machines.removeAll { $0.id == id }
        cacheLoaded.remove(id)
        streams[id] = nil; states[id] = nil; agents[id] = nil; workers[id] = nil; transcripts[id] = nil; diffs[id] = nil; evidence[id] = nil; links[id] = nil; unsavedEvents[id] = nil
        outbox.removeAll { $0.machine == id }
        cache.saveOutbox(outbox)
        pendingSends = pendingSends.filter { $0.value.machine != id }
        saveMachines()
        publish()
    }

    func unpairAll() {
        for m in machines.map(\.id) { unpair(m) }
        defaults.removeObject(forKey: Self.forgottenKey)
        cache.removeAll()
    }

    private func saveMachines() {
        defaults.set(try? JSONEncoder().encode(machines), forKey: Self.machinesKey)
    }

    // MARK: Cache

    private func loadCache(_ id: String) {
        guard cacheLoaded.insert(id).inserted, let s = cache.loadState(id) else { return }
        var state = s
        let logs = cache.loadEvents(id)
        agents[id] = [:]; workers[id] = [:]
        for (session, events) in logs {
            var maxSeq = state.cursors[session] ?? 0
            for j in events.sorted(by: { ($0["seq"]?.int ?? 0) < ($1["seq"]?.int ?? 0) }) {
                guard let e = LogEvent(j) else { continue }
                ingest(e, machine: id)
                maxSeq = max(maxSeq, e.seq)
            }
            state.cursors[session] = maxSeq
        }
        states[id] = state
        for (key, value) in cache.loadOpened(id) { applyOpened(key, value, machine: id) }
    }

    private static func fileSafe(_ s: String) -> String {
        String(s.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" })
    }

    private func applyOpened(_ key: String, _ value: JSON, machine: String) {
        if key.hasPrefix("repoov-") { store.repoHub.apply(overview: value, machine: machine) }
        if key.hasPrefix("pr-"), let pr = value["pr"]?.int { diffs[machine, default: [:]][pr] = Self.diffLines(value) }
        if key.hasPrefix("transcript-"), let task = value["task"]?.int { transcripts[machine, default: [:]][task] = Self.transcript(value) }
        if key.hasPrefix("evidence-"), let pr = value["pr"]?.int { evidence[machine, default: [:]][pr] = Mapper.evidence(value) }
    }

    private static func diffLines(_ value: JSON) -> [String: [String]] {
        var out: [String: [String]] = [:]
        for f in value["files"]?.array ?? [] {
            if let path = f["path"]?.string, let lines = f["diff"]?.array?.compactMap(\.string) { out[path] = lines }
        }
        return out
    }

    private static func transcript(_ value: JSON) -> WorkerProjector {
        var p = WorkerProjector()
        for e in value["events"]?.array ?? [] { p.apply(e) }
        return p
    }

    // MARK: Frames

    private func receive(_ frame: ServerFrame, from m: String) {
        var s = states[m] ?? MachineState()
        switch frame {
        case .snapshot(let j):
            s.machine = j["machine"] ?? .null
            joinPeers(j["peers"], from: m)
            if let model = s.machine["model"]?.string, !model.isEmpty, let i = machines.firstIndex(where: { $0.id == m }), machines[i].model != model {
                machines[i].model = model
                saveMachines()
            }
            if let name = s.machine["name"]?.string, !name.isEmpty, let i = machines.firstIndex(where: { $0.id == m }), machines[i].name != name {
                machines[i].name = name
                saveMachines()
            }
            s.entities["workspace"] = Self.index(j["workspaces"]) { $0["id"]?.string }
            s.entities["task"] = Self.index(j["tasks"]) { $0["id"]?.int.map(String.init) }
            s.entities["pr"] = Self.index(j["prs"]) { $0["id"]?.int.map(String.init) }
            s.entities["plan"] = Self.index(j["plans"]) { p in p["id"]?.string.map { "\($0)#\(p["version"]?.int ?? 1)" } }
            s.entities["plan_limit"] = Self.index(j["plan_limits"]) { Self.limitKey($0) }
            s.usage = j["usage"]
            s.settings = j["settings"]?.object ?? [:]
            if let c = j["lead_catalog"] { s.settings["lead_catalog"] = c } // kept with the settings so the cache holds it
            if let w = j["worker_clis"] { s.settings["worker_clis"] = w }
            if let c = j["worker_capabilities"] { s.settings["worker_capabilities"] = c }
            if let t = j["tools"] { s.settings["tools"] = t }
            s.settings["stats"] = j["stats"] ?? .null
            s.settings["readiness"] = j["readiness"] ?? .null
            s.settings["keep_awake_state"] = j["keep_awake"] ?? .null
            s.settings["github_login"] = j["github_login"] ?? .null
            s.syncedAt = .now
            states[m] = s
            flushOutbox(m)
        case .state(let entity, let id, let value):
            applyState(entity, id, value, machine: m, into: &s)
            states[m] = s
        case .event(let e):
            guard e.seq > (s.cursors[e.session] ?? 0) else { return }
            s.cursors[e.session] = e.seq
            states[m] = s
            if e.isAgent, ["assistant_text", "turn_ended", "turn_paused", "error"].contains(e.type) { streams[m]?[e.subject] = nil }
            ingest(e, machine: m)
            unsavedEvents[m, default: [:]][e.session, default: []].append(e.raw)
        case .ack(let id, let ok, let error, let result):
            ack(id, ok: ok, error: error, result: result)
        case .error(let code, let message):
            if code != "unpaired" { store.flash(message ?? code) }
        case .delta(let session, let turn, let text):
            guard session.hasPrefix("agent:") else { break }
            let ws = String(session.dropFirst("agent:".count))
            var st = streams[m]?[ws] ?? Stream(turn: turn, text: "")
            if st.turn != turn { st = Stream(turn: turn, text: "") }
            st.text += text // a delta is one chunk of the reply
            streams[m, default: [:]][ws] = st
        case .dictation(let j):
            dictationFrame(j)
        case .paired, .unknown:
            break
        }
        schedulePublish()
    }

    private static func index(_ list: JSON?, key: (JSON) -> String?) -> [String: JSON] {
        var out: [String: JSON] = [:]
        for j in list?.array ?? [] { if let k = key(j) { out[k] = j } }
        return out
    }

    /// The daemon's id of a plan limit row: `<provider>:<group>`, else the provider.
    static func limitKey(_ l: JSON) -> String? {
        guard let p = l["provider"]?.string else { return nil }
        if let g = l["group"]?.string, !g.isEmpty { return "\(p):\(g)" }
        return p
    }

    private func applyState(_ entity: String, _ id: String, _ value: JSON?, machine m: String, into s: inout MachineState) {
        let v = value.flatMap { $0 == .null ? nil : $0 }
        switch entity {
        case "workspace", "task", "pr", "plan_limit":
            let key: String
            if entity == "plan_limit", let v, let k = Self.limitKey(v) { key = k }
            else if let v, let k = v["id"]?.string ?? v["id"]?.int.map(String.init) { key = k }
            else { key = id }
            s.entities[entity, default: [:]][key] = v
        case "plan":
            if let v, let pid = v["id"]?.string {
                s.entities["plan", default: [:]]["\(pid)#\(v["version"]?.int ?? 1)"] = v
            } else {
                // Each version is its own entity, id `<plan id>:<version>`; the cache key is `<plan id>#<version>`.
                var key = id
                if let c = id.lastIndex(of: ":") { key = id[..<c] + "#" + id[id.index(after: c)...] }
                s.entities["plan", default: [:]][key] = nil
            }
        case "setting":
            // The settings upsert (id `global`) carries the fields that were set: merge them into the snapshot's.
            if id == "global", let fields = v?.object {
                s.settings.merge(fields) { $1 }
                if fields["user_name"] == nil { s.settings["user_name"] = nil } // the Mac sends every stored field: a missing name was cleared
            } else { s.settings[id] = v }
        case "lead_catalog":
            if let p = v?["providers"] { s.settings["lead_catalog"] = p }
        case "worker_cli":
            var list = (s.settings["worker_clis"]?.array ?? []).filter { $0["provider"]?.string != id }
            if let v { list.append(v) }
            s.settings["worker_clis"] = .array(list)
        case "tool":
            var list = (s.settings["tools"]?.array ?? []).filter { $0["name"]?.string != id }
            if let v { list.append(v) }
            s.settings["tools"] = .array(list)
        case "stats":
            s.settings["stats"] = v ?? .null
        case "env":
            // Names and status only; the Mac never sends a value. Kept in memory, not in the disk cache.
            if let v { store.envs[id] = WorkspaceEnv(wire: v) } else { store.envs[id] = nil }
        case "readiness":
            s.settings["readiness"] = v?["checks"] ?? .null
        case "keep_awake":
            s.settings["keep_awake_state"] = v ?? .null
        case "github_login":
            s.settings["github_login"] = v ?? .null
        case "run_diff":
            guard let v else { return }
            store.runDiffFailed.remove(id)
            store.runDiffs[id] = (v["files"]?.array ?? []).compactMap { f in
                f["path"]?.string.map { FileChange(path: $0, added: f["added"]?.int ?? 0, removed: f["removed"]?.int ?? 0,
                                                   diff: f["diff"]?.array?.compactMap(\.string) ?? []) }
            }
        case "pr_diff":
            guard let v, let pr = v["pr"]?.int else { return }
            diffs[m, default: [:]][pr] = Self.diffLines(v)
            cache.saveOpened("pr-\(pr)", v, machine: m)
        case "repo_overview":
            guard let v else { return }
            store.repoHub.apply(overview: v, machine: m)
            if let ws = v["workspace"]?.string, let repo = v["repo"]?.string {
                cache.saveOpened("repoov-" + Self.fileSafe("\(ws)-\(repo)"), v, machine: m)
            }
        case "repo_prs":
            if let v { store.repoHub.apply(page: v, id: id, machine: m) }
        case "gh_pr":
            if let v { store.repoHub.apply(detail: v, machine: m) }
        case "fs_dir":
            if let v { store.fileHub.apply(dir: v, machine: m) }
        case "fs_file":
            if let v { store.receiveFileChunk(v, machine: m) }
        case "repo_graph":
            if let v { store.graphHub.apply(page: v, id: id, machine: m) }
        case "repo_commit":
            if let v { store.graphHub.apply(commit: v, machine: m) }
        case "evidence":
            guard let v, let pr = v["pr"]?.int else { return }
            evidence[m, default: [:]][pr] = Mapper.evidence(v)
            cache.saveOpened("evidence-\(pr)", v, machine: m)
        case "transcript":
            guard let v, let task = v["task"]?.int else { return }
            transcripts[m, default: [:]][task] = Self.transcript(v)
            cache.saveOpened("transcript-\(task)", v, machine: m)
        default:
            break // entities this build does not know
        }
    }

    private func ingest(_ e: LogEvent, machine m: String) {
        if e.isAgent {
            agents[m, default: [:]][e.subject, default: AgentProjector()].apply(e)
        } else if let task = Int(e.subject) {
            workers[m, default: [:]][task, default: WorkerProjector()].apply(e.raw)
        }
    }

    // MARK: Commands

    /// Sends a command. One that queues while away goes to the outbox and sends now if the link is live;
    /// any other needs a live link and is refused with a toast otherwise.
    @discardableResult
    func command(_ cmd: String, _ args: JSON, machine: String, label: String? = nil) -> OutCommand? {
        let c = OutCommand(machine: machine, cmd: cmd, args: args)
        if c.queueable {
            outbox.append(c)
            cache.saveOutbox(outbox)
        } else {
            guard links[machine] == .live else {
                store.flash(store.blockedMessage(label ?? cmd, on: machine))
                return nil
            }
            inflight[c.id] = c
        }
        transmit(c)
        return c
    }

    /// A read (`pr.diff`, `task.transcript`): nothing happens while the Mac is away, the cache answers.
    /// `onFail` hears of a refused read (the Mac could not answer); a read that works answers with a state frame.
    func read(_ cmd: String, _ args: JSON, machine: String, onFail: ((String) -> Void)? = nil) {
        let c = OutCommand(machine: machine, cmd: cmd, args: args)
        if let onFail { readHandlers[c.id] = onFail }
        guard links[machine] == .live else {
            // Not live yet: the cache answers now, and the newest copy of this read goes out when the link is up.
            if conns[machine] != nil { pendingReads[machine, default: [:]]["\(cmd) \(Self.compactKey(args))"] = c }
            return
        }
        transmit(c)
    }

    private static func compactKey(_ j: JSON) -> String { j.data.flatMap { String(data: $0, encoding: .utf8) } ?? "" }

    /// Callers of `refresh()` waiting for the daemon's ack, by command id.
    private var refreshWaiters: [String: CheckedContinuation<Void, Never>] = [:]

    /// Asks every live Mac to re-read plan limits, CLI status, PR checks and balance. Returns when each has acked,
    /// or after 15 s. The new values arrive as ordinary state frames, so there is nothing to apply here.
    func refresh() async {
        let live = machines.filter { links[$0.id] == .live }
        await withTaskGroup(of: Void.self) { group in
            for m in live { group.addTask { @MainActor in await self.refresh(machine: m.id) } }
        }
    }

    private func refresh(machine: String) async {
        let c = OutCommand(machine: machine, cmd: "refresh", args: .obj([:]))
        inflight[c.id] = c
        await withCheckedContinuation { (k: CheckedContinuation<Void, Never>) in
            refreshWaiters[c.id] = k
            transmit(c)
            Task { try? await Task.sleep(for: .seconds(15)); finishRefresh(c.id) }
        }
    }

    private func finishRefresh(_ id: String) { refreshWaiters.removeValue(forKey: id)?.resume() }

    private func transmit(_ c: OutCommand) {
        guard conns[c.machine] != nil else { return }
        enqueue(c.machine) { await self.deliver(c) }
    }

    private func flushOutbox(_ machine: String) {
        guard conns[machine] != nil else { return }
        for c in outbox.filter({ $0.machine == machine }) { enqueue(machine) { await self.deliver(c) } }
    }

    // MARK: Sending in order

    /// Every frame to one Mac goes through this queue. An upload is a text frame, binary frames and an empty frame;
    /// the daemon ends an upload at any text frame, so no other command may slip in between.
    private var queueTails: [String: Task<Void, Never>] = [:]

    private func enqueue(_ machine: String, _ op: @escaping @MainActor () async -> Void) {
        let previous = queueTails[machine]
        queueTails[machine] = Task { @MainActor in
            await previous?.value
            await op()
        }
    }

    /// Sends one command. A message with attachments first uploads the ones this iPhone still holds; it stays in the
    /// outbox while the Mac is away, and is dropped with a toast when the Mac refuses a file.
    private func deliver(_ c: OutCommand) async {
        guard let conn = conns[c.machine] else { return }
        if c.cmd == "chat.send", let ids = c.args["attachments"]?.array?.compactMap(\.string) {
            for id in ids {
                switch await ensureUploaded(id, machine: c.machine) {
                case .ok: continue
                case .unavailable: return
                case .rejected(let message):
                    outbox.removeAll { $0.id == c.id }
                    cache.saveOutbox(outbox)
                    pendingSends[c.id] = nil
                    publish()
                    store.flash("Not sent: \(message)")
                    return
                }
            }
        }
        _ = await conn.send(c.frame)
    }

    // MARK: Attachment uploads

    private enum UploadResult { case ok, unavailable, rejected(String) }

    /// The daemon's answer to one `attachment.upload`.
    private final class UploadWait {
        var result: (ok: Bool, error: String?)?
        var continuation: CheckedContinuation<(ok: Bool, error: String?), Never>?

        func fulfil(ok: Bool, error: String?) {
            guard result == nil else { return }
            result = (ok, error)
            continuation?.resume(returning: (ok, error))
            continuation = nil
        }

        func value() async -> (ok: Bool, error: String?) {
            await withCheckedContinuation { k in
                if let r = result { k.resume(returning: r) } else { continuation = k }
            }
        }
    }

    private var uploadWaits: [String: UploadWait] = [:]
    /// Attachments the Mac has acked, so a repeated `chat.send` does not send them twice.
    private var uploadedIDs: Set<String> = []
    private static let uploadChunk = 64 * 1024
    private static let uploadTimeout: Double = 60

    /// Uploads a picked file now (the composer calls this at pick time). Progress and failure show on its chip.
    func upload(_ id: String, machine: String) {
        guard conns[machine] != nil else { return }
        enqueue(machine) {
            if case .rejected = await self.ensureUploaded(id, machine: machine) { /* the chip shows the failure */ }
        }
    }

    private func ensureUploaded(_ id: String, machine: String) async -> UploadResult {
        if uploadedIDs.contains(id) { return .ok }
        let url = AttachmentStash.uploadURL(id)
        // Nothing here to send: the Mac already has it (an upload of an earlier run), or the pick was discarded.
        guard FileManager.default.fileExists(atPath: url.path) else { return .ok }
        guard let conn = conns[machine], links[machine] == .live else { return .unavailable }
        let meta = AttachmentStash.attachment(id)
        let total = max((try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 1, 1)
        let c = OutCommand(machine: machine, cmd: "attachment.upload",
                           args: .obj(["id": .string(id), "name": .string(meta.name), "type": .string(meta.mime)]))
        let wait = UploadWait()
        uploadWaits[c.id] = wait
        defer { uploadWaits[c.id] = nil }
        store.uploads[id] = .uploading(0)
        var sendOK = await conn.send(c.frame)
        if sendOK, let handle = try? FileHandle(forReadingFrom: url) {
            defer { try? handle.close() }
            var sent = 0
            while sendOK, wait.result == nil, let chunk = try? handle.read(upToCount: Self.uploadChunk), !chunk.isEmpty {
                sendOK = await conn.sendBinaryAsync(chunk)
                sent += chunk.count
                store.uploads[id] = .uploading(Double(sent) / Double(total))
            }
        } else {
            sendOK = false
        }
        if sendOK, wait.result == nil { sendOK = await conn.sendBinaryAsync(Data()) }   // the empty frame ends the upload
        guard sendOK else { store.uploads[id] = nil; return .unavailable }
        Task { try? await Task.sleep(for: .seconds(Self.uploadTimeout)); wait.fulfil(ok: false, error: nil) }
        let outcome = await wait.value()
        if outcome.ok || outcome.error?.contains("already exists") == true {
            uploadedIDs.insert(id)
            AttachmentStash.finishUpload(id)
            store.uploads[id] = nil
            return .ok
        }
        guard let error = outcome.error else { store.uploads[id] = nil; return .unavailable }   // dropped or timed out: try again later
        store.uploads[id] = .failed(error)
        return .rejected(error)
    }

    /// Reads that asked to hear of a refusal, by command id.
    private var readHandlers: [String: (String) -> Void] = [:]

    private func ack(_ id: String, ok: Bool, error: String?, result: JSON?) {
        if let h = readHandlers.removeValue(forKey: id) {
            if !ok { h(error ?? "Your Mac could not read it.") }
            return
        }
        if let d = dictation, d.startCommand == id {
            guard ok else { return endDictation(.failed(error ?? "Dictation is not available on the Mac.")) }
            // The daemon drops audio that arrives before this ack, so audio waits until now.
            dictation?.ready = true
            for chunk in d.pending { conns[d.machine]?.sendBinary(chunk) }
            dictation?.pending = []
            return
        }
        if let w = uploadWaits[id] {
            w.fulfil(ok: ok, error: error)
            return
        }
        let cmd = outbox.first { $0.id == id } ?? inflight[id]
        outbox.removeAll { $0.id == id }
        cache.saveOutbox(outbox)
        inflight[id] = nil
        let refused = pendingSends[id]
        pendingSends[id] = nil
        finishRefresh(id)
        // The Mac refused a message that looks like a secret: keep its text in memory and offer to store it as a value.
        if !ok, error == "looks_like_secret", let cmd, cmd.cmd == "chat.send" {
            let ws = cmd.args["workspace"]?.string ?? refused?.workspace ?? ""
            let text = refused?.text ?? cmd.args["text"]?.string ?? ""
            store.secretPaste = SecretPaste(workspace: ws, text: text, nameHint: result?["name_hint"]?.string ?? "")
            return
        }
        if ok, let cmd {
            switch cmd.cmd {
            case "env.set": store.flash("\(cmd.args["name"]?.string ?? "Value") saved on \(cmd.machine)")
            case "env.remove": store.flash("\(cmd.args["name"]?.string ?? "Value") removed from \(cmd.machine)")
            case "env.approve": store.flash("Approved")
            case "env.check": store.flash("Environment checked")
            default: break
            }
        }
        // `workspace.create` replies `{workspace: <slug of the name>}`; `createWorkspace` already navigates to that slug.
        // API key commands answer with status only; the app keeps that status, never the key.
        if ok, let cmd, let provider = cmd.args["provider"]?.string {
            if cmd.cmd == "apikey.set" {
                store.apiKeys[provider] = APIKeyStatus(isSet: true, balance: store.apiKeys[provider]?.balance)
                store.flash("Key saved on \(cmd.machine)")
            } else if cmd.cmd == "apikey.remove" {
                store.apiKeys[provider] = APIKeyStatus(isSet: false, balance: nil)
                store.flash("Key removed from \(cmd.machine)")
            }
        }
        if !ok {
            answered = answered.filter { $0.value != id }
            store.flash(error ?? "\(cmd?.cmd ?? "Command") failed", error: true)
        }
    }

    // MARK: Dictation

    enum DictationEvent { case draft(String), final(String), failed(String) }

    private struct ActiveDictation {
        let id: String, machine: String, startCommand: String
        let sink: (DictationEvent) -> Void
        var ready = false
        var pending: [Data] = []
    }

    private var dictation: ActiveDictation?

    /// True when a paired Mac is live, so dictation can go there.
    var canDictate: Bool { machines.contains { links[$0.id] == .live } }

    /// Starts a dictation on the first live Mac and returns its id; nil when none is live.
    /// `sink` gets each `draft`, then `final`, or `failed` once.
    func dictationStart(sink: @escaping (DictationEvent) -> Void) -> String? {
        guard dictation == nil, let m = machines.first(where: { links[$0.id] == .live })?.id, let conn = conns[m] else { return nil }
        let id = UUID().uuidString.lowercased()
        let c = OutCommand(machine: m, cmd: "dictation.start", args: .obj(["id": .string(id)]))
        guard conn.sendNow(c.frame) else { return nil }
        dictation = ActiveDictation(id: id, machine: m, startCommand: c.id, sink: sink)
        return id
    }

    /// One chunk of 16 kHz mono 16-bit PCM.
    func dictationPush(_ pcm: Data) {
        guard let d = dictation else { return }
        if d.ready { conns[d.machine]?.sendBinary(pcm) } else { dictation?.pending.append(pcm) }
    }

    /// Ends the recording. The `final` frame (or an error) follows through the sink.
    func dictationStop() {
        guard let d = dictation else { return }
        let c = OutCommand(machine: d.machine, cmd: "dictation.stop", args: .obj(["id": .string(d.id)]))
        if !(conns[d.machine]?.sendNow(c.frame) ?? false) { endDictation(.failed("Lost the connection to the Mac.")) }
    }

    /// Drops a dictation without waiting for its text; the daemon's `final` is ignored.
    func dictationCancel() {
        guard let d = dictation else { return }
        dictation = nil
        let c = OutCommand(machine: d.machine, cmd: "dictation.stop", args: .obj(["id": .string(d.id)]))
        conns[d.machine]?.sendNow(c.frame)
    }

    private func dictationFrame(_ j: JSON) {
        guard let d = dictation, j["id"]?.string == d.id else { return }
        if let t = j["draft"]?.string { d.sink(.draft(t)) }
        else if let t = j["final"]?.string { endDictation(.final(t)) }
        else if let e = j["error"]?.string { endDictation(.failed("The Mac could not transcribe that (\(e)).")) }
    }

    private func endDictation(_ event: DictationEvent) {
        guard let d = dictation else { return }
        dictation = nil
        d.sink(event)
    }

    /// Chat text shows at once, marked queued while the Mac is away, and gives way to the daemon's `user_message` event.
    func sendChat(_ text: String, attachments: [Attachment] = [], workspace: String, machine: String) {
        let ids: JSON? = attachments.isEmpty ? nil : .array(attachments.map { .string($0.id) })
        guard let c = command("chat.send", .obj(["workspace": .string(workspace), "text": .string(text), "attachments": ids]), machine: machine) else { return }
        pendingSends[c.id] = PendingSend(machine: machine, workspace: workspace, text: text, created: c.created, attachments: attachments)
        publish()
    }

    /// Hides an answered ask or approval until the daemon's `pending_ask` moves on.
    func markAnswered(_ askID: String, by command: OutCommand?) {
        answered[askID] = command?.id ?? ""
        publish()
    }

    // MARK: Publishing

    private func schedulePublish() {
        guard !publishScheduled else { return }
        publishScheduled = true
        Task {
            try? await Task.sleep(for: .milliseconds(60))
            publishScheduled = false
            publish()
            persist()
        }
    }

    private func persist() {
        for m in machines {
            guard let s = states[m.id] else { continue }
            cache.saveState(s, machine: m.id)
            if let lines = unsavedEvents[m.id] { cache.append(events: lines, machine: m.id) }
            unsavedEvents[m.id] = nil
        }
        Task.detached { [cache] in cache.enforceCap() }
    }

    private func publish() {
        var workspaces: [Workspace] = [], tasks: [WorkerTask] = [], prs: [PullRequest] = []
        var planJSON: [JSON] = [], limitJSON: [JSON] = []
        var plansProvider: [String: Provider] = [:]
        for pm in machines {
            guard let s = states[pm.id] else { continue }
            let rawTasks = s.entities["task", default: [:]].values.sorted { ($0["id"]?.int ?? 0) < ($1["id"]?.int ?? 0) }
            for j in rawTasks {
                guard let id = j["id"]?.int else { continue }
                let live = workers[pm.id]?[id]?.activity ?? []
                let full = transcripts[pm.id]?[id]?.activity ?? []
                if var t = Mapper.task(j, activity: full.count > live.count ? full : live) {
                    let w = workers[pm.id]?[id], r = transcripts[pm.id]?[id]
                    t.thinking = w?.thinking ?? false
                    t.lastActive = [w?.lastAt, r?.lastAt].compactMap { $0 }.max()
                    let fuller = (r?.sessions ?? 0) >= (w?.sessions ?? 0) ? r : w
                    t.sessions = fuller?.sessions ?? 0
                    t.sessionStart = [w?.sessionStart, r?.sessionStart].compactMap { $0 }.max()
                    t.runs = ((r?.runs.count ?? 0) >= (w?.runs.count ?? 0) ? r : w)?.runs ?? []
                    tasks.append(t)
                }
            }
            for j in s.entities["pr", default: [:]].values.sorted(by: { ($0["id"]?.int ?? 0) < ($1["id"]?.int ?? 0) }) {
                if let id = j["id"]?.int, let p = Mapper.pr(j, diffs: diffs[pm.id]?[id] ?? [:], evidence: evidence[pm.id]?[id] ?? []) { prs.append(p) }
            }
            for j in s.entities["workspace", default: [:]].values.sorted(by: { ($0["name"]?.string ?? "").localizedCaseInsensitiveCompare($1["name"]?.string ?? "") == .orderedAscending }) {
                if let w = workspace(j, machine: pm.id, tasks: tasks) {
                    workspaces.append(w)
                    plansProvider[w.id] = w.workerProvider
                }
            }
            planJSON += s.entities["plan", default: [:]].values
            limitJSON += s.entities["plan_limit", default: [:]].values
        }
        let (plans, started) = Mapper.plans(planJSON) { plansProvider[$0] ?? .claude }

        withAnimation(nil) {
            store.workspaces = workspaces
            store.tasks = tasks
            LiveActivities.shared.sync(tasks, store: store, synced: Set(machines.map(\.id).filter { states[$0]?.syncedAt != nil }))
            store.prs = prs
            store.plans = plans
            store.startedPlans = started
            store.livePlanLimits = Mapper.planLimits(limitJSON)
            store.liveUsage = machines.first.flatMap { states[$0.id]?.usage }.flatMap { UsageSummary(wire: $0) }
            if let u = store.liveUsage, let b = u.balance, store.apiKeys[store.leadModel.provider]?.isSet != false {
                store.apiKeys[store.leadModel.provider] = APIKeyStatus(isSet: true, balance: b)
            }
            // The version saved at pairing goes stale after `oasis update`: the latest snapshot wins.
            store.machines = machines.map { m in
                var row = Self.machineRow(m)
                if let v = states[m.id]?.machine["version"]?.string, !v.isEmpty { row.version = v }
                return row
            }
            store.liveLinks = links
            store.liveSynced = states.compactMapValues(\.syncedAt)
            if let first = machines.first {
                store.link = links[first.id] ?? .reconnecting
                if let t = states[first.id]?.syncedAt { store.lastSynced = t }
            }
            if let first = machines.first, let st = states[first.id] {
                applySettings(st.settings)
                let started = st.machine["started_at"]?.string.flatMap(Wire.date)
                if store.macStartedAt != started { store.macStartedAt = started }
                let tailnet = st.machine["tailnet"]?.string
                if store.macTailnet != tailnet { store.macTailnet = tailnet }
                let version = st.machine["version"]?.string
                if store.macVersion != version { store.macVersion = version }
                // Absent on an older daemon: agents on.
                let agents = st.machine["agents"]?.bool ?? true
                if store.agentsOn != agents { store.agentsOn = agents }
            }
        }
    }

    private func workspace(_ j: JSON, machine: String, tasks: [WorkerTask]) -> Workspace? {
        guard let id = j["id"]?.string else { return nil }
        let proj = agents[machine]?[id]
        var chat = proj?.chat ?? []
        let stream = streams[machine]?[id]
        if let stream, !stream.text.isEmpty {
            var item = ChatItem(kind: .lead(stream.text))
            item.id = stream.item
            chat.append(item)
        }
        let queued = links[machine] != .live
        for p in pendingSends.values.filter({ $0.machine == machine && $0.workspace == id }).sorted(by: { $0.created < $1.created }) {
            chat.append(ChatItem(kind: .user(p.text), time: Mapper.clock(p.created), queued: queued, attachments: p.attachments))
        }
        let repos = (j["repos"]?.array ?? []).compactMap { $0["id"]?.string }
        var checks: [String: String] = [:]
        for r in j["repos"]?.array ?? [] { if let id = r["id"]?.string, let c = r["check"]?.string { checks[id] = c } }
        let hasTasks = tasks.contains { $0.workspace == id }
        var ws = Workspace(id: id, name: j["name"]?.string ?? id, repo: repos.first ?? "local", isNew: chat.isEmpty && !hasTasks, chat: chat,
                           leadBusy: proj?.busy ?? false, repos: repos,
                           agentModel: LeadModel(provider: j["agent_provider"]?.string, model: j["agent_model"]?.string) ?? store.leadModel,
                           workerProvider: Provider(wire: j["worker_provider"]?.string) ?? .claude)
        ws.archived = j["archived"]?.bool ?? false
        ws.machine = machine
        ws.checks = checks
        if let folder = j["folder"]?.string {
            for r in j["repos"]?.array ?? [] {
                if let id = r["id"]?.string, let path = r["path"]?.string, path.hasPrefix(folder + "/") { ws.repoDirs[id] = String(path.dropFirst(folder.count + 1)) }
            }
        }
        ws.decisions = proj?.decisions ?? []
        ws.memory = (j["memory"]?.array ?? []).compactMap(\.string)
        ws.contextLimit = j["context_limit"]?.int
        for (k, v) in j["worker_models"]?.object ?? [:] { if let p = Provider(wire: k), let id = v.string { ws.workerModels[p] = id } }
        ws.streaming = stream.map { !$0.text.isEmpty } ?? false
        if let ask = j["pending_ask"]?.string, answered[ask] == nil {
            ws.pendingAsk = pendingAsk(ask, proj: proj, machine: machine)
            ws.pendingMemory = proj?.memories[ask]
        }
        return ws
    }

    private func pendingAsk(_ id: String, proj: AgentProjector?, machine: String) -> PendingAsk? {
        if let qs = proj?.asks[id], (1...3).contains(qs.count) { return PendingAsk(id: id, questions: qs) }
        if let a = proj?.approvals[id] {
            let tried = workers[machine]?[a.task]?.approvalTried ?? []
            return PendingAsk(id: id, questions: [AskQuestion(text: "Allow task \(a.task) to run \(a.command)?", options: ["Allow once", "Deny"])],
                              approval: Approval(task: a.task, action: a.command, reason: a.reason, tried: tried.isEmpty ? [a.command] : tried))
        }
        return nil
    }

    private static func machineRow(_ m: PairedMachine) -> Machine {
        let kind = "\(m.model) \(m.name ?? "") \(m.id)"
        let icon = kind.localizedCaseInsensitiveContains("book") ? "sf.laptopcomputer"
            : kind.localizedCaseInsensitiveContains("studio") ? "sf.macstudio" : "sf.macmini"
        return Machine(id: m.id, model: m.model, icon: icon, address: m.host, paired: "Connected \(m.pairedAt.formatted(.dateTime.month(.abbreviated).day()))", version: m.version, name: m.name ?? "")
    }

    private func applySettings(_ s: [String: JSON]) {
        if let list = s["lead_catalog"]?.array {
            let c = list.compactMap(LeadProvider.init(catalog:))
            if !c.isEmpty, c != store.leadCatalog { store.leadCatalog = c }
        }
        let login = s["github_login"]?.string
        if store.githubLogin != login { store.githubLogin = login }
        if let list = s["worker_clis"]?.array {
            var clis: [Provider: WorkerCli] = [:]
            for j in list {
                guard let p = Provider(wire: j["provider"]?.string) else { continue }
                clis[p] = WorkerCli(installed: j["installed"]?.bool ?? false, version: j["version"]?.string,
                                    signedIn: j["signed_in"]?.bool ?? false, account: j["account"]?.string,
                                    plan: j["plan"]?.string, hint: j["hint"]?.string,
                                    models: (j["models"]?.array ?? []).compactMap { m in
                                        m["id"]?.string.map { WorkerModelInfo(id: $0, name: m["name"]?.string ?? $0) }
                                    }, currentModel: j["current_model"]?.string,
                                    email: j["email"]?.string, configDir: j["config_dir"]?.string)
            }
            if clis != store.workerClis { store.workerClis = clis }
        }
        if let caps = s["worker_capabilities"]?.object {
            var map: [Provider: WorkerCaps] = [:]
            for (k, v) in caps { if let p = Provider(wire: k) { map[p] = WorkerCaps(wire: v) } }
            if map != store.workerCaps { store.workerCaps = map }
        }
        let tools = (s["tools"]?.array ?? []).compactMap(MacTool.init(wire:))
        if tools != store.macTools { store.macTools = tools }
        let checks = (s["readiness"]?.array ?? []).compactMap(ReadinessCheck.init(wire:))
        if checks != store.readiness { store.readiness = checks }
        let awakeState = s["keep_awake_state"].flatMap { $0 == .null ? nil : KeepAwakeState(wire: $0) }
        if awakeState != store.keepAwakeState { store.keepAwakeState = awakeState }
        let stats = s["stats"].flatMap { $0 == .null ? nil : WeekStats(wire: $0) }
        if stats != store.weekStats { store.weekStats = stats }
        store.applyingRemote = true
        defer { store.applyingRemote = false }
        let name = s["user_name"]?.string ?? ""
        if store.userName != name { store.userName = name }
        if let p = Pushback(wire: s["pushback"]?.string), store.pushback != p { store.pushback = p }
        if let r = s["compact_prune_ratio"]?.double.map({ Int(($0 * 100).rounded()) }), store.compactPrune != r { store.compactPrune = r }
        if let r = s["compact_summary_ratio"]?.double.map({ Int(($0 * 100).rounded()) }), store.compactSummary != r { store.compactSummary = r }
        if let v = s["compact_keep_turns"]?.int, store.compactKeep != v { store.compactKeep = v }
        if let v = s["compact_idle_min_tokens"]?.int, store.compactIdleMin != v { store.compactIdleMin = v }
        if let v = CompactIdleMode(rawValue: s["compact_idle_mode"]?.string ?? ""), store.compactIdleMode != v { store.compactIdleMode = v }
        let fb = s["lead_fallback_model"]?.string ?? ""
        if store.leadFallbackModel != fb { store.leadFallbackModel = fb }
        let cm = s["compact_model"]?.string ?? "" // absent or null = the agent's own model
        if store.compactModel != cm { store.compactModel = cm }
        if let v = s["decisions_export"]?.bool, store.decisionsExport != v { store.decisionsExport = v }
        if let v = s["auto_rebase"]?.bool, store.autoRebase != v { store.autoRebase = v }
        let del = s["delete_branch"]?.bool ?? true // absent = on
        if store.deleteBranch != del { store.deleteBranch = del }
        if let v = s["max_workers"]?.int, store.maxWorkers != v { store.maxWorkers = v }
        let awake = KeepAwakeMode(rawValue: s["keep_awake"]?.string ?? "") ?? .whileWorking
        if store.keepAwake != awake { store.keepAwake = awake }
        let onBattery = s["keep_awake_on_battery"]?.bool ?? false
        if store.keepAwakeOnBattery != onBattery { store.keepAwakeOnBattery = onBattery }
        if let m = MergeMethod(wire: s["merge_method"]?.string), store.mergeMethod != m { store.mergeMethod = m }
        if let m = LeadModel(provider: s["agent_provider"]?.string, model: s["agent_model"]?.string), store.leadModel != m { store.leadModel = m }
        let limit = s["context_limit"]?.int
        if store.defaultContextLimit != limit { store.defaultContextLimit = limit }
        var macModels: [Provider: String] = [:]
        for (k, v) in s["worker_models"]?.object ?? [:] { if let p = Provider(wire: k), let id = v.string { macModels[p] = id } }
        if store.macWorkerModels != macModels { store.macWorkerModels = macModels }
        // Key status only; the balance comes from `usage.balance`.
        for (provider, status) in s["api_keys"]?.object ?? [:] {
            let isSet = status["set"]?.bool ?? false
            if store.apiKeys[provider]?.isSet != isSet { store.apiKeys[provider] = APIKeyStatus(isSet: isSet, balance: store.apiKeys[provider]?.balance) }
        }
        if let p = Provider(wire: s["worker_provider"]?.string), store.workerProvider != p { store.workerProvider = p }
        // Push status only: whether the Mac has an APNs key, and whether the toggle is on.
        let pushOn = s["push_enabled"]?.bool ?? false
        let configured = s["push"]?["configured"]?.bool ?? false
        let sandbox = s["push"]?["sandbox"]?.bool ?? false
        if store.pushEnabled != pushOn { store.pushEnabled = pushOn }
        if store.pushConfigured != configured { store.pushConfigured = configured }
        if store.pushSandbox != sandbox { store.pushSandbox = sandbox }
        PushCenter.shared.sync(enabled: pushOn && configured)
    }
}
