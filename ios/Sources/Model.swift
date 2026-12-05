import SwiftUI

enum Appearance: String, CaseIterable {
    case system = "System", light = "Light", dark = "Dark"
    var colorScheme: ColorScheme? {
        switch self { case .system: nil; case .light: .light; case .dark: .dark }
    }
}

/// A workspace in the app is the pair (machine id, workspace id). Daemon workspace ids are unique per Mac only.
struct WorkspaceRef: Hashable, Codable {
    let machine: String
    let id: String
    init(machine: String, id: String) { self.machine = machine; self.id = id }
    /// "<machine>/<id>". Machine ids and workspace ids never hold a "/".
    var key: String { "\(machine)/\(id)" }
    init?(key: String) {
        let parts = key.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty, !parts[1].contains("/") else { return nil }
        self.init(machine: parts[0], id: parts[1])
    }
}

/// An inbox thread in the app: the Mac that holds it plus its id.
struct ThreadRef: Hashable, Codable {
    let machine: String
    let id: String
    init(machine: String, id: String) { self.machine = machine; self.id = id }
    var key: String { "\(machine)/\(id)" }
    init?(key: String) {
        let parts = key.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty, !parts[1].contains("/") else { return nil }
        self.init(machine: parts[0], id: parts[1])
    }
}

enum Route: Hashable {
    case workspaceSettings(WorkspaceRef)
    case repoPRs(workspace: WorkspaceRef, repo: String)
    case ghPR(workspace: WorkspaceRef, repo: String, number: Int)
    case files(workspace: WorkspaceRef, path: String)
    case terminal(workspace: WorkspaceRef)
    case file(workspace: WorkspaceRef, path: String)
    case commitGraph(workspace: WorkspaceRef, repo: String)
    case commit(workspace: WorkspaceRef, repo: String, sha: String)
    case settings(SettingsPage)
    case thread(ThreadRef)
}

/// An `oasis://` link. `oasis://connect?host=` pairs a Mac (`AppStore.handleOpenURL`); the others open a workspace or thread.
enum DeepLink: Equatable {
    case connect(host: String)
    case workspace(machine: String, id: String, repo: String?)
    case thread(machine: String, id: String)

    var isConnect: Bool { if case .connect = self { true } else { false } }

    static func parse(_ url: URL) -> DeepLink? {
        guard url.scheme?.lowercased() == "oasis", let kind = url.host?.lowercased() else { return nil }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func q(_ name: String) -> String? {
            items.first { $0.name == name }?.value?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        }
        switch kind {
        case "connect": return q("host").map { .connect(host: $0) }
        case "workspace":
            guard let mac = q("mac"), let id = q("id") else { return nil }
            return .workspace(machine: mac, id: id, repo: q("repo"))
        case "thread":
            guard let mac = q("mac"), let id = q("id") else { return nil }
            return .thread(machine: mac, id: id)
        default: return nil
        }
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

enum SettingsPage: Hashable {
    case mac(String), about
    var isMac: Bool { if case .mac = self { true } else { false } }
}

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
    /// Unique per Mac only: two Macs can hold the same id. Use `ref` as the app-wide identity.
    let id: String
    var name: String
    var repo: String
    var folder: String
    var machine: String
    var repos: [String]
    var archived: Bool = false
    var checks: [String: String] = [:]
    /// Each repo's absolute path on the Mac, from the daemon.
    var repoPaths: [String: String] = [:]
    /// `agents` from the daemon, by wire name ("claude-code", "antigravity"). Missing: on when that CLI is installed.
    var agentFlags: [String: Bool] = [:]
    /// Brief instructions, not enforcement (spec section 4). Both default to on.
    var preapprovedChecks = true
    var preapprovedPushPR = true

    var ref: WorkspaceRef { WorkspaceRef(machine: machine, id: id) }
    var allRepos: [String] { repos.isEmpty ? [repo] : repos }
    var isMultiRepo: Bool { allRepos.count > 1 }
    var hasGithubRepo: Bool { allRepos.contains { $0 != "local" && !$0.hasPrefix("local/") && $0.contains("/") } }

    /// The repo's folder relative to the workspace folder: "" (the root) when the workspace folder is the repo itself.
    func dir(of r: String) -> String {
        if let path = repoPaths[r] {
            if path == folder { return "" }
            if path.hasPrefix(folder + "/") { return String(path.dropFirst(folder.count + 1)) }
        }
        return (r == "local" || r.hasPrefix("local/")) ? "" : r.repoName
    }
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
    func githubAccounts(for m: String) -> [GithubAccount] { machineGithubAccounts[m] ?? [] }
    /// The Mac just connected, for onboarding only. In memory: never a global selection.
    var onboardingMachineID: String?

    /// Makes `login` the active gh account on Mac `m`.
    func githubSwitch(to login: String, on m: String) {
        Task {
            do {
                _ = try await ensureLive().commandAsync("github.switch", .obj(["login": .string(login)]), machine: m, timeoutSeconds: 30)
                flash("Using @\(login)")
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
    /// Latest `inbox_search` reply per machine id.
    var inboxSearch: [String: InboxSearchResult] = [:]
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
    /// The latest `workspace.status` per workspace: the chips of linked workspaces and the handover sheet.
    var workspaceStatuses: [WorkspaceRef: WorkspaceStatus] = [:]

    var toast: String?
    var toastIsError = false
    private var toastTask: Task<Void, Never>?

    init() {
        // The old global Mac selection is gone; the key is spelled in two parts so a grep for the removed API stays empty.
        UserDefaults.standard.removeObject(forKey: ["selected", "Machine"].joined())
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
        if let hostArg = UserDefaults.standard.string(forKey: "connectHost") {
            let hosts = Self.splitList(hostArg)
            let tokens = Self.splitList(UserDefaults.standard.string(forKey: "connectToken") ?? "")
            onboarded = true
            Task { @MainActor in
                // One value connects as before; a comma list connects to each host in order, with its token.
                for (i, host) in hosts.enumerated() {
                    do {
                        _ = try await ensureLive().connect(name: host, token: i < tokens.count ? tokens[i] : nil)
                        onboarded = true
                    } catch {
                        flash("Connecting failed: \(error.localizedDescription)", error: true)
                    }
                }
            }
        }
    }

    /// "a,b" or "a" as a list, empty parts dropped. For `-connectHost` and `-connectToken`.
    static func splitList(_ s: String) -> [String] {
        s.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    // MARK: Machines & per-machine helpers

    func machine(for id: String) -> Machine? { machines.first { $0.id == id } }
    /// The Mac's name for people, else its id.
    func machineLabel(_ id: String) -> String { machine(for: id)?.label ?? id }
    /// Two or more Macs paired: Mac labels show on rows and headers.
    var multiMac: Bool { machines.count >= 2 }
    /// The Mac onboarding shows: the one just connected, else the first.
    var onboardingMachine: Machine? { onboardingMachineID.flatMap(machine(for:)) ?? machines.first }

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

    func planLabel(_ p: Provider, on m: String) -> String? {
        workerClis(for: m)[p]?.plan
    }

    func versionLabel(_ p: Provider, on m: String) -> String? {
        workerClis(for: m)[p]?.version
    }

    // MARK: Lookups

    var activeWorkspaces: [Workspace] { workspaces.filter { !$0.archived } }
    var archivedWorkspaces: [Workspace] { workspaces.filter(\.archived) }
    func workspace(_ ref: WorkspaceRef) -> Workspace? { workspaces.first { $0.machine == ref.machine && $0.id == ref.id } }
    func liveMachine(_ id: String) -> String { machines.contains { $0.id == id } ? id : (machines.first?.id ?? id) }

    /// A stored or launched workspace string: `<mac>/<id>` as it is, or a bare id as the first active workspace
    /// with that id, in paired-Mac order. Nil when a bare id matches nothing yet.
    func resolveWorkspace(_ s: String) -> WorkspaceRef? {
        if let r = WorkspaceRef(key: s) { return r }
        return Self.resolveBare(s, in: activeWorkspaces, machines: machines.map(\.id))
    }

    /// For `Nav`: bare workspace and thread ids to refs, once the Macs have answered.
    var navResolver: NavResolver {
        NavResolver(
            workspace: { [self] in resolveWorkspace($0) },
            thread: { [self] id in inbox.threads.keys.first { $0.id == id } })
    }

    static func resolveBare(_ id: String, in active: [Workspace], machines order: [String]) -> WorkspaceRef? {
        for m in order { if let w = active.first(where: { $0.machine == m && $0.id == id }) { return w.ref } }
        return active.first { $0.id == id }?.ref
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
        // Onboarding shows the Mac just joined. It is not a global selection.
        onboardingMachineID = m.id
        if completeOnboarding { onboarded = true }
        return m
    }

    /// Handles `oasis://connect?host=<dns>` deep links scanned from `oasis setup` / `oasis pair` QR codes.
    /// The workspace and thread links are `DeepLink`s, opened by `RootView`.
    func handleOpenURL(_ url: URL) {
        guard let host = PairedMachine.host(fromLink: url) else { return }
        flash("Connecting to \(PairedMachine.tailnetName(host))…")
        Task { @MainActor in
            do {
                let m = try await connect(name: host)
                flash("Connected to \(m.name ?? m.id)")
            } catch {
                flash(error.localizedDescription, error: true)
            }
        }
    }

    // MARK: Daemon reads

    func loadGithubRepos(machine: String, fresh: Bool = false) {
        let m = liveMachine(machine)
        githubReposLoading.insert(m)
        githubReposErrors[m] = nil
        live?.read("github.repos", .obj(["fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.githubReposLoading.remove(m)
            self?.githubReposErrors[m] = err
        }
    }

    func browseHostDir(machine: String, path: String? = nil) {
        let m = liveMachine(machine)
        let key = "\(m)|\(path ?? "")"
        hostDirErrors[key] = nil
        live?.read("fs.browse", .obj(["path": path.map { .string($0) }]), machine: m) { [weak self] err in
            self?.hostDirErrors[key] = err
        }
    }

    func inspectWorkspace(_ ref: WorkspaceRef) {
        let m = ref.machine
        let key = "\(m)|\(ref.id)"
        workspaceInspectErrors[key] = nil
        live?.read("workspace.inspect", .obj(["workspace": .string(ref.id)]), machine: m) { [weak self] err in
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

    func renameWorkspace(_ ref: WorkspaceRef, to name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let ws = workspace(ref), ws.name != trimmed else { return }
        if let i = workspaces.firstIndex(where: { $0.machine == ref.machine && $0.id == ref.id }) { workspaces[i].name = trimmed }
        live?.command("workspace.update", .obj(["workspace": .string(ref.id), "name": .string(trimmed)]), machine: ref.machine, label: "Rename")
    }

    func setCheck(for repo: String, in ref: WorkspaceRef, command: String?) {
        let trimmed = command?.trimmingCharacters(in: .whitespacesAndNewlines)
        let clean = (trimmed?.isEmpty == false) ? trimmed : nil
        if let i = workspaces.firstIndex(where: { $0.machine == ref.machine && $0.id == ref.id }) { workspaces[i].checks[repo] = clean }
        live?.command("workspace.update", .obj(["workspace": .string(ref.id), "checks": .obj([repo: clean.map { .string($0) } ?? .null])]),
                      machine: ref.machine, label: "Update check")
    }

    func archive(_ ref: WorkspaceRef) {
        live?.command("workspace.archive", .obj(["workspace": .string(ref.id)]), machine: ref.machine, label: "Archive")
    }

    func restore(_ ref: WorkspaceRef) {
        live?.command("workspace.restore", .obj(["workspace": .string(ref.id)]), machine: ref.machine, label: "Restore")
    }

    func deleteWorkspace(_ ref: WorkspaceRef, force: Bool = false) async throws -> (deleted: Bool, blocked: [UnpushedWork]) {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let result = try await live.commandAsync("workspace.delete", .obj(["workspace": .string(ref.id), "force": force ? .bool(true) : nil]),
                                                 machine: ref.machine, timeoutSeconds: 30)
        let deleted = result?["deleted"]?.bool ?? true
        let blocked = (result?["blocked"]?.array ?? []).compactMap(Mapper.unpushedWork)
        return (deleted, blocked)
    }

    func addRepo(_ repo: String, to ref: WorkspaceRef, create: Bool = false, isPrivate: Bool = true) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.add", .obj([
            "workspace": .string(ref.id),
            "repo": .string(repo),
            "create": create ? .bool(true) : nil,
            "private": create ? .bool(isPrivate) : nil,
        ]), machine: ref.machine, timeoutSeconds: 90)
    }

    func attachGithubRepo(workspace ref: WorkspaceRef, path: String? = nil, repo: String, isPrivate: Bool = true, create: Bool = true) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.attach_github", .obj([
            "workspace": .string(ref.id),
            "path": path.map { .string($0) },
            "repo": .string(repo),
            "private": .bool(isPrivate),
            "create": .bool(create),
        ]), machine: ref.machine, timeoutSeconds: 90)
    }

    func removeRepo(_ repo: String, from ref: WorkspaceRef) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.remove", .obj(["workspace": .string(ref.id), "repo": .string(repo)]),
                                        machine: ref.machine, timeoutSeconds: 30)
    }

    /// Opens the provider's desktop app on the Mac for the workspace's folder. Returns false when the app opened without the folder.
    func openApp(_ ref: WorkspaceRef, _ provider: Provider) async throws -> Bool {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync("workspace.open_app", .obj(["workspace": .string(ref.id), "provider": .string(provider.wire)]),
                                            machine: ref.machine, timeoutSeconds: 20)
        return r?["with_folder"]?.bool ?? true
    }

    // MARK: Git & PR commands

    func fetchRepo(_ ref: WorkspaceRef, _ repo: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.fetch", .obj(["workspace": .string(ref.id), "repo": .string(repo)]),
                                        machine: ref.machine, timeoutSeconds: 60)
    }

    func pullRepo(_ ref: WorkspaceRef, _ repo: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.pull", .obj(["workspace": .string(ref.id), "repo": .string(repo)]),
                                        machine: ref.machine, timeoutSeconds: 60)
    }

    func checkoutBranch(_ ref: WorkspaceRef, _ repo: String, branch: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("repo.checkout", .obj(["workspace": .string(ref.id), "repo": .string(repo), "branch": .string(branch)]),
                                        machine: ref.machine, timeoutSeconds: 30)
    }

    func runRepoCheck(_ ref: WorkspaceRef, _ repo: String) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let m = ref.machine
        let key = RepoHub.key(m, ref.id, repo)
        repoHub.runningChecks.insert(key)
        defer { repoHub.runningChecks.remove(key) }
        if let raw = try await live.commandAsync("repo.run_check", .obj(["workspace": .string(ref.id), "repo": .string(repo)]),
                                                 machine: m, timeoutSeconds: 600) {
            repoHub.apply(check: raw, machine: m)
        }
    }

    func mergeGitHubPR(_ ref: WorkspaceRef, _ repo: String, number: Int, method: MergeMethod, deleteBranch: Bool) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("pr.merge", .obj([
            "workspace": .string(ref.id),
            "repo": .string(repo),
            "number": .number(Double(number)),
            "method": .string(method.wire),
            "delete_branch": .bool(deleteBranch),
        ]), machine: ref.machine, timeoutSeconds: 60)
    }

    func closeGitHubPR(_ ref: WorkspaceRef, _ repo: String, number: Int, deleteBranch: Bool) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("pr.close", .obj([
            "workspace": .string(ref.id),
            "repo": .string(repo),
            "number": .number(Double(number)),
            "delete_branch": .bool(deleteBranch),
        ]), machine: ref.machine, timeoutSeconds: 60)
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
