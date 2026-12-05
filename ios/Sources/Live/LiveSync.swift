import Foundation
import Network
import UIKit

/// Live data between this iPhone and the paired Macs: sockets, cache, outbox and view updates.
@MainActor
final class LiveSync {
    private static let machinesKey = "oasis.machines"
    private static let forgottenKey = "oasis.forgottenHosts"

    unowned let store: AppStore
    private let cache = DiskCache()
    private let defaults: UserDefaults
    private let monitor = NWPathMonitor()

    private(set) var machines: [PairedMachine] = []
    private var conns: [String: DaemonConnection] = [:]
    private var links: [String: LinkState] = [:]
    private var states: [String: MachineState] = [:]
    private var outbox: [OutCommand] = []
    private var inflight: [String: OutCommand] = [:]
    private var commandLabels: [String: String] = [:]
    private var pendingSends: [String: String] = [:]
    private var readHandlers: [String: (machine: String, fail: (String) -> Void)] = [:]
    private var pendingReads: [String: [String: OutCommand]] = [:]
    private var commandWaiters: [String: CheckedContinuation<JSON?, Error>] = [:]
    private var refreshWaiters: [String: CheckedContinuation<Void, Never>] = [:]
    private var cacheLoaded: Set<String> = []
    private var started = false
    private var networkUp = true
    private var peerTried: [String: Date] = [:]
    private var queueTails: [String: Task<Void, Never>] = [:]

    init(store: AppStore, defaults: UserDefaults = .standard) {
        self.store = store
        self.defaults = defaults
        if let data = defaults.data(forKey: Self.machinesKey),
           let list = try? JSONDecoder().decode([PairedMachine].self, from: data) {
            machines = list
        }
        outbox = cache.loadOutbox()
        for c in outbox {
            if c.cmd == "workspace.create", let w = c.args["workspace"]?.string {
                pendingSends[c.id] = w
            }
        }
        monitor.pathUpdateHandler = { [weak self] path in
            let up = path.status == .satisfied
            Task { @MainActor in self?.networkChanged(up: up) }
        }
        monitor.start(queue: DispatchQueue(label: "oasis.network"))
    }

    deinit { monitor.cancel() }

    var hasPairedMachines: Bool { !machines.isEmpty }

    func start() {
        guard !started else { return }
        started = true
        store.terminalHub.send = { [weak self] frame, machine in self?.conns[machine]?.sendNow(frame) ?? false }
        for m in machines { loadCache(m.id) }
        publish()
        cache.enforceCap()
        for m in machines { connect(m) }
    }

    private func connect(_ m: PairedMachine) {
        conns[m.id]?.stop()
        let token = Keychain.token(for: m.id)
        let c = DaemonConnection(machine: m, token: token, version: Self.appVersion)
        c.networkChanged(up: networkUp)
        c.onLink = { [weak self] l in Task { @MainActor in self?.linkChanged(l, m.id) } }
        c.onFrame = { [weak self] f in Task { @MainActor in self?.receive(f, machine: m.id) } }
        c.onTerminal = { [weak self] f in self?.store.terminalHub.receive(f, machine: m.id) }
        c.onUnpaired = { [weak self] in Task { @MainActor in self?.unpair(m.id) } }
        conns[m.id] = c
        links[m.id] = .reconnecting
        store.terminalHub.linkDown(m.id)
        c.start()
    }

    private func networkChanged(up: Bool) {
        networkUp = up
        for c in conns.values { c.networkChanged(up: up) }
    }

    private func linkChanged(_ l: LinkState, _ id: String) {
        links[id] = l
        if l != .live {
            store.terminalHub.linkDown(id)
            store.blobs.linkDown(id)
            let label = machines.first(where: { $0.id == id })?.name ?? id
            let dropped = readHandlers.filter { $0.value.machine == id }
            for (cmdId, entry) in dropped {
                readHandlers.removeValue(forKey: cmdId)
                entry.fail("\(label) disconnected")
            }
        }
        if l == .live, let reads = pendingReads.removeValue(forKey: id) {
            for c in reads.values { transmit(c) }
        }
        publish()
    }

    // MARK: Joining

    private static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1"
    }

    @discardableResult
    func connect(name input: String, token: String? = nil) async throws -> PairedMachine {
        let host = PairedMachine.tailnetName(input)
        let m = try await join(host: host, name: host, token: token)
        var gone = Set(defaults.stringArray(forKey: Self.forgottenKey) ?? [])
        gone.remove(m.id)
        gone.remove(host.lowercased())
        defaults.set(Array(gone), forKey: Self.forgottenKey)
        return m
    }

    private func join(host: String, name: String, token: String? = nil) async throws -> PairedMachine {
        guard let url = PairedMachine.url(for: host), url.host != nil else { throw ConnectError.badHost }
        let snap: JSON
        do { snap = try await DaemonConnection.probe(url: url, name: name, token: token, version: Self.appVersion) }
        catch ConnectError.unreachable {
            snap = try await DaemonConnection.probe(url: url, name: name, token: token, version: Self.appVersion)
        }
        guard let id = snap["machine"]?["id"]?.string, !id.isEmpty else {
            throw ConnectError.daemon("The Mac sent an unexpected reply. Update Oasis on the Mac and try again.")
        }
        if let token { Keychain.setToken(token, for: id) }
        if let i = machines.firstIndex(where: { $0.id == id }) {
            if machines[i].host != host {
                machines[i].host = host
                saveMachines()
            }
            let known = machines[i]
            receiveSnapshot(snap, machine: known.id)
            if conns[known.id] == nil { connect(known) }
            publish()
            return known
        }
        let info = snap["machine"]
        let m = PairedMachine(
            id: id,
            model: info?["model"]?.string ?? "Mac",
            version: info?["version"]?.string ?? "",
            host: host,
            pairedAt: .now,
            name: info?["name"]?.string
        )
        machines.append(m)
        saveMachines()
        loadCache(id)
        receiveSnapshot(snap, machine: id)
        connect(m)
        publish()
        return m
    }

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
        conns[id]?.stop()
        conns[id] = nil
        Keychain.removeToken(for: id)
        cache.remove(machine: id)
        machines.removeAll { $0.id == id }
        cacheLoaded.remove(id)
        states[id] = nil
        links[id] = nil
        store.terminalHub.linkDown(id)
        outbox.removeAll { $0.machine == id }
        cache.saveOutbox(outbox)
        pendingSends = pendingSends.filter { $0.value != id }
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
        states[id] = s
        for (key, value) in cache.loadOpened(id) { applyOpened(key, value, machine: id) }
    }

    private static func fileSafe(_ s: String) -> String {
        String(s.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" })
    }

    private func applyOpened(_ key: String, _ value: JSON, machine: String) {
        if key.hasPrefix("repoov-") { store.repoHub.apply(overview: value, machine: machine) }
        if key.hasPrefix("repogh-") { applyGithubRepos(value, machine: machine) }
        if key.hasPrefix("inbox_thread-") { store.inbox.apply(detail: value, machine: machine) }
        if key.hasPrefix("workspace_status-") { store.apply(workspaceStatus: value, machine: machine) }
    }

    // MARK: Incoming frames

    private func receive(_ frame: ServerFrame, machine m: String) {
        switch frame {
        case .snapshot(let snap):
            receiveSnapshot(snap, machine: m)
            if links[m] == .live { store.terminalHub.apply(snap["terminal"], machine: m) }
            publish()
            flushOutbox(m)
            joinPeers(snap["peers"], from: m)

        case .state("terminal", _, let value):
            // In memory only: `states` goes to disk.
            if links[m] == .live { store.terminalHub.apply(value, machine: m) }

        case .state(let entity, let id, let value):
            receiveState(entity: entity, id: id, value: value, machine: m)

        case .ack(let id, let ok, let error, let result):
            receiveAck(id: id, ok: ok, error: error, result: result)

        case .paired, .unknown:
            break

        case .error(let code, let message):
            store.flash(message ?? "Mac sent an error (\(code))", error: true)
        }
    }

    private func receiveSnapshot(_ snap: JSON, machine m: String) {
        var s = states[m] ?? MachineState()
        s.syncedAt = .now
        if let info = snap["machine"] {
            s.machineStartedAt = info["started_at"]?.string.flatMap(Wire.date) ?? s.machineStartedAt
            s.machineTailnet = info["tailnet"]?.string ?? s.machineTailnet
            s.machineVersion = info["version"]?.string ?? s.machineVersion
            s.workspaceRoot = info["workspace_root"]?.string ?? s.workspaceRoot
            if let i = machines.firstIndex(where: { $0.id == m }) {
                if let name = info["name"]?.string, !name.isEmpty { machines[i].name = name }
                if let model = info["model"]?.string, !model.isEmpty { machines[i].model = model }
                if let version = info["version"]?.string, !version.isEmpty { machines[i].version = version }
                saveMachines()
            }
        }
        s.workspaces = snap["workspaces"]?.array ?? []
        if let settings = snap["settings"] { s.settings = settings }
        if let ka = snap["keep_awake"] { s.keepAwake = ka }
        s.machineStatus = snap["machine_status"]
        if let login = snap["github_login"]?.string { s.githubLogin = login }
        else if snap["github_login"] == .null { s.githubLogin = nil }

        s.planLimits = [:]
        for l in snap["plan_limits"]?.array ?? [] {
            guard let p = l["provider"]?.string else { continue }
            let g = l["group"]?.string.map { ":\($0)" } ?? ""
            s.planLimits[p + g] = l
        }
        if let clis = snap["worker_clis"]?.array {
            s.workerClis = [:]
            for c in clis { if let p = c["provider"]?.string { s.workerClis[p] = c } }
        }
        if let tools = snap["tools"]?.array {
            s.tools = [:]
            for t in tools { if let n = t["name"]?.string { s.tools[n] = t } }
        }
        if let r = snap["readiness"] { s.readiness = r }
        s.owner = snap["owner"] ?? s.owner
        s.githubAccounts = snap["github_accounts"] ?? s.githubAccounts
        s.devices = snap["devices"] ?? s.devices
        if let list = snap["threads"]?.array {
            s.threads = list.reduce(into: [:]) { out, t in if let id = t["id"]?.string { out[id] = t } }
        }
        states[m] = s
        cache.saveState(s, machine: m)
    }

    private func receiveState(entity: String, id: String, value: JSON?, machine m: String) {
        if let opened = applyOpenedState(entity: entity, id: id, value: value, machine: m) {
            if let value, opened { cache.saveOpened(openedKey(entity: entity, id: id), value, machine: m) }
            return
        }
        var s = states[m] ?? MachineState()
        s.syncedAt = .now
        switch entity {
        case "workspace":
            s.workspaces.removeAll { $0["id"]?.string == id }
            if let value, value != .null { s.workspaces.append(value) }
        case "plan_limit":
            if let value, value != .null { s.planLimits[id] = value } else { s.planLimits.removeValue(forKey: id) }
        case "worker_cli":
            if let value, value != .null { s.workerClis[id] = value } else { s.workerClis.removeValue(forKey: id) }
        case "tool":
            if let value, value != .null { s.tools[id] = value } else { s.tools.removeValue(forKey: id) }
        case "setting":
            if let value, value != .null { s.settings = value }
        case "readiness":
            if let value, value != .null { s.readiness = value }
        case "keep_awake":
            if let value, value != .null { s.keepAwake = value }
        case "machine_status":
            if let value, value != .null { s.machineStatus = value }
        case "github_login":
            s.githubLogin = value?.string
        case "owner":
            s.owner = value
        case "github_accounts":
            s.githubAccounts = value
        case "devices":
            s.devices = value
        case "thread":
            if let value, value != .null { s.threads = (s.threads ?? [:]).merging([id: value]) { _, new in new } }
            else { s.threads?.removeValue(forKey: id) }
        case "inbox_threads":
            for t in value?["threads"]?.array ?? [] {
                if let tid = t["id"]?.string { s.threads = (s.threads ?? [:]).merging([tid: t]) { _, new in new } }
            }
            // The Done filter follows the cursor across every workspace, up to 20 pages (1,000 threads) per Mac.
            if value?["filter"]?.string == "done", value?["workspace"]?.string == nil {
                if id.hasSuffix("|0") { donePages[m] = 0 }
                if let next = value?["next_cursor"]?.string, (donePages[m] ?? 0) < 19 {
                    donePages[m, default: 0] += 1
                    read("inbox.threads", .obj(["filter": .string("done"), "cursor": .string(next)]), machine: m)
                }
            }
        default:
            return
        }
        states[m] = s
        cache.saveState(s, machine: m)
        publish()
    }

    /// Returns `true` if opened entity should be disk-cached, `false` if handled in-memory, `nil` if not an opened read reply.
    private func applyOpenedState(entity: String, id: String, value: JSON?, machine m: String) -> Bool? {
        guard let value else { return nil }
        switch entity {
        case "repo_overview":
            store.repoHub.apply(overview: value, machine: m)
            return true
        case "repo_prs":
            store.repoHub.apply(page: value, id: id, machine: m)
            return false
        case "gh_pr":
            store.repoHub.apply(detail: value, machine: m)
            return false
        case "repo_check":
            store.repoHub.apply(check: value, machine: m)
            return false
        case "fs_dir":
            store.fileHub.apply(dir: value, machine: m)
            return false
        case "fs_file":
            store.receiveFileChunk(value, machine: m)
            return false
        case "repo_graph":
            store.graphHub.apply(page: value, id: id, machine: m)
            return false
        case "repo_commit":
            store.graphHub.apply(commit: value, machine: m)
            return false
        case "github_repos":
            applyGithubRepos(value, machine: m)
            return true
        case "host_dir":
            if let dir = Mapper.hostDir(value) {
                store.hostDirs["\(m)|\(id)"] = dir
                store.hostDirErrors["\(m)|\(id)"] = nil
            }
            return false
        case "inbox_thread":
            store.inbox.apply(detail: value, machine: m)
            return true
        case "workspace_status":
            store.apply(workspaceStatus: value, machine: m)
            return true
        case "message":
            store.inbox.apply(message: value, machine: m)
            return false
        case "inbox_session":
            store.inbox.apply(session: value, machine: m)
            return false
        case "inbox_search":
            if let r = Mapper.inboxSearch(value, machine: m) { store.inboxSearch[m] = r }
            return false
        case "blob":
            store.blobs.apply(chunk: value, id: id)
            return false
        case "workspace_inspect":
            if let insp = Mapper.workspaceInspect(value) {
                store.workspaceInspects["\(m)|\(id)"] = insp
                store.workspaceInspectErrors["\(m)|\(id)"] = nil
            }
            return false
        default:
            return nil
        }
    }

    private func openedKey(entity: String, id: String) -> String {
        switch entity {
        case "repo_overview": "repoov-\(Self.fileSafe(id))"
        case "github_repos": "repogh-global"
        default: "\(entity)-\(Self.fileSafe(id))"
        }
    }

    private func applyGithubRepos(_ value: JSON, machine m: String) {
        let list = (value["repos"]?.array ?? []).compactMap(Mapper.githubRepo)
        store.githubReposByMachine[m] = list
        store.githubReposLoading.remove(m)
        store.githubReposErrors[m] = nil
    }

    // MARK: Commands, reads & outbox

    @discardableResult
    /// `quiet`: background bookkeeping (marking read) that skips without a toast while the Mac is not live.
    func command(_ cmd: String, _ args: JSON, machine: String, label: String? = nil, quiet: Bool = false) -> OutCommand? {
        let c = OutCommand(machine: machine, cmd: cmd, args: args)
        if let label { commandLabels[c.id] = label }
        if c.queueable {
            outbox.append(c)
            cache.saveOutbox(outbox)
        } else {
            guard links[machine] == .live else {
                if !quiet { store.flash("\(label ?? "This") needs \(store.machineLabel(machine)) to be online", error: true) }
                return nil
            }
            inflight[c.id] = c
        }
        transmit(c)
        return c
    }

    func commandAsync(_ cmd: String, _ args: JSON, machine: String, timeoutSeconds: Double = 60) async throws -> JSON? {
        guard links[machine] == .live else {
            throw ConnectError.daemon("\(machine) is offline")
        }
        let c = OutCommand(machine: machine, cmd: cmd, args: args)
        inflight[c.id] = c
        return try await withCheckedThrowingContinuation { cont in
            commandWaiters[c.id] = cont
            transmit(c)
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(timeoutSeconds))
                guard let waiter = self?.commandWaiters.removeValue(forKey: c.id) else { return }
                self?.inflight.removeValue(forKey: c.id)
                waiter.resume(throwing: ConnectError.daemon("Timed out waiting for \(machine)"))
            }
        }
    }

    /// Done pages read per Mac since the first page, so the cursor chase stops.
    private var donePages: [String: Int] = [:]

    func read(_ cmd: String, _ args: JSON, machine: String, onFail: ((String) -> Void)? = nil) {
        let c = OutCommand(machine: machine, cmd: cmd, args: args)
        if let onFail { readHandlers[c.id] = (machine, onFail) }
        guard links[machine] == .live else {
            if conns[machine] != nil {
                pendingReads[machine, default: [:]]["\(cmd) \(Self.compactKey(args))"] = c
            }
            if let entry = readHandlers.removeValue(forKey: c.id) {
                let label = machines.first(where: { $0.id == machine })?.name ?? machine
                entry.fail("\(label) is not answering right now")
            }
            return
        }
        transmit(c)
        if readHandlers[c.id] != nil {
            Task { @MainActor [weak self] in
                try? await Task.sleep(for: .seconds(20))
                guard let entry = self?.readHandlers.removeValue(forKey: c.id) else { return }
                let label = self?.machines.first(where: { $0.id == machine })?.name ?? machine
                entry.fail("Timed out reading from \(label)")
            }
        }
    }

    private static func compactKey(_ j: JSON) -> String {
        j.data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }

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

    private func finishRefresh(_ id: String) {
        refreshWaiters.removeValue(forKey: id)?.resume()
    }

    private func transmit(_ c: OutCommand) {
        guard conns[c.machine] != nil else { return }
        enqueue(c.machine) { await self.deliver(c) }
    }

    private func flushOutbox(_ machine: String) {
        guard conns[machine] != nil else { return }
        for c in outbox.filter({ $0.machine == machine }) { enqueue(machine) { await self.deliver(c) } }
    }

    private func enqueue(_ machine: String, _ op: @escaping @MainActor () async -> Void) {
        let previous = queueTails[machine]
        queueTails[machine] = Task { @MainActor in
            await previous?.value
            await op()
        }
    }

    private func deliver(_ c: OutCommand) async {
        guard let conn = conns[c.machine] else { return }
        _ = await conn.send(c.frame)
    }

    private func receiveAck(id: String, ok: Bool, error: String?, result: JSON?) {
        if let entry = readHandlers.removeValue(forKey: id) {
            if !ok { entry.fail(error ?? "The Mac could not read that") }
            return
        }
        finishRefresh(id)
        let hadOutbox = outbox.contains { $0.id == id }
        let cmd = inflight.removeValue(forKey: id) ?? outbox.first { $0.id == id }
        if hadOutbox {
            outbox.removeAll { $0.id == id }
            cache.saveOutbox(outbox)
        }
        let label = commandLabels.removeValue(forKey: id)
        if let waiter = commandWaiters.removeValue(forKey: id) {
            if ok {
                waiter.resume(returning: result)
            } else {
                waiter.resume(throwing: ConnectError.daemon(ackErrorText(cmd?.cmd, error)))
            }
            return
        }
        if !ok {
            store.flash(ackErrorText(label ?? cmd?.cmd, error), error: true)
        }
    }

    private func ackErrorText(_ label: String?, _ error: String?) -> String {
        if let error, !error.isEmpty {
            return label.map { "\($0): \(error)" } ?? error
        }
        return label.map { "\($0) failed" } ?? "Command failed on Mac"
    }

    // MARK: Publishing to AppStore

    private func publish() {
        var workspaces: [Workspace] = []
        var limits: [String: [PlanLimits]] = [:]
        var logins: [String: String] = [:]
        var roots: [String: String] = [:]
        var clis: [String: [Provider: WorkerCli]] = [:]
        var tools: [String: [MacTool]] = [:]
        var readiness: [String: [ReadinessCheck]] = [:]
        var kaState: [String: KeepAwakeState] = [:]
        var kaSetting: [String: KeepAwakeSetting] = [:]
        var macStatus: [String: MacStatus] = [:]
        var startedAt: [String: Date] = [:]
        var tailnets: [String: String] = [:]
        var versions: [String: String] = [:]
        var threads: [InboxThread] = []
        var owner: TailnetOwner?
        var ghAccounts: [String: [GithubAccount]] = [:]
        var devices: [String: TailnetDevice] = [:]

        for pm in machines {
            guard let s = states[pm.id] else { continue }
            for j in s.workspaces {
                if let ws = Mapper.workspace(j, machine: pm.id) { workspaces.append(ws) }
            }
            limits[pm.id] = Mapper.planLimits(Array(s.planLimits.values), machine: pm.id)
            if let login = s.githubLogin, !login.isEmpty { logins[pm.id] = login }
            if let root = s.workspaceRoot, !root.isEmpty { roots[pm.id] = root }
            var map: [Provider: WorkerCli] = [:]
            for c in s.workerClis.values {
                if let (p, cli) = Mapper.workerCli(c) { map[p] = cli }
            }
            clis[pm.id] = map
            tools[pm.id] = Mapper.tools(Array(s.tools.values))
            if let r = s.readiness { readiness[pm.id] = Mapper.readiness(r) }
            if let ka = s.keepAwake, let parsed = Mapper.keepAwake(ka) { kaState[pm.id] = parsed }
            kaSetting[pm.id] = KeepAwakeSetting(wire: s.settings)
            if let j = s.machineStatus { macStatus[pm.id] = MacStatus(wire: j) }
            if let d = s.machineStartedAt { startedAt[pm.id] = d }
            if let t = s.machineTailnet { tailnets[pm.id] = t }
            versions[pm.id] = s.machineVersion ?? pm.version
            threads += (s.threads ?? [:]).values.compactMap { Mapper.thread($0, machine: pm.id) }
            if owner == nil, let o = s.owner.flatMap(Mapper.owner) { owner = o }
            if let a = s.githubAccounts?.array { ghAccounts[pm.id] = a.compactMap(Mapper.githubAccount) }
            for d in (s.devices?.array ?? []).compactMap(Mapper.device) {
                // Each Mac sees the same tailnet; keep what any Mac says is online or connected.
                if var old = devices[d.id] {
                    old.online = old.online || d.online
                    old.connected = old.connected || d.connected
                    old.oasis = old.oasis || d.oasis
                    old.lastSeen = [old.lastSeen, d.lastSeen].compactMap { $0 }.max()
                    devices[d.id] = old
                } else {
                    devices[d.id] = d
                }
            }
        }

        store.machines = machines.map { pm in
            Machine(
                id: pm.id,
                model: pm.model,
                icon: Machine.icon(for: pm.model, name: pm.name),
                address: pm.host,
                paired: pm.pairedAt.formatted(.dateTime.month(.abbreviated).day()),
                version: pm.version,
                name: pm.name
            )
        }
        store.workspaces = workspaces
        store.inbox.setThreads(threads)
        store.liveLinks = links
        store.liveSynced = states.compactMapValues(\.syncedAt)
        store.livePlanLimits = limits
        store.machineGithubLogins = logins
        store.machineWorkspaceRoots = roots
        store.machineWorkerClis = clis
        store.machineTools = tools
        store.machineReadiness = readiness
        store.machineKeepAwakeState = kaState
        store.machineKeepAwake = kaSetting
        store.machineStatus = macStatus
        store.machineStartedAt = startedAt
        store.machineTailnet = tailnets
        store.machineVersion = versions
        store.tailnetOwner = owner
        store.machineGithubAccounts = ghAccounts
        store.tailnetDevices = devices.values.sorted { a, b in
            if a.online != b.online { return a.online }
            return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }

        let primary = states[machines.first?.id ?? ""] ?? states.values.first
        if let settings = primary?.settings { applySettings(settings) }
    }

    private func applySettings(_ s: JSON) {
        store.applyingRemote = true
        defer { store.applyingRemote = false }
        if let name = s["user_name"]?.string, store.userName != name { store.userName = name }
        if let m = MergeMethod(wire: s["merge_method"]?.string), store.mergeMethod != m { store.mergeMethod = m }
        if let v = s["delete_branch"]?.bool, store.deleteBranch != v { store.deleteBranch = v }
    }
}
