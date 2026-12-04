import SwiftUI

enum Appearance: String, CaseIterable {
    case system = "System", light = "Light", dark = "Dark"
    var colorScheme: ColorScheme? {
        switch self { case .system: nil; case .light: .light; case .dark: .dark }
    }
}

enum Route: Hashable {
    case workspaceSettings(String)
    case repoPRs(workspace: String, repo: String)
    case ghPR(workspace: String, repo: String, number: Int)
    case files(workspace: String, path: String)
    case terminal(workspace: String)
    case file(workspace: String, path: String)
    case commitGraph(workspace: String, repo: String)
    case commit(workspace: String, repo: String, sha: String)
    case settings(SettingsPage)
    case thread(String)
}

enum SettingsPage: Hashable { case mac, about }

enum Provider: String, CaseIterable, Identifiable {
    case claude, antigravity, codex
    var id: String { rawValue }
    var title: String {
        switch self {
        case .claude: "Claude Code"
        case .antigravity: "Antigravity"
        case .codex: "Codex"
        }
    }
    var shortName: String {
        switch self {
        case .claude: "Claude"
        case .antigravity: "Antigravity"
        case .codex: "Codex"
        }
    }
    var icon: String {
        switch self {
        case .claude: "claude"
        case .antigravity: "antigravity"
        case .codex: "codex"
        }
    }
    var vendor: String {
        switch self {
        case .claude: "Anthropic"
        case .antigravity: "Google"
        case .codex: "OpenAI"
        }
    }
    var limitVendor: String { shortName }
}

/// A GitHub account signed in with gh on a Mac.
struct GithubAccount: Identifiable, Equatable {
    var id: String { login }
    let login: String
    let active: Bool
}

/// A device-flow sign-in to GitHub that a Mac is running.
enum GithubLoginFlow: Equatable {
    case pending(code: String, url: URL)
    case done(login: String?)
    case failed(String)
    case cancelled
}

/// The tailnet owner, from Tailscale on the Mac.
struct TailnetOwner: Equatable {
    var login: String
    var name: String
    var avatarURL: URL?
    var firstName: String { name.split(separator: " ").first.map(String.init) ?? name }
}

/// A device on the owner's tailnet, as a Mac running Oasis sees it.
struct TailnetDevice: Identifiable, Equatable {
    let id: String
    var name: String
    var os: String
    var online: Bool
    var lastSeen: Date?
    var isSelf: Bool
    var oasis: Bool
    var connected: Bool
    var isPhone: Bool { ["ios", "ipados", "android"].contains(os.lowercased()) }
    var icon: String {
        switch os.lowercased() {
        case "ios", "ipados", "android": "sf.iphone"
        case "macos": name.lowercased().contains("mini") ? "sf.macmini" : name.lowercased().contains("book") || name.lowercased().contains("laptop") ? "sf.laptopcomputer" : "sf.desktopcomputer"
        default: "network"
        }
    }
}

struct Machine: Identifiable, Equatable, Hashable {
    let id: String
    var model: String
    var icon: String
    var address: String
    var paired: String
    var version: String
    var name: String? = nil

    var label: String {
        if let name, !name.isEmpty { return name }
        return id
    }

    static func icon(for model: String, name: String? = nil) -> String {
        let lower = "\(model) \(name ?? "")".lowercased()
        if lower.contains("book") || lower.contains("laptop") { return "sf.laptopcomputer" }
        if lower.contains("studio") { return "sf.macstudio" }
        if lower.contains("imac") { return "sf.desktopcomputer" }
        if lower.contains("mac pro") { return "sf.macpro.gen3" }
        if lower.contains("mini") { return "sf.macmini" }
        return "sf.macmini"
    }
}

/// A dev tool on the Mac as it reports itself (`tools`): git, gh, xcodebuild, tailscale.
struct MacTool: Equatable, Identifiable {
    var id: String { name }
    var name: String
    var installed: Bool
    var version: String?
    var simulators: Int?

    init(name: String, installed: Bool, version: String? = nil, simulators: Int? = nil) {
        self.name = name; self.installed = installed; self.version = version; self.simulators = simulators
    }
    init?(wire j: JSON) {
        guard let n = j["name"]?.string else { return nil }
        self.init(name: n, installed: j["installed"]?.bool ?? false, version: j["version"]?.string, simulators: j["simulators"]?.int)
    }
}

struct WorkerModelInfo: Identifiable, Equatable, Hashable {
    var id: String
    var name: String
    var alias: String?
}

struct WorkerCli: Equatable {
    var installed: Bool
    var version: String?
    var signedIn: Bool
    var account: String?
    var plan: String?
    var hint: String?
    var models: [WorkerModelInfo] = []
    var currentModel: String?
    var email: String?
    var configDir: String?
    /// The vendor's desktop app on the Mac, when installed (its bundle name and version). `installed` is about the CLI.
    var appName: String?
    var appVersion: String?
}

enum MergeMethod: String, CaseIterable {
    case squash = "Squash", merge = "Merge commit", rebase = "Rebase"
    var action: String {
        switch self {
        case .squash: "Squash and merge"
        case .merge: "Create a merge commit"
        case .rebase: "Rebase and merge"
        }
    }
}

enum PRState {
    case open, merged, closed
    var title: String { switch self { case .open: "Open"; case .merged: "Merged"; case .closed: "Closed" } }
    var color: Color { switch self { case .open: T.success; case .merged: T.merged; case .closed: T.ink3 } }
    var icon: String { switch self { case .open: "git-pull-request"; case .merged: "git-merge"; case .closed: "xmark-circle" } }
}

struct FileChange: Identifiable {
    let id = UUID()
    var path: String
    var added: Int
    var removed: Int
    var diff: [String]
}

struct Workspace: Identifiable, Hashable {
    let id: String
    var name: String
    var repo: String
    var folder: String
    var machine: String
    var repos: [String]
    var archived: Bool = false
    var checks: [String: String] = [:]
    /// `agents` from the daemon, by wire name ("claude-code", "antigravity"). Missing: on when that CLI is installed.
    var agentFlags: [String: Bool] = [:]
    /// Brief instructions, not enforcement (spec section 4). Both default to on.
    var preapprovedChecks = true
    var preapprovedPushPR = true

    var allRepos: [String] { repos.isEmpty ? [repo] : repos }
    var isMultiRepo: Bool { allRepos.count > 1 }
    var hasGithubRepo: Bool { allRepos.contains { $0 != "local" && !$0.hasPrefix("local/") && $0.contains("/") } }

    func dir(of r: String) -> String { (r == "local" || r.hasPrefix("local/")) ? "." : r.repoName }
}

struct GitHubRepoInfo: Identifiable, Hashable {
    let id: String
    var name: String
    var owner: String
    var isPrivate: Bool
    var description: String?
    var defaultBranch: String
    var updatedAt: Date?
    var role: String
}

struct HostDirEntry: Identifiable, Hashable {
    var id: String { path }
    let name: String
    let path: String
    let isRepo: Bool
    let repoSlug: String?
    let hasRemote: Bool
}

struct HostDirInfo: Equatable {
    let path: String
    let parent: String?
    let entries: [HostDirEntry]
    let readAt: Date?
}

struct UnpushedWork: Identifiable, Equatable {
    var id: String { repo }
    let repo: String
    let unpushedCommits: Int
    let uncommittedChanges: Int
    let stashes: Int
    let detachedCommits: Int
    let ignoredFiles: Int
    let openWorktrees: Int

    var hasLoss: Bool {
        unpushedCommits > 0 || uncommittedChanges > 0 || stashes > 0 || detachedCommits > 0
    }

    var summaryLines: [String] {
        var out: [String] = []
        if unpushedCommits > 0 { out.append("\(unpushedCommits) unpushed \(unpushedCommits == 1 ? "commit" : "commits")") }
        if uncommittedChanges > 0 { out.append("\(uncommittedChanges) uncommitted \(uncommittedChanges == 1 ? "change" : "changes")") }
        if stashes > 0 { out.append("\(stashes) stashed \(stashes == 1 ? "change" : "changes")") }
        if detachedCommits > 0 { out.append("\(detachedCommits) detached HEAD \(detachedCommits == 1 ? "commit" : "commits")") }
        if openWorktrees > 0 { out.append("\(openWorktrees) extra \(openWorktrees == 1 ? "worktree" : "worktrees")") }
        return out
    }
}

struct WorkspaceInspectInfo: Equatable {
    let workspace: String
    let folder: String
    let managed: Bool
    let unpushed: [UnpushedWork]
    let readAt: Date?
}

extension String {
    var repoName: String { split(separator: "/").last.map(String.init) ?? self }

    /// Shortens `/Users/<name>/...` to `~/...` so paths fit on one line.
    var abbreviatingHome: String {
        if let r = range(of: #"^/Users/[^/]+"#, options: .regularExpression) {
            return replacingCharacters(in: r, with: "~")
        }
        return self
    }
}

// MARK: - Store

@MainActor
@Observable
final class AppStore {
    var onboarded = false
    var openNewWorkspace = false

    var live: LiveSync?
    let repoHub = RepoHub()
    let fileHub = FileHub()
    let graphHub = GraphHub()
    let terminalHub = TerminalHub()
    let inbox = InboxHub()
    let blobs = BlobHub()

    /// Link and last sync per machine ID.
    var liveLinks: [String: LinkState] = [:]
    var liveSynced: [String: Date] = [:]
    /// Per-machine daemon state keyed by machine ID so multiple Macs never overwrite each other.
    var livePlanLimits: [String: [PlanLimits]] = [:]
    var machineGithubLogins: [String: String] = [:]
    var machineWorkspaceRoots: [String: String] = [:]
    var machineWorkerClis: [String: [Provider: WorkerCli]] = [:]
    var machineTools: [String: [MacTool]] = [:]
    var machineReadiness: [String: [ReadinessCheck]] = [:]
    var machineKeepAwakeState: [String: KeepAwakeState] = [:]
    var machineStartedAt: [String: Date] = [:]
    var machineTailnet: [String: String] = [:]
    var tailnetOwner: TailnetOwner?
    var machineGithubAccounts: [String: [GithubAccount]] = [:]
    var machineGithubLoginFlow: [String: GithubLoginFlow] = [:]
    var githubAccounts: [GithubAccount] { machineGithubAccounts[selectedMachineID] ?? [] }
    var githubLoginFlow: GithubLoginFlow? { machineGithubLoginFlow[selectedMachineID] }

    /// Starts a device-flow sign-in on the selected Mac and returns the one-time code.
    func githubAddAccount() async throws -> (code: String, url: URL) {
        let m = selectedMachineID
        let ack = try await ensureLive().commandAsync("github.login", .obj([:]), machine: m, timeoutSeconds: 30)
        guard let code = ack?["code"]?.string else { throw ConnectError.daemon("GitHub sent no code") }
        let url = ack?["url"]?.string.flatMap(URL.init(string:)) ?? URL(string: "https://github.com/login/device")!
        return (code, url)
    }

    func githubCancelLogin() {
        let m = selectedMachineID
        Task { _ = try? await ensureLive().commandAsync("github.login_cancel", .obj([:]), machine: m, timeoutSeconds: 10) }
    }

    func githubSwitch(to login: String) { githubAccountCommand("github.switch", login, done: "Using @\(login)") }
    func githubSignOut(_ login: String) { githubAccountCommand("github.logout", login, done: "Signed out of @\(login)") }

    private func githubAccountCommand(_ cmd: String, _ login: String, done: String) {
        let m = selectedMachineID
        Task {
            do {
                _ = try await ensureLive().commandAsync(cmd, .obj(["login": .string(login)]), machine: m, timeoutSeconds: 30)
                flash(done)
            } catch { flash(error.localizedDescription, error: true) }
        }
    }
    var tailnetDevices: [TailnetDevice] = []
    var machineVersion: [String: String] = [:]

    /// Live browse/discovery caches from the daemon.
    var githubReposByMachine: [String: [GitHubRepoInfo]] = [:]
    var githubReposLoading: Set<String> = []
    var githubReposErrors: [String: String] = [:]
    var hostDirs: [String: HostDirInfo] = [:]
    var hostDirErrors: [String: String] = [:]
    var workspaceInspects: [String: WorkspaceInspectInfo] = [:]
    var workspaceInspectErrors: [String: String] = [:]

    /// True while `LiveSync` applies remote daemon settings so `didSet` does not echo back.
    var applyingRemote = false

    // Profile & settings
    var userName = "" {
        didSet { if !applyingRemote, oldValue != userName { sendSetting(["user_name": .string(userName)]) } }
    }
    /// The owner's name: the one set on the Mac, else the first name from Tailscale.
    var name: String {
        get { userName.isEmpty ? (tailnetOwner?.firstName ?? "") : userName }
        set { userName = newValue.trimmingCharacters(in: .whitespacesAndNewlines) }
    }

    var appearance: Appearance = {
        if let raw = UserDefaults.standard.string(forKey: "oasis.appearance"), let a = Appearance(rawValue: raw) { return a }
        return .system
    }() {
        didSet { UserDefaults.standard.set(appearance.rawValue, forKey: "oasis.appearance") }
    }
    var haptics = UserDefaults.standard.object(forKey: Haptics.key) as? Bool ?? true {
        didSet { UserDefaults.standard.set(haptics, forKey: Haptics.key) }
    }

    var mergeMethod: MergeMethod = .squash {
        didSet { if !applyingRemote, oldValue != mergeMethod { sendSetting(["merge_method": .string(mergeMethod.wire)]) } }
    }
    var deleteBranch = true {
        didSet { if !applyingRemote, oldValue != deleteBranch { sendSetting(["delete_branch": .bool(deleteBranch)]) } }
    }
    /// Power settings belong to one Mac, unlike the merge defaults.
    var machineKeepAwake: [String: KeepAwakeSetting] = [:]
    var machineStatus: [String: MacStatus] = [:]

    func setKeepAwake(_ mode: KeepAwakeMode, minutes: Int? = nil, on m: String) {
        machineKeepAwake[m, default: KeepAwakeSetting()].mode = mode
        var fields: [String: JSON?] = ["keep_awake": .string(mode.rawValue)]
        if let minutes { fields["keep_awake_minutes"] = .number(Double(minutes)) }
        sendSetting(fields, to: m)
    }

    func setKeepAwakeOnBattery(_ on: Bool, on m: String) {
        machineKeepAwake[m, default: KeepAwakeSetting()].onBattery = on
        sendSetting(["keep_awake_on_battery": .bool(on)], to: m)
    }

    func turnDisplayOff(on m: String) {
        Task {
            do {
                _ = try await ensureLive().commandAsync("machine.display_off", .obj([:]), machine: m, timeoutSeconds: 10)
                flash("Display off")
            } catch { flash(error.localizedDescription, error: true) }
        }
    }

    var workspaces: [Workspace] = []
    var machines: [Machine] = []
    var selectedMachineRaw: String = UserDefaults.standard.string(forKey: "selectedMachine") ?? "" {
        didSet { UserDefaults.standard.set(selectedMachineRaw, forKey: "selectedMachine") }
    }

    var toast: String?
    var toastIsError = false
    private var toastTask: Task<Void, Never>?

    init() {
        blobs.store = self
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "inboxFixtures") {
            InboxFixtures.install(in: self)
            return
        }
        #endif
        let sync = LiveSync(store: self)
        live = sync
        if sync.hasPairedMachines {
            onboarded = true
            sync.start()
        }
        if let start = UserDefaults.standard.string(forKey: "start") {
            onboarded = !OnboardingView.Step.names.contains(start)
        }
        if let host = UserDefaults.standard.string(forKey: "connectHost") {
            let token = UserDefaults.standard.string(forKey: "connectToken")
            onboarded = true
            Task { @MainActor in
                do {
                    _ = try await ensureLive().connect(name: host, token: token)
                    onboarded = true
                } catch {
                    flash("Connecting failed: \(error.localizedDescription)", error: true)
                }
            }
        }
    }

    // MARK: Machines & per-machine helpers

    var selectedMachineID: String {
        machines.first { $0.id == selectedMachineRaw }?.id ?? machines.first?.id ?? primaryMachineName
    }
    var selectedMachine: Machine? { machines.first { $0.id == selectedMachineID } ?? machines.first }
    var primaryMachineName: String { machines.first?.id ?? "your Mac" }
    var primaryMachineLabel: String { machines.first?.label ?? "your Mac" }
    func machine(for id: String) -> Machine? { machines.first { $0.id == id } }

    func readiness(for m: String) -> [ReadinessCheck] { machineReadiness[m] ?? [] }
    func macTools(for m: String) -> [MacTool] { machineTools[m] ?? [] }
    func workerClis(for m: String) -> [Provider: WorkerCli] { machineWorkerClis[m] ?? [:] }
    func githubLogin(for m: String) -> String? { machineGithubLogins[m].flatMap { $0.isEmpty ? nil : $0 } }
    func workspaceRoot(for m: String) -> String? { machineWorkspaceRoots[m].flatMap { $0.isEmpty ? nil : $0 } }
    func keepAwakeState(for m: String) -> KeepAwakeState? { machineKeepAwakeState[m] }
    func macStartedAt(for m: String) -> Date? { machineStartedAt[m] }
    func macTailnet(for m: String) -> String? { machineTailnet[m].flatMap { $0.isEmpty ? nil : $0 } }
    func macVersion(for m: String) -> String? { machineVersion[m] ?? machine(for: m)?.version }

    func listedProviders(for m: String) -> [Provider] {
        let clis = workerClis(for: m)
        // Only the agents Oasis runs; Codex is not one of them.
        let all = Provider.taggable
        if clis.isEmpty { return all }
        let active = all.filter { clis[$0]?.installed == true || clis[$0]?.signedIn == true || clis[$0]?.appName != nil }
        return active.isEmpty ? all : active
    }

    // Convenience accessors scoped to the currently selected machine
    var readiness: [ReadinessCheck] { readiness(for: selectedMachineID) }
    var macTools: [MacTool] { macTools(for: selectedMachineID) }
    var workerClis: [Provider: WorkerCli] { workerClis(for: selectedMachineID) }
    var listedProviders: [Provider] { listedProviders(for: selectedMachineID) }
    var githubHandle: String? { githubLogin(for: selectedMachineID) ?? machineGithubLogins.values.first(where: { !$0.isEmpty }) }
    var githubConnected: Bool { githubHandle != nil }
    var workspaceRoot: String? { workspaceRoot(for: selectedMachineID) }
    var keepAwakeState: KeepAwakeState? { keepAwakeState(for: selectedMachineID) }
    var macStartedAt: Date? { macStartedAt(for: selectedMachineID) }
    var macTailnet: String? { macTailnet(for: selectedMachineID) }
    var macVersion: String? { macVersion(for: selectedMachineID) }
    var tailscaleConnected: Bool { macTailnet != nil }
    var lastSynced: Date { liveSynced[selectedMachineID] ?? .distantPast }

    /// The selected Mac's own limits. Never another Mac's.
    var planLimits: [PlanLimits] { livePlanLimits[selectedMachineID] ?? [] }

    /// Limits per provider account across every connected Mac, one entry per account with the Macs that report it.
    /// Key: provider + account when the daemon knows the account, else provider + Mac (never merged across Macs).
    /// The newest reading of a key wins.
    var usageGroups: [PlanLimits] {
        var best: [String: PlanLimits] = [:]
        for m in machines {
            for l in livePlanLimits[m.id] ?? [] where Provider.taggable.contains(l.provider) {
                guard let cur = best[l.id] else { best[l.id] = l; continue }
                var next = l.updated > cur.updated ? l : cur
                next.machines = cur.machines + l.machines
                best[l.id] = next
            }
        }
        let rank = { (p: Provider) in Provider.allCases.firstIndex(of: p) ?? 0 }
        return best.values.sorted { (rank($0.provider), $0.id) < (rank($1.provider), $1.id) }
    }

    func planLabel(_ p: Provider, on m: String? = nil) -> String? {
        workerClis(for: m ?? selectedMachineID)[p]?.plan
    }

    func versionLabel(_ p: Provider, on m: String? = nil) -> String? {
        workerClis(for: m ?? selectedMachineID)[p]?.version
    }

    // MARK: Lookups

    var activeWorkspaces: [Workspace] { workspaces.filter { !$0.archived } }
    var archivedWorkspaces: [Workspace] { workspaces.filter(\.archived) }
    func workspace(_ id: String) -> Workspace? { workspaces.first { $0.id == id } }
    func liveMachine(_ id: String) -> String { machines.contains { $0.id == id } ? id : (machines.first?.id ?? id) }
    func machine(of ws: String) -> String { workspace(ws)?.machine ?? selectedMachineID }
    func machineName(for ws: String) -> String {
        let m = machine(of: ws)
        return machine(for: m)?.label ?? m
    }
    var repoCount: Int {
        Set(workspaces.flatMap(\.allRepos).filter { $0 != "local" }).count
    }

    // MARK: Live control & feedback

    func ensureLive() -> LiveSync {
        if let live { return live }
        let l = LiveSync(store: self)
        live = l
        return l
    }

    func refreshLive() async {
        guard let live else { return }
        await live.refresh()
        repoHub.reloadWatched()
    }

    func flash(_ text: String, error: Bool = false) {
        Haptics.play(error ? .error : .success)
        withAnimation(.snappy) { toast = text; toastIsError = error }
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2.8))
            guard !Task.isCancelled else { return }
            withAnimation(.snappy) { self?.toast = nil }
        }
    }

    func sendSetting(_ fields: [String: JSON?], to machine: String? = nil) {
        let clean: [String: JSON] = fields.reduce(into: [:]) { $0[$1.key] = $1.value ?? .null }
        guard !clean.isEmpty, let live else { return }
        if let machine {
            live.command("settings.update", .object(clean), machine: machine, label: "Settings")
            return
        }
        for m in machines {
            live.command("settings.update", .object(clean), machine: m.id, label: "Settings")
        }
    }

    func connect(name host: String, token: String? = nil, completeOnboarding: Bool = true) async throws -> PairedMachine {
        let m = try await ensureLive().connect(name: host, token: token)
        if completeOnboarding { onboarded = true }
        return m
    }

    /// Handles `oasis://connect?host=<dns>` deep links scanned from `oasis setup` / `oasis pair` QR codes.
    func handleOpenURL(_ url: URL) {
        guard let host = PairedMachine.host(fromLink: url) else { return }
        flash("Connecting to \(PairedMachine.tailnetName(host))…")
        Task { @MainActor in
            do {
                let m = try await connect(name: host)
                selectedMachineRaw = m.id
                flash("Connected to \(m.name ?? m.id)")
            } catch {
                flash(error.localizedDescription, error: true)
            }
        }
    }

    // MARK: Daemon reads

    func loadGithubRepos(machine: String? = nil, fresh: Bool = false) {
        let m = liveMachine(machine ?? selectedMachineID)
        githubReposLoading.insert(m)
        githubReposErrors[m] = nil
        live?.read("github.repos", .obj(["fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.githubReposLoading.remove(m)
            self?.githubReposErrors[m] = err
        }
    }

    func browseHostDir(machine: String? = nil, path: String? = nil) {
        let m = liveMachine(machine ?? selectedMachineID)
        let key = "\(m)|\(path ?? "")"
        hostDirErrors[key] = nil
        live?.read("fs.browse", .obj(["path": path.map { .string($0) }]), machine: m) { [weak self] err in
            self?.hostDirErrors[key] = err
        }
    }

    func inspectWorkspace(_ id: String) {
        let m = machine(of: id)
        let key = "\(m)|\(id)"
        workspaceInspectErrors[key] = nil
        live?.read("workspace.inspect", .obj(["workspace": .string(id)]), machine: m) { [weak self] err in
            self?.workspaceInspectErrors[key] = err
        }
    }

    // MARK: Workspace commands

    func createWorkspace(name: String, source: JSON, machine: String) async throws -> String {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let m = liveMachine(machine)
        let result = try await live.commandAsync("workspace.create", .obj(["name": .string(name), "source": source]), machine: m, timeoutSeconds: 120)
        return result?["workspace"]?.string ?? name.lowercased().replacingOccurrences(of: " ", with: "-")
    }

    func renameWorkspace(_ id: String, to name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let ws = workspace(id), ws.name != trimmed else { return }
        if let i = workspaces.firstIndex(where: { $0.id == id }) { workspaces[i].name = trimmed }
        live?.command("workspace.update", .obj(["workspace": .string(id), "name": .string(trimmed)]), machine: machine(of: id), label: "Rename")
    }

    func setCheck(for repo: String, in id: String, command: String?) {
        let trimmed = command?.trimmingCharacters(in: .whitespacesAndNewlines)
        let clean = (trimmed?.isEmpty == false) ? trimmed : nil
        if let i = workspaces.firstIndex(where: { $0.id == id }) { workspaces[i].checks[repo] = clean }
        live?.command("workspace.update", .obj(["workspace": .string(id), "checks": .obj([repo: clean.map { .string($0) } ?? .null])]),
                      machine: machine(of: id), label: "Update check")
    }

    func archive(_ id: String) {
        live?.command("workspace.archive", .obj(["workspace": .string(id)]), machine: machine(of: id), label: "Archive")
    }

    func restore(_ id: String) {
        live?.command("workspace.restore", .obj(["workspace": .string(id)]), machine: machine(of: id), label: "Restore")
    }

    func deleteWorkspace(_ id: String, force: Bool = false) async throws -> (deleted: Bool, blocked: [UnpushedWork]) {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let result = try await live.commandAsync("workspace.delete", .obj(["workspace": .string(id), "force": force ? .bool(true) : nil]),
                                                 machine: machine(of: id), timeoutSeconds: 30)
        let deleted = result?["deleted"]?.bool ?? true
        let blocked = (result?["blocked"]?.array ?? []).compactMap(Mapper.unpushedWork)
        return (deleted, blocked)
    }

    func addRepo(_ repo: String, to id: String, create: Bool = false, isPrivate: Bool = true) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.add", .obj([
            "workspace": .string(id),
            "repo": .string(repo),
            "create": create ? .bool(true) : nil,
            "private": create ? .bool(isPrivate) : nil,
        ]), machine: machine(of: id), timeoutSeconds: 90)
    }

    func attachGithubRepo(workspace id: String, path: String? = nil, repo: String, isPrivate: Bool = true, create: Bool = true) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.attach_github", .obj([
            "workspace": .string(id),
            "path": path.map { .string($0) },
            "repo": .string(repo),
            "private": .bool(isPrivate),
            "create": .bool(create),
        ]), machine: machine(of: id), timeoutSeconds: 90)
    }

    func removeRepo(_ repo: String, from id: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.remove", .obj(["workspace": .string(id), "repo": .string(repo)]),
                                        machine: machine(of: id), timeoutSeconds: 30)
    }

    /// Opens the provider's desktop app on the Mac for the workspace's folder. Returns false when the app opened without the folder.
    func openApp(_ ws: String, _ provider: Provider) async throws -> Bool {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync("workspace.open_app", .obj(["workspace": .string(ws), "provider": .string(provider.wire)]),
                                            machine: machine(of: ws), timeoutSeconds: 20)
        return r?["with_folder"]?.bool ?? true
    }

    // MARK: Git & PR commands

    func fetchRepo(_ ws: String, _ repo: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.fetch", .obj(["workspace": .string(ws), "repo": .string(repo)]),
                                        machine: machine(of: ws), timeoutSeconds: 60)
    }

    func pullRepo(_ ws: String, _ repo: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.pull", .obj(["workspace": .string(ws), "repo": .string(repo)]),
                                        machine: machine(of: ws), timeoutSeconds: 60)
    }

    func checkoutBranch(_ ws: String, _ repo: String, branch: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.checkout", .obj(["workspace": .string(ws), "repo": .string(repo), "branch": .string(branch)]),
                                        machine: machine(of: ws), timeoutSeconds: 30)
    }

    func runRepoCheck(_ ws: String, _ repo: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let m = machine(of: ws)
        let key = RepoHub.key(m, ws, repo)
        repoHub.runningChecks.insert(key)
        defer { repoHub.runningChecks.remove(key) }
        if let raw = try await live.commandAsync("repo.run_check", .obj(["workspace": .string(ws), "repo": .string(repo)]),
                                                 machine: m, timeoutSeconds: 600) {
            repoHub.apply(check: raw, machine: m)
        }
    }

    func mergeGitHubPR(_ ws: String, _ repo: String, number: Int, method: MergeMethod, deleteBranch: Bool) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("pr.merge", .obj([
            "workspace": .string(ws),
            "repo": .string(repo),
            "number": .number(Double(number)),
            "method": .string(method.wire),
            "delete_branch": .bool(deleteBranch),
        ]), machine: machine(of: ws), timeoutSeconds: 60)
    }

    func closeGitHubPR(_ ws: String, _ repo: String, number: Int, deleteBranch: Bool) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("pr.close", .obj([
            "workspace": .string(ws),
            "repo": .string(repo),
            "number": .number(Double(number)),
            "delete_branch": .bool(deleteBranch),
        ]), machine: machine(of: ws), timeoutSeconds: 60)
    }

    func signOut() {
        withAnimation(.snappy) { onboarded = false }
        live?.unpairAll()
        workspaces = []
        machines = []
        liveLinks = [:]
        liveSynced = [:]
        livePlanLimits = [:]
        machineGithubLogins = [:]
        machineWorkspaceRoots = [:]
        machineWorkerClis = [:]
        machineTools = [:]
        machineReadiness = [:]
        machineKeepAwakeState = [:]
        machineStartedAt = [:]
        machineTailnet = [:]
        machineVersion = [:]
        githubReposByMachine = [:]
        hostDirs = [:]
        workspaceInspects = [:]
    }
}
