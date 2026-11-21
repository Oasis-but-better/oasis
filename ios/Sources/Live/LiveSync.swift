import Foundation
import Network
import SwiftUI

/// The real store behind the views: one connection per paired Mac, a reducer from snapshot, state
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
    }

    init(store: AppStore) {
        self.store = store
        if let data = defaults.data(forKey: Self.machinesKey), let list = try? JSONDecoder().decode([PairedMachine].self, from: data) {
            machines = list.filter { Keychain.token(for: $0.id) != nil }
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
        guard let token = Keychain.token(for: m.id) else { return }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1"
        let c = DaemonConnection(machine: m, token: token, version: version)
        c.cursors = { [weak self] in self?.states[m.id]?.cursors ?? [:] }
        c.onFrame = { [weak self] f in self?.receive(f, from: m.id) }
        c.onLink = { [weak self] l in self?.linkChanged(l, m.id) }
        c.onUnpaired = { [weak self] in
            self?.links[m.id] = .unavailable
            self?.store.flash("\(m.id) no longer accepts this iPhone. Pair it again.")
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
        publish()
    }

    // MARK: Pairing

    /// Pairs with the daemon at `host` using the 6-digit code from `oasis pair`.
    func pair(host: String, code: String) async throws -> PairedMachine {
        var probe = PairedMachine(id: "", model: "", version: "", host: host, pairedAt: .now)
        guard let url = probe.url, url.host != nil else { throw PairError.badHost }
        let device = UIDevice.current.model
        let reply = try await DaemonConnection.pair(url: url, code: code, device: device)
        guard !reply.token.isEmpty, let id = reply.machine["id"]?.string, !id.isEmpty else {
            throw PairError.daemon("The Mac sent an unexpected reply. Update Oasis on the Mac and try again.")
        }
        probe = PairedMachine(id: id, model: reply.machine["model"]?.string ?? "Mac", version: reply.machine["version"]?.string ?? "",
                              host: host.trimmingCharacters(in: .whitespacesAndNewlines), pairedAt: .now)
        guard Keychain.setToken(reply.token, for: id) else { throw PairError.daemon("This iPhone could not save the pairing token.") }
        conns[id]?.stop(); conns[id] = nil
        machines.removeAll { $0.id == id }
        machines.append(probe)
        saveMachines()
        loadCache(id)
        connect(probe)
        publish()
        return probe
    }

    /// Forgets one machine here: its token, cache, queued commands and workspaces leave the phone.
    /// Tells the Mac to drop this iPhone's token (when reachable), then drops local data.
    func revoke(_ id: String) {
        if links[id] == .live, let conn = conns[id] {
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
        streams[id] = nil; states[id] = nil; agents[id] = nil; workers[id] = nil; transcripts[id] = nil; diffs[id] = nil; links[id] = nil; unsavedEvents[id] = nil
        outbox.removeAll { $0.machine == id }
        cache.saveOutbox(outbox)
        pendingSends = pendingSends.filter { $0.value.machine != id }
        saveMachines()
        publish()
    }

    func unpairAll() {
        for m in machines.map(\.id) { unpair(m) }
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

    private func applyOpened(_ key: String, _ value: JSON, machine: String) {
        if key.hasPrefix("pr-"), let pr = value["pr"]?.int { diffs[machine, default: [:]][pr] = Self.diffLines(value) }
        if key.hasPrefix("transcript-"), let task = value["task"]?.int { transcripts[machine, default: [:]][task] = Self.transcript(value) }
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
            if let model = s.machine["model"]?.string, !model.isEmpty, let i = machines.firstIndex(where: { $0.id == m }), machines[i].model != model {
                machines[i].model = model
                saveMachines()
            }
            s.entities["workspace"] = Self.index(j["workspaces"]) { $0["id"]?.string }
            s.entities["task"] = Self.index(j["tasks"]) { $0["id"]?.int.map(String.init) }
            s.entities["pr"] = Self.index(j["prs"]) { $0["id"]?.int.map(String.init) }
            s.entities["plan"] = Self.index(j["plans"]) { p in p["id"]?.string.map { "\($0)#\(p["version"]?.int ?? 1)" } }
            s.entities["plan_limit"] = Self.index(j["plan_limits"]) { l in l["provider"]?.string.map { "\($0)|\(l["group"]?.string ?? "")" } }
            s.usage = j["usage"]
            s.settings = j["settings"]?.object ?? [:]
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
        case .paired, .dictation, .unknown:
            break
        }
        schedulePublish()
    }

    private static func index(_ list: JSON?, key: (JSON) -> String?) -> [String: JSON] {
        var out: [String: JSON] = [:]
        for j in list?.array ?? [] { if let k = key(j) { out[k] = j } }
        return out
    }

    private func applyState(_ entity: String, _ id: String, _ value: JSON?, machine m: String, into s: inout MachineState) {
        let v = value.flatMap { $0 == .null ? nil : $0 }
        switch entity {
        case "workspace", "task", "pr", "plan_limit":
            let key: String
            if entity == "plan_limit", let v, let p = v["provider"]?.string { key = "\(p)|\(v["group"]?.string ?? "")" }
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
            if id == "global", let fields = v?.object { s.settings.merge(fields) { $1 } } else { s.settings[id] = v }
        case "pr_diff":
            guard let v, let pr = v["pr"]?.int else { return }
            diffs[m, default: [:]][pr] = Self.diffLines(v)
            cache.saveOpened("pr-\(pr)", v, machine: m)
        case "transcript":
            guard let v, let task = v["task"]?.int else { return }
            transcripts[m, default: [:]][task] = Self.transcript(v)
            cache.saveOpened("transcript-\(task)", v, machine: m)
        default:
            break // evidence replies and entities this build does not know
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
    func read(_ cmd: String, _ args: JSON, machine: String) {
        guard links[machine] == .live else { return }
        transmit(OutCommand(machine: machine, cmd: cmd, args: args))
    }

    private func transmit(_ c: OutCommand) {
        guard let conn = conns[c.machine] else { return }
        Task { _ = await conn.send(c.frame) }
    }

    private func flushOutbox(_ machine: String) {
        guard let conn = conns[machine] else { return }
        let waiting = outbox.filter { $0.machine == machine }
        guard !waiting.isEmpty else { return }
        Task { for c in waiting { _ = await conn.send(c.frame) } }
    }

    private func ack(_ id: String, ok: Bool, error: String?, result: JSON?) {
        let cmd = outbox.first { $0.id == id } ?? inflight[id]
        outbox.removeAll { $0.id == id }
        cache.saveOutbox(outbox)
        inflight[id] = nil
        pendingSends[id] = nil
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
            store.flash(error ?? "\(cmd?.cmd ?? "Command") failed")
        }
    }

    /// Chat text shows at once, marked queued while the Mac is away, and gives way to the daemon's `user_message` event.
    func sendChat(_ text: String, workspace: String, machine: String) {
        guard let c = command("chat.send", .obj(["workspace": .string(workspace), "text": .string(text)]), machine: machine) else { return }
        pendingSends[c.id] = PendingSend(machine: machine, workspace: workspace, text: text, created: c.created)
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
                if let t = Mapper.task(j, activity: full.count > live.count ? full : live) { tasks.append(t) }
            }
            for j in s.entities["pr", default: [:]].values.sorted(by: { ($0["id"]?.int ?? 0) < ($1["id"]?.int ?? 0) }) {
                if let id = j["id"]?.int, let p = Mapper.pr(j, diffs: diffs[pm.id]?[id] ?? [:]) { prs.append(p) }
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
            store.prs = prs
            store.plans = plans
            store.startedPlans = started
            store.livePlanLimits = Mapper.planLimits(limitJSON)
            store.liveUsage = machines.first.flatMap { states[$0.id]?.usage }.flatMap { UsageSummary(wire: $0) }
            if let u = store.liveUsage, let b = u.balance, store.apiKeys[store.leadModel.provider]?.isSet != false {
                store.apiKeys[store.leadModel.provider] = APIKeyStatus(isSet: true, balance: b)
            }
            store.machines = machines.map(Self.machineRow)
            store.liveLinks = links
            store.liveSynced = states.compactMapValues(\.syncedAt)
            if let first = machines.first {
                store.link = links[first.id] ?? .reconnecting
                if let t = states[first.id]?.syncedAt { store.lastSynced = t }
            }
            if let s = machines.first.flatMap({ states[$0.id]?.settings }) { applySettings(s) }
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
            chat.append(ChatItem(kind: .user(p.text), time: Mapper.clock(p.created), queued: queued))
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
        ws.memory = (j["memory"]?.array ?? []).compactMap(\.string)
        ws.contextLimit = j["context_limit"]?.int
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
        let icon = m.model.localizedCaseInsensitiveContains("book") ? "sf.laptopcomputer"
            : m.model.localizedCaseInsensitiveContains("studio") ? "sf.macstudio" : "sf.macmini"
        return Machine(id: m.id, model: m.model, icon: icon, address: m.host, paired: "Paired \(m.pairedAt.formatted(.dateTime.month(.abbreviated).day()))", version: m.version)
    }

    private func applySettings(_ s: [String: JSON]) {
        store.applyingRemote = true
        defer { store.applyingRemote = false }
        if let p = Pushback(wire: s["pushback"]?.string), store.pushback != p { store.pushback = p }
        if let v = s["auto_rebase"]?.bool, store.autoRebase != v { store.autoRebase = v }
        if let v = s["max_workers"]?.int, store.maxWorkers != v { store.maxWorkers = v }
        if let m = MergeMethod(wire: s["merge_method"]?.string), store.mergeMethod != m { store.mergeMethod = m }
        if let m = LeadModel(provider: s["agent_provider"]?.string, model: s["agent_model"]?.string), store.leadModel != m { store.leadModel = m }
        // Key status only; the balance comes from `usage.balance`.
        for (provider, status) in s["api_keys"]?.object ?? [:] {
            let isSet = status["set"]?.bool ?? false
            if store.apiKeys[provider]?.isSet != isSet { store.apiKeys[provider] = APIKeyStatus(isSet: isSet, balance: store.apiKeys[provider]?.balance) }
        }
        if let p = Provider(wire: s["worker_provider"]?.string), store.workerProvider != p { store.workerProvider = p }
    }
}
