import SwiftUI
import Observation

// MARK: - Types

/// Where the app's data comes from: the scripted store, or the Macs this iPhone paired with.
enum DataMode: String { case demo, live }

enum Route: Hashable {
    case settingsHome
    case workspace(String)
    case task(Int)
    case pr(Int)
    case settings(SettingsPage)
    case connection(Connection)
    case transcript(Int)
    case workspaceSettings(String)
    /// The decisions the agent recorded in a workspace.
    case decisions(String)
    /// What a workspace's repos need to run; `focus` names the values to scroll to.
    case environment(String, focus: [String])
    /// Every PR on a repo, from any author; `repo` is `owner/name`.
    case repoPRs(workspace: String, repo: String)
    /// A GitHub PR no Oasis task opened, by its GitHub number.
    case ghPR(workspace: String, repo: String, number: Int)
    /// A folder in the workspace, relative to the workspace folder ("" = the folder itself).
    case files(workspace: String, path: String)
    /// One file: downloaded from the Mac, then shown in a text view or Quick Look.
    case file(workspace: String, path: String)
    /// Every branch of a repo as a commit graph.
    case commitGraph(workspace: String, repo: String)
    case commit(workspace: String, repo: String, sha: String)
}

/// Everything Oasis signs in to, shown with one row style and one detail page.
enum Connection: Hashable {
    case agent(Provider)
    case github, tailscale
}

enum SettingsPage: String, Hashable {
    case lead, workers, github, notifications, mac, simulate, about, keys
}

enum Appearance: String, CaseIterable { case system = "System", light = "Light", dark = "Dark" }

/// Agent CLIs the daemon can drive on the Mac. Codex and Kimi keep their names in the contract but are turned off for now
/// (daemon/workers.md, "Turned-off vendors"): `active` is what the app offers.
enum Provider: String, CaseIterable, Identifiable {
    case claude, codex, antigravity, kimi
    static let active: [Provider] = [.claude, .antigravity]
    var id: Self { self }
    /// Short name for account-level views (plan limits), where the CLI name adds nothing.
    var shortName: String {
        switch self { case .claude: "Claude"; case .codex: "Codex"; case .antigravity: "Antigravity"; case .kimi: "Kimi" }
    }
    var title: String {
        switch self { case .claude: "Claude Code"; case .codex: "Codex"; case .antigravity: "Antigravity"; case .kimi: "Kimi" }
    }
    /// Iconoir image name. Kimi has no logo in the catalog, so it shows the generic terminal glyph.
    var icon: String { switch self { case .kimi: "terminal"; default: rawValue } }
    var vendor: String {
        switch self { case .claude: "Anthropic"; case .codex: "OpenAI"; case .antigravity: "Google"; case .kimi: "Moonshot AI" }
    }
    /// The vendor name in plan-limit titles.
    var limitVendor: String {
        switch self { case .claude: "Claude"; case .codex: "ChatGPT"; case .antigravity: "Google"; case .kimi: "Kimi" }
    }
    var plan: String {
        switch self { case .claude: "Max plan"; case .codex: "ChatGPT Pro"; case .antigravity: "Google AI Pro"; case .kimi: "Kimi Allegretto" }
    }
    var version: String {
        switch self { case .claude: "2.4.1"; case .codex: "0.61.0"; case .antigravity: "1.2.0"; case .kimi: "1.4.0" }
    }
    /// Models offered in demo mode: ones each CLI really lists. Live mode reads them from `worker_clis`.
    var demoModels: [WorkerModelInfo] {
        switch self {
        case .claude: [WorkerModelInfo(id: "opus", name: "Opus"), WorkerModelInfo(id: "sonnet", name: "Sonnet"), WorkerModelInfo(id: "haiku", name: "Haiku")]
        case .codex: [WorkerModelInfo(id: "gpt-5.6-terra", name: "GPT-5.6-Terra"), WorkerModelInfo(id: "gpt-5.6-luna", name: "GPT-5.6-Luna")]
        case .antigravity: [WorkerModelInfo(id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)"),
                            WorkerModelInfo(id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)")]
        case .kimi: []
        }
    }
}
/// One model a worker CLI can run on; `id` is what its model flag takes.
struct WorkerModelInfo: Equatable, Identifiable {
    let id: String
    var name: String
}
/// One worker CLI as its own status commands report it. Never holds a token.
/// The last 7 days from the Mac's session log (`stats`).
struct WeekStats: Equatable {
    var prsMerged = 0
    var tasksRun = 0
    var workerSeconds = 0
    /// Tasks whose first check ran this week, and how many passed it.
    var checksTotal = 0
    var checksFirstTry = 0

    /// "11.5 h", "42 min"; "0 min" when none.
    var workerTime: String {
        workerSeconds >= 3600 ? String(format: "%.1f h", Double(workerSeconds) / 3600) : "\((workerSeconds + 30) / 60) min"
    }
    /// "78%", or "—" before any check has run.
    var firstTry: String { checksTotal == 0 ? "—" : "\(Int((Double(checksFirstTry) / Double(checksTotal) * 100).rounded()))%" }

    init(prsMerged: Int = 0, tasksRun: Int = 0, workerSeconds: Int = 0, checksTotal: Int = 0, checksFirstTry: Int = 0) {
        self.prsMerged = prsMerged; self.tasksRun = tasksRun; self.workerSeconds = workerSeconds
        self.checksTotal = checksTotal; self.checksFirstTry = checksFirstTry
    }
    init(wire j: JSON) {
        self.init(prsMerged: j["prs_merged"]?.int ?? 0, tasksRun: j["tasks_run"]?.int ?? 0, workerSeconds: j["worker_seconds"]?.int ?? 0,
                  checksTotal: j["checks_total"]?.int ?? 0, checksFirstTry: j["checks_first_try"]?.int ?? 0)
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

struct WorkerCli: Equatable {
    var installed: Bool
    var version: String?
    var signedIn: Bool
    var account: String?
    var plan: String?
    var hint: String?
    /// What the CLI can run on. "Default" (no flag) is always offered besides these.
    var models: [WorkerModelInfo] = []
    var currentModel: String?
    /// The signed-in account's email, and the config folder the Mac runs this CLI with (`worker_homes`).
    var email: String?
    var configDir: String?
}

/// What a worker provider supports (`worker_capabilities`). The app shows a control only when its flag is true.
struct WorkerCaps: Equatable {
    var resume = true, sandbox = true, reasoningEffort = false, modelChoice = true, contextLimit = true, configDir = true, approvals = false
    /// Live runtime controls: `task.steer`, `task.interrupt`, MCP servers; `runtime` names the runtime ("sdk", "acp", …).
    var steer = false, interrupt = false, mcp = false
    var runtime = ""
    init() {}
    init(wire j: JSON) {
        resume = j["resume"]?.bool ?? false; sandbox = j["sandbox"]?.bool ?? false
        reasoningEffort = j["reasoning_effort"]?.bool ?? false; modelChoice = j["model_choice"]?.bool ?? false
        contextLimit = j["context_limit"]?.bool ?? false; configDir = j["config_dir"]?.bool ?? false
        approvals = j["approvals"]?.bool ?? false
        steer = j["steer"]?.bool ?? false; interrupt = j["interrupt"]?.bool ?? false; mcp = j["mcp"]?.bool ?? false
        runtime = j["runtime"]?.string ?? ""
    }
}

enum CompactIdleMode: String, CaseIterable {
    case beforeCacheExpiry = "before_cache_expiry", onReturn = "on_return", never
    var title: String {
        switch self { case .beforeCacheExpiry: "Before the cache expires"; case .onReturn: "When you come back"; case .never: "Never" }
    }
    var note: String {
        switch self {
        case .beforeCacheExpiry: "Summarizes an idle chat just before its prompt cache runs out."
        case .onReturn: "Summarizes an idle chat when your next message arrives."
        case .never: "Idle chats are summarized only when they fill up."
        }
    }
}
enum Pushback: String, CaseIterable { case gentle = "Gentle", balanced = "Balanced", firm = "Firm" }
enum MergeMethod: String, CaseIterable {
    case squash = "Squash", merge = "Merge commit", rebase = "Rebase"
    /// The button in the merge confirmation.
    var action: String { switch self { case .squash: "Squash and merge"; case .merge: "Create a merge commit"; case .rebase: "Rebase and merge" } }
}
enum InboxKind: String, CaseIterable { case question = "Questions", review = "Reviews", stuck = "Stuck", system = "Mac" }

enum Phase: Int, CaseIterable {
    case plan, build, check, pr
    var title: String { ["Plan", "Build", "Check", "PR"][rawValue] }
}

enum TaskStatus: Equatable {
    case queued
    case running(Phase)
    case retrying(attempt: Int)
    case stuck(String)
    /// Auto mode blocked the same action several times; the worker waits for you to allow or deny it.
    case waiting(String)
    /// A usage limit stopped the run; the Mac restarts it at this time (the provider's reset).
    case waitingLimit(Date?)
    case prReady(Int)
    case changesRequested(Int)
    case merged(Int)
    case stopped

    var phase: Phase {
        switch self {
        case .queued: return .plan
        case .running(let p): return p
        case .retrying: return .build
        case .stuck: return .check
        case .waiting, .waitingLimit: return .build
        case .prReady, .changesRequested, .merged: return .pr
        case .stopped: return .build
        }
    }
}

struct Criterion: Identifiable {
    let id = UUID()
    var text: String
    var done: Bool
}

struct Activity: Identifiable {
    let id = UUID()
    var phase: Phase
    var icon: String
    var title: String
    var output: String? = nil
    var isError = false
    /// The worker's own words (an assistant message): the transcript shows `output ?? title` as prose, not a tool row.
    var prose = false
    /// A phase change ("Writing code"): the transcript shows it as a divider, not a step.
    var divider = false
    /// When the log line was written on the Mac.
    var at: Date? = nil
    /// A note sent while the worker ran (`message` with `steer: true`): the transcript marks it "sent while running".
    var steered = false
    /// An outcome the transcript shows as a centred row ("Allowed once", "Stopped by you"), not a step.
    var notice = false
}

/// What a live runtime waits on (`request` on a task): an approval for one command, edit, permission or tool.
struct TaskRequest: Equatable {
    enum Kind: String { case command, edit, permission, tool }
    var id: String
    var kind: Kind
    var title: String
    var reason: String?
    /// The answers the runtime takes: `once`, and maybe `session` and `always`.
    var scopes: [String]
    var askedAt: String?

    var icon: String {
        switch kind { case .command: "terminal"; case .edit: "edit-pencil"; case .permission: "lock"; case .tool: "tools" }
    }
    init(id: String, kind: Kind, title: String, reason: String? = nil, scopes: [String] = ["once"], askedAt: String? = nil) {
        self.id = id; self.kind = kind; self.title = title; self.reason = reason; self.scopes = scopes; self.askedAt = askedAt
    }
    init?(wire j: JSON?) {
        guard let j, let id = j["id"]?.string, let title = j["title"]?.string else { return nil }
        self.init(id: id, kind: Kind(rawValue: j["kind"]?.string ?? "") ?? .tool, title: title, reason: j["reason"]?.string,
                  scopes: (j["scopes"]?.array ?? []).compactMap(\.string), askedAt: j["asked_at"]?.string)
    }

    /// The button for one scope.
    static func scopeTitle(_ scope: String) -> String {
        switch scope { case "session": "Allow for this session"; case "always": "Always allow"; default: "Allow once" }
    }
    /// The transcript row for an answer.
    static func answerTitle(approved: Bool, scope: String?) -> String {
        guard approved else { return "Denied" }
        switch scope { case "session": return "Allowed for the session"; case "always": return "Always allowed"; default: return "Allowed once" }
    }
}

struct WorkerTask: Identifiable {
    let id: Int
    var workspace: String
    var title: String
    var branch: String
    var checkCommand: String
    var status: TaskStatus
    var turn: Int
    var criteria: [Criterion]
    var activity: [Activity]
    /// The agent that runs the worker now. A request for changes can hand the branch to another one.
    var provider: Provider = .claude
    /// The repo the worker's branch lives in. A worker runs in exactly one repo; nil means the workspace's first.
    var repo: String? = nil
    /// The worker is mid-thought: its live line reads "Thinking".
    var thinking = false
    /// The model the worker ran with. Nil = the CLI's default.
    var model: String? = nil
    /// The newest worker log line of any kind (thinking and usage too): how the app tells working from quiet.
    var lastActive: Date? = nil
    /// Worker runs so far ("Worker started" lines). Above 1 means it was resumed or restarted.
    var sessions = 0
    /// When the current run started.
    var sessionStart: Date? = nil
    /// Checkpoints the Mac recorded after each run (`checkpoint` log lines), oldest first.
    var runs: [RunCheckpoint] = []
    /// The task's permission mode (`auto`, `approval-required`, …); nil = `auto`.
    var permission: String? = nil
    /// The approval a live runtime waits on; set while the status is waiting.
    var request: TaskRequest? = nil
}

/// One run's checkpoint: `refs/oasis/task-<N>/run-<M>` on the Mac.
struct RunCheckpoint: Identifiable, Equatable {
    var run: Int
    var at: Date?
    var id: Int { run }
}

struct FileChange: Identifiable {
    let id = UUID()
    var path: String
    var added: Int
    var removed: Int
    var diff: [String]
}

enum PRState {
    case open, merged, closed
    var title: String { switch self { case .open: "Open"; case .merged: "Merged"; case .closed: "Closed" } }
    var color: Color { switch self { case .open: T.success; case .merged: T.merged; case .closed: T.ink3 } }
    var icon: String { switch self { case .open: "git-pull-request"; case .merged: "git-merge"; case .closed: "xmark-circle" } }
}

/// A review comment on one diff line. Comments collect until you send them as one change request.
struct LineComment: Identifiable, Hashable {
    let id = UUID()
    let path: String
    /// Index into the file's `diff` lines.
    let line: Int
    let code: String
    var text: String
}

/// A rendered stand-in for a captured app screen: list rows plus one row the evidence points at.
struct MockScreen: Hashable {
    var title: String
    var rows: [String]
    var mark: Int? = nil
    var good = true
}

/// Proof the worker attached to a PR, so review can start from behaviour instead of the diff.
struct Evidence: Identifiable {
    enum Kind {
        case screenshot(MockScreen)
        case recording(MockScreen, seconds: Int)
        case log(command: String, output: String, passed: Bool)
        /// A real screenshot from the worker (a JPEG preview the Mac made from the PR's image).
        case photo(Data)
    }
    let id = UUID()
    var kind: Kind
    var title: String
    var caption: String
}

/// Links one done-when criterion to the evidence that shows it holds.
struct CriterionProof: Identifiable {
    let id = UUID()
    var criterion: String
    var proof: String
    var met = true
}

struct PullRequest: Identifiable {
    let id: Int
    var workspace: String
    var taskID: Int
    var title: String
    var branch: String
    var summary: String
    var oasisCheck: String
    var actions: String
    var files: [FileChange]
    var state: PRState
    var touchesUI = false
    var evidence: [Evidence] = []
    /// The GitHub number; nil for a local repo with no remote. Labels use `label`, routes use `id`.
    var number: Int? = nil
    var label: String { "#\(number ?? id)" }
    var proofs: [CriterionProof] = []
    /// The repo the PR is open in; nil means the workspace's first.
    var repo: String? = nil
    /// Branch the PR merges into; nil reads as main.
    var base: String? = nil
    var url: URL? = nil
    /// The description the worker wrote for GitHub, Markdown.
    var body: String? = nil
    /// GitHub's checks and review decision, synced every minute.
    var githubChecks: String? = nil
    var review: String? = nil
}

enum ChatKind {
    case user(String)
    case lead(String)
    case status(String)
    case answers([QA])
    case taskReady(task: Int, pr: Int)
    case taskStuck(Int)
    case error(String)
    /// A divider where a new day of conversation starts, labelled from its first message's time.
    case day(Date)
    /// The agent's context was compacted here, after `idleMinutes` without a message and
    /// while the prompt cache was still warm. Older turns survive only as `summary` (Markdown).
    case compacted(turns: Int, idleMinutes: Int, summary: String)
    /// Back-to-back tool calls the agent itself made (reads, commands, lookups), as one row that opens to each call and its result.
    case tools([ToolStep])
    /// A live card for one worker; it reads the task, so it updates in place.
    case worker(Int)
    /// A state-changing tool call the agent made: merging a PR, messaging a worker, a handoff.
    /// One row per call; `detail` is the call and its result, shown when the row is opened.
    case action(icon: String, title: String, detail: String?)
    /// A plan the agent proposed; its versions live in `AppStore.plans`.
    case planned(id: String)
    /// What the memory card left behind: the saved note, or a quiet row when it was discarded.
    case memory(saved: Bool, note: String)
    /// The agent needs values from the environment; opens the Environment page at them.
    case envRequest(names: [String], note: String)
}

/// One tool call in a `.tools` row: a verb ("Ran", "Read"), what it acted on, and the first lines of its result.
struct ToolStep: Hashable, ExpressibleByStringLiteral {
    var verb: String
    var target: String
    var result: String? = nil
    var failed = false

    init(verb: String, target: String, result: String? = nil, failed: Bool = false) {
        self.verb = verb; self.target = target; self.result = result; self.failed = failed
    }

    /// Demo rows: "Read X" keeps its verb; anything else reads as a command.
    init(stringLiteral s: String) {
        let parts = s.split(separator: " ", maxSplits: 1).map(String.init)
        if parts.count == 2, ["Read", "Searched", "Fetched", "Listed"].contains(parts[0]) { self.init(verb: parts[0], target: parts[1]) }
        else { self.init(verb: "Ran", target: s) }
    }
}

struct ChatItem: Identifiable {
    var id = UUID()
    var kind: ChatKind
    /// Clock time, hidden off the trailing edge until you drag the chat sideways.
    var time: String? = nil
    /// Sent while the Mac was out of reach; it waits on this iPhone until the link is back.
    var queued = false
    var attachments: [Attachment] = []
}

struct Workspace: Identifiable {
    let id: String
    var name: String
    var repo: String
    var isNew = false
    var chat: [ChatItem]
    var leadBusy = false
    /// Every repo cloned under the workspace folder; the agent runs at the folder, a worker in one repo.
    var repos: [String] = []
    var agentModel: LeadModel = .deepseekFlash
    var workerProvider: Provider = .claude
    /// The model each worker CLI runs on by default in this workspace. No entry = the CLI's own default.
    var workerModels: [Provider: String] = [:]
    /// Tokens the lead may fill before it compacts; nil means the model's full window.
    var contextLimit: Int? = nil
    /// A note the agent proposed for memory. It sits above the composer until you save or discard it.
    var pendingMemory: MemoryProposal?
    /// True while the lead's reply streams in as the last chat row.
    var streaming = false
    /// A question the agent is waiting on. It takes the composer's place until you answer;
    /// only your answer stays in the chat.
    var pendingAsk: PendingAsk?
    /// Hidden from the sidebar and inbox; its folder and session stay on the Mac.
    var archived = false
    /// The machine whose daemon owns the folder, workers and session.
    var machine = AppStore.home
    /// The command Oasis runs to check a worker's branch, per repo; a repo without one uses the task's.
    var checks: [String: String] = [:]
    /// Notes the agent reads at the start of every session in this workspace.
    var memory: [String] = []
    /// What the agent recorded as decided, oldest first. Only you retire or restore one.
    var decisions: [Decision] = []

    /// Each repo's folder relative to the workspace folder, by repo id. Missing = the repo's name.
    var repoDirs: [String: String] = [:]
    func dir(of repo: String) -> String { repoDirs[repo] ?? repo.repoName }

    /// Every repo in the workspace, in folder order. A single-repo workspace lists just `repo`.
    var allRepos: [String] { repos.isEmpty ? [repo] : repos }
    var isMultiRepo: Bool { allRepos.count > 1 }
    /// The folder on the Mac that holds the repos; the agent runs here.
    var folder: String { "~/Oasis/\(id)" }
}

extension String {
    /// `you/btw-erp` → `btw-erp`.
    var repoName: String { split(separator: "/").last.map(String.init) ?? self }
}

/// A decision the agent recorded with `oasis.record_decision`, with its latest status.
struct Decision: Identifiable, Equatable {
    let id: String
    var title: String
    var decision: String
    var why: String
    var rejected: [String] = []
    var date: Date?
    var retired = false
    /// The latest note on a retire or restore.
    var note: String?
    /// The log seq of the message it came from.
    var sourceSeq: Int?
    /// What you wrote in that message, quoted; nil when the message left the app's window.
    var source: String?
}

/// An `oasis.propose_memory` call the agent is waiting on.
struct MemoryProposal: Equatable {
    let id: String
    var note: String
    var reason: String
}

/// One question in an `oasis.ask_user` call.
struct AskQuestion: Hashable {
    var text: String
    var options: [String]
}

/// An `oasis.ask_user` call the agent is waiting on: one to three questions, paged in the
/// composer's place and sent together after the last.
struct PendingAsk {
    let id: String
    var questions: [AskQuestion]
    /// Set when a worker escalates an action auto mode kept blocking; the card asks Allow once or Deny.
    var approval: Approval?

    init(id: String, questions: [AskQuestion], approval: Approval? = nil) {
        precondition((1...3).contains(questions.count), "oasis.ask_user takes one to three questions")
        self.id = id
        self.questions = questions
        self.approval = approval
    }

    init(id: String, question: String, options: [String]) {
        self.init(id: id, questions: [AskQuestion(text: question, options: options)])
    }

    /// The `picks` key for question `i`. The first question uses the ask id itself.
    func key(_ i: Int) -> String { i == 0 ? id : "\(id).\(i)" }
}

/// An action a worker's auto mode blocked. The worker retried safer ways first; only after
/// `attempts` blocks does it reach you. Allow once runs exactly this command; Deny sends your note.
struct Approval {
    let task: Int
    /// The command or tool call the worker wants to run.
    let action: String
    /// Why the classifier blocked it.
    let reason: String
    /// What the worker tried before asking, newest last.
    let tried: [String]
    var attempts: Int { tried.count }
}

struct InboxItem: Identifiable {
    let id: String
    var kind: InboxKind
    var age: String
    var workspace: String
    var title: String
    var detail: String
    var icon: String
    var tint: Color
    var route: Route?
}

/// One answered lead question, echoed back into the chat as a pair.
struct QA: Hashable {
    var question: String
    var answer: String
}

// MARK: - Store

@MainActor
@Observable
final class AppStore {
    var onboarded = false
    var openNewWorkspace = false

    // Data source. Demo runs the scripted store below; live shows what the connected Macs send (`Sources/Live`).
    var mode: DataMode = .demo
    /// Uploads under way or failed, by attachment id (Attachments.swift).
    var uploads: [String: UploadState] = [:]
    var live: LiveSync?
    /// What the Mac last sent for the Repos tab (live mode).
    let repoHub = RepoHub()
    /// Folders, file downloads and commit graphs the Mac sent (Files.swift, CommitGraph.swift).
    let fileHub = FileHub()
    let graphHub = GraphHub()
    /// Link and last sync per machine, written by `LiveSync`.
    var liveLinks: [String: LinkState] = [:]
    var liveSynced: [String: Date] = [:]
    var livePlanLimits: [PlanLimits] = []

    /// Pull to refresh and coming to the front: the Mac re-reads what must stay current. Demo just waits a moment.
    func refreshLive() async {
        guard mode == .live, let live else { try? await Task.sleep(for: .milliseconds(700)); return }
        await live.refresh()
        repoHub.reloadWatched()
    }
    /// True while `LiveSync` writes a daemon setting into the properties below, so it is not sent back.
    var applyingRemote = false

    // Profile.
    /// What the user is called: the Mac's `user_name` when live (empty until set), a demo name otherwise.
    var name: String {
        get { mode == .live ? userName : demoName }
        set { if mode == .live { userName = newValue.trimmingCharacters(in: .whitespacesAndNewlines) } else { demoName = newValue } }
    }
    var demoName = "Hiten"
    var userName = "" {
        didSet { if mode == .live, !applyingRemote, oldValue != userName { sendSetting(["user_name": .string(userName)]) } }
    }
    /// Demo handle; live mode uses `githubLogin`.
    var github = "hiten-k"
    /// The `gh` login the daemon reports; nil until it does.
    var githubLogin: String?
    /// The handle to show, without "@"; nil hides the row.
    var githubHandle: String? {
        let h = mode == .live ? githubLogin : github
        return h?.isEmpty == false ? h : nil
    }

    // Settings.
    var appearance: Appearance = .system
    var haptics = true
    var pushback: Pushback = .balanced {
        didSet { if mode == .live, !applyingRemote, oldValue != pushback { sendSetting(["pushback": .string(pushback.wire)]) } }
    }
    /// Compaction. Percent of the context limit at which old tool output is pruned, then at which the older
    /// half is summarized; the last `compactKeep` user turns stay verbatim. `compactModel` is "provider/model", "" = the agent's own.
    var compactPrune = 50 {
        didSet { if mode == .live, !applyingRemote, oldValue != compactPrune { sendSetting(["compact_prune_ratio": .number(Double(compactPrune) / 100)]) } }
    }
    var compactSummary = 80 {
        didSet { if mode == .live, !applyingRemote, oldValue != compactSummary { sendSetting(["compact_summary_ratio": .number(Double(compactSummary) / 100)]) } }
    }
    var compactKeep = 10 {
        didSet { if mode == .live, !applyingRemote, oldValue != compactKeep { sendSetting(["compact_keep_turns": .number(Double(compactKeep))]) } }
    }
    /// Idle compaction: skip chats under this many context tokens; `compactIdleMode` picks when it runs.
    var compactIdleMin = 60_000 {
        didSet { if mode == .live, !applyingRemote, oldValue != compactIdleMin { sendSetting(["compact_idle_min_tokens": .number(Double(compactIdleMin))]) } }
    }
    var compactIdleMode: CompactIdleMode = .beforeCacheExpiry {
        didSet { if mode == .live, !applyingRemote, oldValue != compactIdleMode { sendSetting(["compact_idle_mode": .string(compactIdleMode.rawValue)]) } }
    }
    /// "provider/model" the lead uses while its own model is at a usage limit; "" = wait for the reset.
    var leadFallbackModel = "" {
        didSet { if mode == .live, !applyingRemote, oldValue != leadFallbackModel { sendSetting(["lead_fallback_model": leadFallbackModel.isEmpty ? .null : .string(leadFallbackModel)]) } }
    }
    var compactModel = "" {
        didSet { if mode == .live, !applyingRemote, oldValue != compactModel { sendSetting(["compact_model": compactModel.isEmpty ? .null : .string(compactModel)]) } }
    }
    /// Workers keep docs/decisions.md in sync in their PRs.
    var decisionsExport = false {
        didSet { if mode == .live, !applyingRemote, oldValue != decisionsExport { sendSetting(["decisions_export": .bool(decisionsExport)]) } }
    }
    var mergeMethod: MergeMethod = .squash {
        didSet { if mode == .live, !applyingRemote, oldValue != mergeMethod { sendSetting(["merge_method": .string(mergeMethod.wire)]) } }
    }
    var deleteBranch = true {
        didSet { if mode == .live, !applyingRemote, oldValue != deleteBranch { sendSetting(["delete_branch": .bool(deleteBranch)]) } }
    }
    /// After a merge, workers rebase the workspace's other open PRs in that repo on the new main and re-run their checks.
    var autoRebase = true {
        didSet { if mode == .live, !applyingRemote, oldValue != autoRebase { sendSetting(["auto_rebase": .bool(autoRebase)]) } }
    }
    var workspaces: [Workspace] = []
    var tasks: [WorkerTask] = []
    var prs: [PullRequest] = []
    var toast: String?
    /** The toast reports a failure: a warning icon, not a check. */
    var toastIsError = false
    var dismissedInbox: Set<String> = []

    // Simulated conditions, switched from the Mac tab.
    var link: LinkState = .live {
        didSet {
            guard mode == .demo else { return }
            if oldValue == .live, link != .live { lastSynced = .now.addingTimeInterval(-3 * 60) }
            if link == .live, oldValue != .live { lastSynced = .now; sendQueued() }
        }
    }
    /// Answers, approvals, notes and change requests written while their machine was out of reach.
    var waitingActions: [(machine: String, run: (AppStore) -> Void)] = []
    /// When the cached snapshot was last brought up to date.
    var lastSynced: Date = .now
    /// True while the first Mac cannot be reached, for any reason.
    var macOffline: Bool { link != .live }
    var claudeSignedOut = false
    /// Connected machines, first one first.
    var machines: [Machine] = []
    /// The machine Home shows, chosen in the header pane. App-side only; kept across launches.
    var selectedMachineRaw: String = UserDefaults.standard.string(forKey: "selectedMachine") ?? "" {
        didSet { UserDefaults.standard.set(selectedMachineRaw, forKey: "selectedMachine") }
    }
    /// Demo links to machines other than the first, whose link is `link`.
    var otherLinks: [String: LinkState] = [:] {
        didSet { if mode == .demo, otherLinks.contains(where: { $0.value == .live && oldValue[$0.key] != .live }) { sendQueued() } }
    }
    var leadModel: LeadModel = .deepseekFlash {
        didSet { if mode == .live, !applyingRemote, oldValue != leadModel { sendSetting(leadModel.fields) } }
    }
    /// The lead's spend and tokens, from the daemon's `usage` summary.
    var liveUsage: UsageSummary?
    /// API key status per provider id. Only status lives here, never a key.
    var apiKeys: [String: APIKeyStatus] = [:]
    /// Each workspace's environment: names and status only, never a value.
    var envs: [String: WorkspaceEnv] = [:]
    /// A message the Mac refused as a secret, waiting in memory for your choice.
    var secretPaste: SecretPaste?
    /// Text handed back to a workspace's composer ("Edit message").
    var restoredDraft: (workspace: String, text: String)?
    /// The lead's providers and models with real context windows, from the daemon's `lead_catalog`.
    var leadCatalog: [LeadProvider] = LeadProvider.demo { didSet { LeadProvider.all = leadCatalog } }
    /// The settings' `context_limit`: what a workspace with no limit of its own compacts at. Nil = the model's window.
    var defaultContextLimit: Int? = nil
    /// The settings' `worker_models`: the Mac-wide default model per CLI. A workspace's own choice wins; absent = the CLI's own default.
    var macWorkerModels: [Provider: String] = [.claude: "sonnet"] {
        didSet {
            guard mode == .live, !applyingRemote, oldValue != macWorkerModels else { return }
            var models: [String: JSON] = [:]
            for p in Provider.allCases where oldValue[p] != macWorkerModels[p] { models[p.wire] = macWorkerModels[p].map { JSON.string($0) } ?? JSON.null }
            sendSetting(["worker_models": .object(models)])
        }
    }
    /// The folder on the Mac that holds every workspace folder.
    var oasisRoot = "~/Oasis"
    var workerProvider: Provider = .claude {
        didSet { if mode == .live, !applyingRemote, oldValue != workerProvider { sendSetting(["worker_provider": .string(workerProvider.wire)]) } }
    }
    /// Demo switches; live mode reads the Mac (`githubLogin`, the tailnet it reports).
    var demoGithubConnected = true
    var demoTailscaleConnected = true
    var githubConnected: Bool { mode == .live ? githubLogin != nil : demoGithubConnected }
    var tailscaleConnected: Bool { mode == .live ? macTailnet != nil : demoTailscaleConnected }
    /// From the first Mac's snapshot (live): when its daemon started, its tailnet domain and Oasis version.
    var macStartedAt: Date?
    var macTailnet: String?
    var macVersion: String?
    /// The last 7 days (`stats`); nil until the Mac sends them.
    var weekStats: WeekStats?
    /// git, gh, xcodebuild and Tailscale on the first Mac (`tools`). Demo seeds realistic ones.
    var macTools: [MacTool] = []
    /// Distinct repos across every workspace.
    var repoCount: Int { Set(workspaces.flatMap { $0.repos.isEmpty ? ($0.repo == "local" ? [] : [$0.repo]) : $0.repos }).count }
    var connectedProviders: Set<Provider> = [.claude, .antigravity]

    func isConnected(_ c: Connection) -> Bool {
        switch c {
        case .agent(let p): return isConnected(p)
        case .github: return githubConnected
        case .tailscale: return tailscaleConnected
        }
    }

    func setConnected(_ c: Connection, _ on: Bool) {
        switch c {
        case .agent(let p): if on { connectedProviders.insert(p) } else { connectedProviders.remove(p) }
        case .github: demoGithubConnected = on
        case .tailscale: demoTailscaleConnected = on
        }
    }

    func isConnected(_ p: Provider) -> Bool {
        if mode == .live { return workerClis[p].map { $0.installed && $0.signedIn } ?? false }
        return connectedProviders.contains(p) && !(p == .claude && claudeSignedOut)
    }
    /// Each worker CLI as the Mac reads it (`worker_clis`). Empty in demo.
    var workerClis: [Provider: WorkerCli] = [:]
    /// Per-provider flags from the Mac. Demo: every control shown.
    var workerCaps: [Provider: WorkerCaps] = [:]
    func caps(_ p: Provider) -> WorkerCaps {
        if let c = workerCaps[p] { return c }
        // Demo: Claude runs on the SDK runtime, which has approvals, steering and interrupt.
        var c = WorkerCaps()
        if mode == .demo && p == .claude { c.approvals = true; c.steer = true; c.interrupt = true; c.runtime = "sdk" }
        return c
    }
    /// The worker CLIs a picker lists: the ones turned on.
    var listedProviders: [Provider] { Provider.active }
    /// Sets (or with "" clears) the config folder a worker CLI runs with.
    func setWorkerHome(_ p: Provider, _ dir: String) {
        guard mode == .live else { return }
        sendSetting(["worker_homes": .object([p.wire: dir.isEmpty ? .null : .string(dir)])])
    }
    /// The account and plan line for a worker CLI: the CLI's own report when live, the demo plan otherwise.
    func planLabel(_ p: Provider) -> String? {
        guard mode == .live else { return isConnected(p) ? p.plan : nil }
        guard let w = workerClis[p], w.signedIn else { return nil }
        // The signed-in email says which login a worker uses; "Claude account" alone does not.
        let line = [w.email ?? w.account, w.plan].compactMap { $0 }.joined(separator: " · ")
        return line.isEmpty ? nil : line
    }
    /// Why a worker CLI cannot run yet.
    func workerTag(_ p: Provider) -> String {
        guard mode == .live, let w = workerClis[p] else { return "Connect in Profile" }
        return w.installed ? "Sign in on the Mac" : "Not installed"
    }
    func versionLabel(_ p: Provider) -> String? { mode == .live ? workerClis[p]?.version : p.version }
    /// The models a worker CLI offers: the Mac's list when live, plausible demo ones otherwise.
    func workerModelList(_ p: Provider) -> [WorkerModelInfo] { mode == .live ? workerClis[p]?.models ?? [] : p.demoModels }
    /// A model's display name; nil or empty is "CLI default".
    func workerModelName(_ p: Provider, _ id: String?) -> String {
        guard let id, !id.isEmpty else { return "CLI default" }
        return workerModelList(p).first { $0.id == id }?.name ?? id
    }
    var nearLimit = false
    var mergeConflict = false
    var maxWorkers = 3 {
        didSet { if mode == .live, !applyingRemote, oldValue != maxWorkers { sendSetting(["max_workers": .number(Double(maxWorkers))]) } }
    }
    /// Keep the Mac from idle-sleeping (daemon `keep_awake`, `keep_awake_on_battery`), what the Mac says about it, and its readiness checks.
    var keepAwake: KeepAwakeMode = .whileWorking {
        didSet { if mode == .live, !applyingRemote, oldValue != keepAwake { sendSetting(["keep_awake": .string(keepAwake.rawValue)]) } }
    }
    var keepAwakeOnBattery = false {
        didSet { if mode == .live, !applyingRemote, oldValue != keepAwakeOnBattery { sendSetting(["keep_awake_on_battery": .bool(keepAwakeOnBattery)]) } }
    }
    var keepAwakeState: KeepAwakeState?
    var readiness: [ReadinessCheck] = []
    /// False while the Mac runs as a machine manager only (snapshot `machine.agents`): no chat, plans, tasks or inbox.
    /// Demo matches today's product, so it is off there too.
    var agentsOn = false
    /// Push from the Mac (daemon `settings.push`): an APNs key is set up, the toggle is on, and the Mac uses sandbox APNs.
    var pushConfigured = false
    var pushEnabled = false
    var pushSandbox = false
    /// A tapped notification's route (`pr:3`), until the shell opens it.
    var deepLink: String?
    /// The screen to push after a notification tap, for the root screen that matches.
    var pendingPush: PendingPush?

    let leadContext = (used: 128_000, messages: 113_400, tools: 9_100, system: 5_500)
    /// Picks for pending asks, by ask id.
    var picks: [String: Int] = [:]
    /// True once the agent has pushed back on dropping Fulcrum's 90 s fallback.
    var fulcrumPushedBack = false
    /// Plans by id, with every version.
    var plans: [String: Plan] = [:]
    var startedPlans: Set<String> = []
    /// True while the Cadence run-through plays, so it cannot start twice.
    var demoPlaying = false

    private var toastTask: Task<Void, Never>?
    private var nextPR = 53

    init() {
        // Live data is the only source. The scripted demo runs only when launched with `-mode demo` (screenshots, the simulator).
        let ud = UserDefaults.standard
        let sync = LiveSync(store: self)
        if Self.demoAllowed {
            reset()
        } else {
            live = sync
            mode = .live
            leadCatalog = []
            if sync.hasPairedMachines {
                onboarded = true
                sync.start()
            }
        }
        // `-connectHost 127.0.0.1` (or ws://127.0.0.1:7878) connects at launch and switches to live data: a simulator on the
        // Mac that runs the daemon, without typing the name into the connect sheet.
        if let host = ud.string(forKey: "connectHost") {
            onboarded = true
            Task { @MainActor in
                do {
                    _ = try await ensureLive().connect(name: host)
                    enterLive()
                } catch {
                    flash("Connecting failed: \(error.localizedDescription)")
                }
            }
        }
        // Screenshot jumps: `-start home|inbox|settings|profile|workspace:<id>` skips onboarding.
        if let start = UserDefaults.standard.string(forKey: "start"), !OnboardingView.Step.names.contains(start) {
            onboarded = true
        }
        guard mode == .demo else { return }
        // `-link reconnecting|unavailable|offline` opens with the Mac out of reach.
        if let raw = UserDefaults.standard.string(forKey: "link"), let state = LinkState(rawValue: raw) { link = state }
        // `-linkBackAfter N` brings the link back after N seconds, to watch queued messages send.
        let back = UserDefaults.standard.double(forKey: "linkBackAfter")
        if back > 0 { Task { try? await Task.sleep(for: .seconds(back)); link = .live } }
    }

    static let modeKey = "oasis.mode"
    /// True only when this launch passed `-mode demo`. Without it the app never shows scripted data.
    static let demoAllowed = UserDefaults.standard.string(forKey: "mode") == "demo"

    // MARK: Data source

    func ensureLive() -> LiveSync {
        if let live { return live }
        let l = LiveSync(store: self)
        live = l
        return l
    }

    /// Switches to the connected Macs' data. The scripted workspaces leave; the cache fills the screens until the link is up.
    func enterLive() {
        let sync = ensureLive()
        guard sync.hasPairedMachines else { return }
        waitingActions = []; demoPlaying = false; dismissedInbox = []
        workspaces = []; tasks = []; prs = []; plans = [:]; startedPlans = []; picks = [:]; machines = []; otherLinks = [:]; apiKeys = [:]; envs = [:]; secretPaste = nil; liveUsage = nil; leadCatalog = LeadProvider.demo
        mode = .live
        UserDefaults.standard.set("live", forKey: Self.modeKey)
        sync.start()
    }

    /// No Mac left on this iPhone: empty live state, back to onboarding (or the demo when launched with `-mode demo`).
    func leaveLive() {
        if Self.demoAllowed { enterDemo(); return }
        live?.stop()
        waitingActions = []; dismissedInbox = []
        workspaces = []; tasks = []; prs = []; plans = [:]; startedPlans = []; picks = [:]; machines = []; otherLinks = [:]; apiKeys = [:]; envs = [:]; secretPaste = nil; liveUsage = nil; leadCatalog = []
        liveLinks = [:]; liveSynced = [:]; livePlanLimits = []; workerClis = [:]; workerCaps = [:]; githubLogin = nil; LiveActivities.shared.endAll()
        weekStats = nil; macTools = []; macStartedAt = nil; macTailnet = nil; macVersion = nil; readiness = []; keepAwakeState = nil
        applyingRemote = true; userName = ""; applyingRemote = false
        link = .live
    }

    /// Back to the scripted store. Connected Macs stay on this iPhone.
    func enterDemo() {
        live?.stop()
        mode = .demo
        UserDefaults.standard.set("demo", forKey: Self.modeKey)
        liveLinks = [:]; liveSynced = [:]; livePlanLimits = []; workerClis = [:]; workerCaps = [:]; githubLogin = nil; LiveActivities.shared.endAll()
        weekStats = nil; macTools = []; macStartedAt = nil; macTailnet = nil; macVersion = nil; readiness = []; keepAwakeState = nil
        link = .live
        reset()
    }

    private func sendSetting(_ args: [String: JSON]) {
        guard let live, let m = machines.first?.id else { return }
        live.command("settings.update", .object(args), machine: m, label: "Changing this setting")
    }

    func reset() {
        waitingActions = []
        demoPlaying = false
        dismissedInbox = []; nextPR = 53; fulcrumPushedBack = false
        workspaces = [
            Workspace(id: "fulcrum", name: "Fulcrum", repo: "you/fulcrum", chat: [
                ChatItem(kind: .user("The active set screen needs a rest timer. Start it when I log a set, and buzz when it ends.")),
                ChatItem(kind: .lead("Two things before I plan this."))
            ], pendingAsk: Self.fulcrumAsk),
            Workspace(id: "pebble", name: "Pebble", repo: "you/pebble", chat: [
                ChatItem(kind: .user("The second onboarding screen says \"recieve\". Fix the copy everywhere.")),
                ChatItem(kind: .lead("Small and clear, so no questions. I started one worker on it.")),
                ChatItem(kind: .worker(31)),
                ChatItem(kind: .envRequest(names: ["JWT_SECRET"], note: "The backend tests sign login tokens. I need a JWT secret to run them.")),
                ChatItem(kind: .lead("Task 31 needs a command that auto mode keeps blocking, so it is asking you."))
            ], pendingAsk: Self.pebbleApproval),
            Workspace(id: "btw", name: "BTW ERP", repo: "you/btw-erp", chat: [
                ChatItem(kind: .user("Invoice totals are off by a rupee when GST is 18%. Fix the rounding.")),
                ChatItem(kind: .lead("This touches two repos: the rounding lives in `btw-erp`, and the invoice PDF in `btw-design-system` prints the total with its own formatter. I started one worker in each.")),
                ChatItem(kind: .worker(8)),
                ChatItem(kind: .taskStuck(7))
            ], repos: ["you/btw-erp", "you/btw-design-system", "you/btw-parsing-engine"],
                      pendingMemory: MemoryProposal(id: "btw-m1", note: "Invoice totals round per line to the paisa, then sum. Never round the grand total.",
                                                    reason: "You corrected the rounding twice this week."))
        ]
        tasks = [
            WorkerTask(id: 12, workspace: "fulcrum", title: "Keep set order after edits", branch: "task/12-set-order",
                       checkCommand: "pytest -q", status: .prReady(52), turn: 14,
                       criteria: [Criterion(text: "Editing a set keeps its place", done: true),
                                  Criterion(text: "Old sessions load in the same order", done: true)],
                       activity: [Activity(phase: .plan, icon: "page", title: "Read 5 files"),
                                  Activity(phase: .build, icon: "edit-pencil", title: "Edited sets/models.py +18 −4"),
                                  Activity(phase: .check, icon: "check-circle", title: "pytest -q · 31 passed", output: "31 passed in 4.21s")]),
            WorkerTask(id: 31, workspace: "pebble", title: "Onboarding copy fix", branch: "task/31-onboarding-copy",
                       checkCommand: "xcodebuild test", status: .waiting("brew install swiftgen"), turn: 9,
                       criteria: [Criterion(text: "No \"recieve\" left in the app", done: true),
                                  Criterion(text: "Snapshot tests updated", done: false)],
                       activity: [Activity(phase: .plan, icon: "search", title: "Searched 3 matches"),
                                  Activity(phase: .build, icon: "edit-pencil", title: "Edited Onboarding.strings"),
                                  Activity(phase: .build, icon: "shield-xmark", title: "Auto mode blocked brew install swiftgen", isError: true),
                                  Activity(phase: .build, icon: "shield-xmark", title: "Auto mode blocked mint install SwiftGen/SwiftGen", isError: true),
                                  Activity(phase: .build, icon: "shield-question", title: "Asked you to allow brew install swiftgen")]),
            WorkerTask(id: 8, workspace: "btw", title: "Invoice PDF prints the stored total", branch: "task/8-pdf-total",
                       checkCommand: "npm test -- invoice", status: .waiting("npm test -- invoice"), turn: 6,
                       criteria: [Criterion(text: "PDF total equals the invoice's stored total", done: false)],
                       activity: [Activity(phase: .plan, icon: "search", title: "Read invoice-pdf.html and 2 more"),
                                  Activity(phase: .build, icon: "edit-pencil", title: "Editing components/invoice-total.js"),
                                  Activity(phase: .build, icon: "shield-question", title: "Asked: npm test -- invoice")],
                       repo: "you/btw-design-system", permission: "approval-required",
                       request: TaskRequest(id: "req-8-1", kind: .command, title: "npm test -- invoice",
                                            reason: "Runs the invoice tests in btw-design-system.", scopes: ["once", "session", "always"], askedAt: "2026-11-25T09:41:00Z")),
            WorkerTask(id: 7, workspace: "btw", title: "GST rounding on invoices", branch: "task/7-gst-rounding",
                       checkCommand: "pytest tests/test_invoice_totals.py", status: .stuck("The check failed 3 times. test_invoice_totals expects 1180.00 and gets 1179.99."), turn: 22,
                       criteria: [Criterion(text: "Totals match Tally to the paisa", done: false)],
                       activity: [Activity(phase: .build, icon: "edit-pencil", title: "Edited billing/totals.py +9 −3"),
                                  Activity(phase: .check, icon: "xmark-circle", title: "Check failed (3 of 3)",
                                           output: "FAILED tests/test_invoice_totals.py::test_18_percent\nassert Decimal('1179.99') == Decimal('1180.00')", isError: true)]),
            WorkerTask(id: 11, workspace: "fulcrum", title: "Plate math for kg and lb", branch: "task/11-plate-math",
                       checkCommand: "pytest -q", status: .merged(51), turn: 9,
                       criteria: [Criterion(text: "Plates add up to the target in kg and lb", done: true),
                                  Criterion(text: "Odd targets round down to the nearest plate", done: true)],
                       activity: [Activity(phase: .plan, icon: "page", title: "Read 4 files"),
                                  Activity(phase: .build, icon: "edit-pencil", title: "Edited plates/math.py +41 −6"),
                                  Activity(phase: .check, icon: "check-circle", title: "pytest -q · 28 passed", output: "28 passed in 3.02s"),
                                  Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #51")]),
            WorkerTask(id: 10, workspace: "fulcrum", title: "Weekly review crash on an empty week", branch: "task/10-empty-week",
                       checkCommand: "pytest -q", status: .merged(50), turn: 7,
                       criteria: [Criterion(text: "An empty week shows zero volume, not a crash", done: true)],
                       activity: [Activity(phase: .plan, icon: "search", title: "Searched 2 matches for weekly_volume"),
                                  Activity(phase: .build, icon: "edit-pencil", title: "Edited review/weekly.py +7 −2"),
                                  Activity(phase: .check, icon: "xmark-circle", title: "pytest -q · 1 failed", output: "FAILED tests/test_weekly.py::test_empty_week\nZeroDivisionError: division by zero", isError: true),
                                  Activity(phase: .build, icon: "edit-pencil", title: "Edited review/weekly.py +2 −1"),
                                  Activity(phase: .check, icon: "check-circle", title: "pytest -q · 25 passed", output: "25 passed in 2.71s"),
                                  Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #50")])
        ]
        // Demo workers ran on a model their CLI really lists.
        for i in tasks.indices where tasks[i].provider == .claude { tasks[i].model = tasks[i].id % 2 == 0 ? "sonnet" : "opus" }
        prs = [
            PullRequest(id: 52, workspace: "fulcrum", taskID: 12, title: "Keep set order after edits", branch: "task/12-set-order",
                        summary: "Editing a set's weight no longer moves it to the end. Sets now sort by a stored position, and old sessions get positions from their timestamps on first load.",
                        oasisCheck: "31/31 passed", actions: "2/2 green",
                        files: [FileChange(path: "sets/models.py", added: 18, removed: 4,
                                           diff: ["-    ordering = [\"logged_at\"]", "+    ordering = [\"position\", \"logged_at\"]", "+    position = models.PositiveIntegerField(default=0)"]),
                                FileChange(path: "sets/migrations/0014_position.py", added: 22, removed: 0,
                                           diff: ["+def backfill(apps, schema_editor):", "+    for i, s in enumerate(Set.objects.order_by(\"logged_at\")):", "+        s.position = i"]),
                                FileChange(path: "tests/test_set_order.py", added: 6, removed: 8,
                                           diff: ["-    assert sets[-1].id == edited.id", "+    assert sets[1].id == edited.id"])],
                        state: .open, touchesUI: true,
                        evidence: [
                            Evidence(kind: .screenshot(MockScreen(title: "Push day", rows: ["Bench press · 80 kg × 5", "Bench press · 82.5 kg × 5", "Incline DB · 30 kg × 8", "Bench press · 85 kg × 3"], mark: 3, good: false)), title: "Before", caption: "Set 2 jumps to the end after its weight changes"),
                            Evidence(kind: .screenshot(MockScreen(title: "Push day", rows: ["Bench press · 80 kg × 5", "Bench press · 85 kg × 3", "Bench press · 82.5 kg × 5", "Incline DB · 30 kg × 8"], mark: 1)), title: "After", caption: "Set 2 keeps its place after the edit"),
                            Evidence(kind: .recording(MockScreen(title: "Push day", rows: ["Bench press · 80 kg × 5", "Bench press · 85 kg × 3", "Bench press · 82.5 kg × 5", "Incline DB · 30 kg × 8"], mark: 1), seconds: 14), title: "Edit a set, order holds", caption: "Logs 3 sets, edits set 2 to 85 kg, reopens the session"),
                            Evidence(kind: .log(command: "pytest tests/test_set_order.py -q", output: "test_edit_keeps_position PASSED\ntest_backfill_from_logged_at PASSED\ntest_new_set_goes_last PASSED\n3 passed in 0.42s", passed: true),
                                     title: "Focused tests", caption: "Run by Oasis on the Mac"),
                        ],
                        proofs: [CriterionProof(criterion: "Editing a set keeps its place", proof: "Recording · After screenshot"),
                                 CriterionProof(criterion: "Old sessions load in the same order", proof: "test_backfill_from_logged_at")]),
            PullRequest(id: 51, workspace: "fulcrum", taskID: 11, title: "Plate math for kg and lb", branch: "task/11-plate-math",
                        summary: "Plate breakdown now works in both units.", oasisCheck: "28/28 passed", actions: "2/2 green",
                        files: [], state: .merged, touchesUI: true)
        ]
        tasks.append(WorkerTask(id: 6, workspace: "btw", title: "Parse IndiaMART lead quantities", branch: "task/6-lead-qty", checkCommand: "pytest tests/test_extract.py",
                                status: .merged(48), turn: 11, criteria: [Criterion(text: "Quantities with units parse to numbers", done: true)],
                                activity: [Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #48")], repo: "you/btw-parsing-engine"))
        prs.append(PullRequest(id: 48, workspace: "btw", taskID: 6, title: "Parse IndiaMART lead quantities", branch: "task/6-lead-qty", summary: "",
                               oasisCheck: "64/64 passed", actions: "1/1 green", files: [], state: .merged, repo: "you/btw-parsing-engine"))
        picks = [:]; startedPlans = []; plans = [:]
        apiKeys = APIKeyStatus.demo()
        envs = WorkspaceEnv.demo()
        seedCadence()
        machines = [Machine(id: Self.home, model: "Mac mini", icon: "sf.macmini", address: "100.84.12.7", paired: "Connected Nov 21", version: "0.1.0"),
                    Machine(id: "macbook-pro", model: "MacBook Pro", icon: "sf.laptopcomputer", address: "100.77.30.5", paired: "Connected Nov 21", version: "0.1.0")]
        otherLinks = ["macbook-pro": .unavailable]
        macTools = [MacTool(name: "git", installed: true, version: "2.47.1"), MacTool(name: "gh", installed: true, version: "2.63.0"),
                    MacTool(name: "xcodebuild", installed: true, version: "27.0", simulators: 3), MacTool(name: "tailscale", installed: true, version: "1.80.2")]
        keepAwake = .whileWorking; keepAwakeOnBattery = false
        keepAwakeState = KeepAwakeState(held: false, reason: "Nothing running", onBattery: false)
        readiness = ReadinessCheck.demo
        macStartedAt = Date.now.addingTimeInterval(-6 * 86_400 - 3 * 3600)
        macVersion = "0.1.0"
        macTailnet = "tail4f2a.ts.net"
        var handbook = Workspace(id: "handbook", name: "Handbook", repo: "you/handbook", chat: [
            ChatItem(kind: .user("Add a search box to the sidebar that filters pages by title.")),
            ChatItem(kind: .lead("Done in PR #9, merged this morning. The filter matches titles and headings.")),
            ChatItem(kind: .user("Now make the search box remember its last query.")),
            ChatItem(kind: .error(ErrorText.line(code: "rate_limit", message: "DeepSeek API rejected the request after 3 tries.", resets: Self.today(18, 0)))),
        ])
        handbook.machine = "macbook-pro"
        workspaces.append(handbook)
        updateWorkspace("fulcrum") { $0.contextLimit = 300_000 }
        updateWorkspace("fulcrum") { $0.memory = ["Weights are stored in kg; convert to lb only in the UI.", "Run pytest -q before opening a PR."] }
        updateWorkspace(Self.demoWorkspace) { $0.decisions = Self.demoDecisions }
        updateWorkspace("btw") { $0.memory = ["Totals must match Tally to the paisa.", "GST rates come from settings, never hardcoded."] }
    }

    // MARK: Lookups

    func workspace(_ id: String) -> Workspace? { workspaces.first { $0.id == id } }

    /// The machine a command goes to: the named one if it is paired, else the first.
    func liveMachine(_ id: String) -> String { machines.contains { $0.id == id } ? id : (machines.first?.id ?? id) }
    func task(_ id: Int) -> WorkerTask? { tasks.first { $0.id == id } }
    func pr(_ n: Int) -> PullRequest? { prs.first { $0.id == n } }
    func tasks(in ws: String) -> [WorkerTask] { tasks.filter { $0.workspace == ws } }
    func prs(in ws: String) -> [PullRequest] { prs.filter { $0.workspace == ws } }
    var busyWorkers: Int {
        tasks.filter { if case .running = $0.status { return true }; if case .retrying = $0.status { return true }; return false }.count
    }

    func status(of ws: Workspace) -> (String, Color) {
        if ws.isNew { return ("Agent ready", T.accent) }
        let t = tasks(in: ws.id)
        if ws.pendingAsk != nil { return ("Asks you", T.warning) }
        if t.contains(where: { if case .stuck = $0.status { return true }; return false }) { return ("Stuck", T.danger) }
        if t.contains(where: { if case .prReady = $0.status { return true }; return false }) { return ("PR ready", T.success) }
        if busyCount(t) > 0 { return ("\(busyCount(t)) running", T.accent) }
        return ("Idle", T.ink3)
    }

    func line(of ws: Workspace) -> String {
        if ws.isNew { return "Repo read · waiting for your first task" }
        if let a = ws.pendingAsk { return "“\(a.questions[0].text)”" }
        if let last = tasks(in: ws.id).first(where: { if case .merged = $0.status { return false }; return true }) {
            return "\(last.title) · \(statusText(last))"
        }
        return "No open work"
    }

    private func busyCount(_ t: [WorkerTask]) -> Int {
        t.filter { if case .running = $0.status { return true }; if case .retrying = $0.status { return true }; return false }.count
    }

    /// "#8" from the GitHub number when the PR has one, else Oasis's id.
    func prLabel(_ id: Int) -> String { pr(id)?.label ?? "#\(id)" }

    func statusText(_ t: WorkerTask) -> String {
        switch t.status {
        case .queued: return nearLimit ? "Waiting for plan limit" : "Queued"
        case .running(let p): return "\(p.title) · turn \(t.turn)"
        case .retrying(let a): return "Fixing a failed check · attempt \(a)"
        case .stuck: return "Stopped · needs you"
        case .waiting: return "Waiting for you"
        case .waitingLimit(let at): return TaskStatus.limitText(at)
        case .prReady(let n): return "PR \(prLabel(n)) ready"
        case .changesRequested: return "Applying your changes"
        case .merged(let n): return "Merged \(prLabel(n))"
        case .stopped: return "Stopped · branch kept"
        }
    }

    var inbox: [InboxItem] {
        var items: [InboxItem] = []
        for ws in activeWorkspaces {
            guard let a = ws.pendingAsk else { continue }
            let n = a.questions.count
            if let ap = a.approval {
                items.append(InboxItem(id: "q-\(ws.id)-\(a.id)", kind: .question, age: "6 min", workspace: "\(ws.name) · Task \(ap.task)",
                                       title: "Needs your approval", detail: ap.action, icon: "shield-question", tint: T.warning, route: .workspace(ws.id)))
                continue
            }
            items.append(InboxItem(id: "q-\(ws.id)-\(a.id)", kind: .question, age: ws.id == "fulcrum" ? "4 min" : "now", workspace: "\(ws.name) · Agent",
                                   title: n == 1 ? "Asks a question" : "Asks \(n) questions",
                                   detail: a.questions.map(\.text).joined(separator: " · "), icon: "help-circle", tint: T.warning, route: .workspace(ws.id)))
        }
        for pr in prs where pr.state == .open && workspace(pr.workspace)?.archived == false {
            if case .changesRequested = task(pr.taskID)?.status { continue }
            items.append(InboxItem(id: "pr-\(pr.id)", kind: .review, age: pr.id == 52 ? "1 h" : "now", workspace: "\(workspace(pr.workspace)?.name ?? "") · PR \(pr.label)", title: "Ready to review",
                                   detail: "\(pr.title) · checks green", icon: "git-pull-request", tint: T.success, route: .pr(pr.id)))
        }
        for t in tasks where workspace(t.workspace)?.archived == false {
            if let r = t.request, caps(t.provider).approvals {
                items.append(InboxItem(id: "req-\(t.id)-\(r.id)", kind: .question, age: "now", workspace: "\(workspace(t.workspace)?.name ?? "") · Task \(t.id)",
                                       title: "Needs your approval", detail: r.title, icon: "shield-question", tint: T.warning, route: .task(t.id)))
            }
            if case .stuck = t.status {
                items.append(InboxItem(id: "stuck-\(t.id)", kind: .stuck, age: t.id == 7 ? "2 h" : "now", workspace: "\(workspace(t.workspace)?.name ?? "") · Worker", title: "Stuck after 3 failed checks",
                                       detail: t.title, icon: "warning-triangle", tint: T.danger, route: .task(t.id)))
            }
        }
        if link == .unavailable {
            items.append(InboxItem(id: "offline", kind: .system, age: "now", workspace: primaryMachineName, title: "\(primaryMachineLabel) is not answering",
                                   detail: "Asleep or off Tailscale · synced \(lastSynced.formatted(date: .omitted, time: .shortened))", icon: "wifi-off", tint: T.danger, route: .settings(.mac)))
        }
        if claudeSignedOut {
            items.append(InboxItem(id: "auth", kind: .system, age: "now", workspace: primaryMachineName, title: "Claude Code is signed out",
                                   detail: "Run claude login on the Mac", icon: "lock", tint: T.danger, route: .settings(.mac)))
        }
        return items.filter { !dismissedInbox.contains($0.id) }
    }

    // MARK: Mutations

    func flash(_ text: String, error: Bool = false) {
        withAnimation(.snappy) { toast = text; toastIsError = error }
        toastTask?.cancel()
        toastTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2.4))
            guard !Task.isCancelled else { return }
            withAnimation(.snappy) { self?.toast = nil }
        }
    }

    func updateTask(_ id: Int, _ change: (inout WorkerTask) -> Void) {
        if let i = tasks.firstIndex(where: { $0.id == id }) { change(&tasks[i]) }
    }

    func appendChat(_ ws: String, _ kind: ChatKind, time: String? = nil) {
        if let i = workspaces.firstIndex(where: { $0.id == ws }) {
            withAnimation(.snappy) { workspaces[i].chat.append(ChatItem(kind: kind, time: time)) }
        }
    }

    /// Replaces the newest chat item's kind, for streamed agent text.
    func replaceLastChat(_ ws: String, _ kind: ChatKind) {
        if let i = workspaces.firstIndex(where: { $0.id == ws }), !workspaces[i].chat.isEmpty {
            workspaces[i].chat[workspaces[i].chat.count - 1].kind = kind
        }
    }

    func ask(_ ws: String, _ ask: PendingAsk) {
        if let i = workspaces.firstIndex(where: { $0.id == ws }) { withAnimation(.snappy) { workspaces[i].pendingAsk = ask } }
    }

    /// Sends every picked option (or "Skipped") as one answer and gives the composer back.
    func answerAsk(_ ws: String, time: String? = nil) {
        if mode == .live { answerLive(ws); return }
        guard let i = workspaces.firstIndex(where: { $0.id == ws }), let a = workspaces[i].pendingAsk else { return }
        let pairs = a.questions.indices.map { q in
            QA(question: a.questions[q].text, answer: picks[a.key(q)].map { a.questions[q].options[$0] } ?? "Skipped")
        }
        withAnimation(.snappy) { workspaces[i].pendingAsk = nil }
        appendChat(ws, .answers(pairs), time: time ?? Self.clock())
        // Answers only carry your words, so they wait on this iPhone while the machine is away.
        if link(of: machine(of: ws)) != .live { waitForMac("Your answer", on: machine(of: ws)) { $0.continueAfter(a.id, pairs) }; return }
        continueAfter(a.id, pairs)
    }

    /// The agent's next step after an answer, for the scripted asks.
    private func continueAfter(_ askID: String, _ pairs: [QA]) {
        switch askID {
        case Self.fulcrumAsk.id: proposeFulcrumPlan(pairs)
        case Self.fulcrumPushback.id: resolvePushback(pairs[0].answer)
        default: break
        }
    }

    /// The current time as the chat shows it.
    static func clock() -> String { Date.now.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits)) }

    /// A date in this calendar, for seeded history.
    static func at(_ y: Int, _ m: Int, _ d: Int, _ h: Int, _ min: Int) -> Date {
        Calendar.current.date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: min)) ?? .now
    }

    /// Today at `h:min`, for the scripted live run.
    static func today(_ h: Int, _ min: Int) -> Date {
        Calendar.current.date(bySettingHour: h, minute: min, second: 0, of: .now) ?? .now
    }

    /// The task's repo name, only when its workspace has several repos.
    func repoName(_ t: WorkerTask) -> String? {
        guard let ws = workspace(t.workspace), ws.isMultiRepo else { return nil }
        return (t.repo ?? ws.allRepos[0]).repoName
    }

    /// `btw-erp ` before a task number in a several-repo workspace; empty otherwise.
    func repoLabel(_ t: WorkerTask) -> String { repoName(t).map { "\($0) " } ?? "" }

    func setLeadBusy(_ ws: String, _ busy: Bool) {
        if let i = workspaces.firstIndex(where: { $0.id == ws }) { workspaces[i].leadBusy = busy }
    }

    /// Tokens the lead may fill before it compacts: the workspace's limit, else the model's full window.
    func contextWindow(_ ws: Workspace?) -> Int { min(ws?.contextLimit ?? defaultContextLimit ?? .max, (ws?.agentModel ?? leadModel).window) }
    func leadContextFraction(_ ws: Workspace?) -> Double { isVendorLead(ws) ? 0 : Double(leadContext.used) / Double(contextWindow(ws)) }
    /// The lead runs in a vendor CLI, which keeps and compacts its own context; Oasis has no window to show.
    func isVendorLead(_ ws: Workspace?) -> Bool {
        let p = (ws?.agentModel ?? leadModel).provider
        return leadCatalog.first { $0.id == p }?.vendor == true
    }

    func send(_ text: String, attachments: [Attachment] = [], to ws: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else { return }
        if mode == .live { live?.sendChat(trimmed, attachments: attachments, workspace: ws, machine: machine(of: ws)); return }
        if let i = workspaces.firstIndex(where: { $0.id == ws }) {
            withAnimation(.snappy) {
                workspaces[i].chat.append(ChatItem(kind: .user(trimmed), time: Self.clock(), queued: link(of: workspaces[i].machine) != .live, attachments: attachments))
            }
        }
        if link(of: machine(of: ws)) != .live { return }
        reply(to: ws, text: trimmed, attachments: !attachments.isEmpty)
    }

    /// Holds an action that only carries your words (a note, a change request) until the link is back.
    func waitForMac(_ what: String, on machine: String, _ action: @escaping (AppStore) -> Void) {
        waitingActions.append((machine, action))
        flash("\(what) sends when \(machine) is back")
    }

    /// Sends what waited on this iPhone while the Mac was out of reach, oldest first.
    func sendQueued() {
        guard mode == .demo else { return }
        let ready = waitingActions.filter { link(of: $0.machine) == .live }
        waitingActions.removeAll { link(of: $0.machine) == .live }
        for action in ready { action.run(self) }
        for i in workspaces.indices {
            let waiting = workspaces[i].chat.indices.filter { workspaces[i].chat[$0].queued }
            guard !waiting.isEmpty, link(of: workspaces[i].machine) == .live else { continue }
            let texts = waiting.compactMap { j -> String? in if case .user(let t) = workspaces[i].chat[j].kind { return t }; return nil }
            let attached = waiting.contains { !workspaces[i].chat[$0].attachments.isEmpty }
            withAnimation(.snappy) { for j in waiting { workspaces[i].chat[j].queued = false } }
            reply(to: workspaces[i].id, text: texts.joined(separator: "\n"), attachments: attached)
        }
    }

    private func reply(to ws: String, text: String, attachments: Bool) {
        if claudeSignedOut { appendChat(ws, .error("Claude Code is signed out on \(machineName(for: ws)). Run `claude login` on the Mac, then resend.")); return }
        setLeadBusy(ws, true)
        Task {
            try? await Task.sleep(for: .seconds(1.4))
            setLeadBusy(ws, false)
            if ws == "fulcrum" && isStarted(Self.fulcrumPlanID) && !fulcrumPushedBack && text.range(of: #"\b90\b"#, options: .regularExpression) != nil {
                pushBack()
            } else {
                appendChat(ws, .lead(attachments
                    ? "I have the attachment. I will put it in the brief of the task it belongs to."
                    : "Noted. I will turn that into a task once the current ones finish, unless you want it now."), time: Self.clock())
            }
        }
    }

    func runSimulation() {
        Task {
            let step: Double = 2.2
            try? await Task.sleep(for: .seconds(step))
            updateTask(14) { $0.turn = 3; $0.activity.append(Activity(phase: .plan, icon: "page", title: "Read 7 files")) }
            updateTask(15) { $0.turn = 2; $0.activity.append(Activity(phase: .plan, icon: "page", title: "Read 4 files")) }

            try? await Task.sleep(for: .seconds(step))
            updateTask(14) { $0.status = .running(.build); $0.turn = 6; $0.criteria[0].done = true
                $0.activity.append(Activity(phase: .build, icon: "edit-pencil", title: "Edited rest_timer.py +84", output: "+class RestTimer:\n+    default_seconds = 90")) }
            updateTask(15) { if $0.status != .queued { $0.status = .running(.build); $0.turn = 4 } }

            try? await Task.sleep(for: .seconds(step))
            updateTask(14) { $0.status = .running(.check); $0.turn = 8; $0.criteria[1].done = true
                $0.activity.append(Activity(phase: .check, icon: "xmark-circle", title: "Check: 2 failing",
                                            output: "FAILED test_rest_timer.py::test_starts_on_log\nFAILED test_rest_timer.py::test_fallback\n2 failed, 10 passed", isError: true)) }
            updateTask(15) { $0.activity.append(Activity(phase: .build, icon: "edit-pencil", title: "Edited ActiveSetView.swift +61")) }

            try? await Task.sleep(for: .seconds(step))
            updateTask(14) { $0.status = .retrying(attempt: 2); $0.turn = 9
                $0.activity.append(Activity(phase: .build, icon: "tools", title: "Fixing the set-logged hook")) }
            updateTask(15) { if $0.status != .queued { $0.status = .running(.check)
                $0.activity.append(Activity(phase: .check, icon: "xmark-circle", title: "Check: 1 failing (1 of 3)",
                                            output: "FAILED test_active_set.py::test_timer_starts", isError: true)) } }

            try? await Task.sleep(for: .seconds(step))
            updateTask(14) { $0.status = .running(.check); $0.criteria[2].done = true
                $0.activity.append(Activity(phase: .check, icon: "check-circle", title: "Check: 12 passed", output: "12 passed in 1.9s")) }
            updateTask(15) { if $0.status != .queued { $0.status = .retrying(attempt: 2) } }

            try? await Task.sleep(for: .seconds(step))
            let n = nextPR; nextPR += 1
            prs.append(PullRequest(id: n, workspace: "fulcrum", taskID: 14, title: "Rest timer model and defaults", branch: "task/14-rest-timer",
                                   summary: "Adds a RestTimer with a per-exercise rest length and a 90 s fallback. Logging a set starts it.",
                                   oasisCheck: "12/12 passed", actions: "2/2 green",
                                   files: [FileChange(path: "timer/rest_timer.py", added: 84, removed: 0, diff: ["+class RestTimer:", "+    default_seconds = 90", "+    def start(self, exercise): ..."]),
                                           FileChange(path: "sets/signals.py", added: 7, removed: 1, diff: ["-    pass", "+    RestTimer.for_set(instance).start()"])],
                                   state: .open, touchesUI: true,
                                   evidence: [
                                       Evidence(kind: .recording(MockScreen(title: "Rest · 1:30", rows: ["Bench press · 80 kg × 5", "Rest timer · 1:30 left", "Next · Bench press set 2"], mark: 1), seconds: 9),
                                                title: "Log a set, timer starts", caption: "Logs a set and the 90 s rest starts on its own"),
                                       Evidence(kind: .log(command: "pytest timer -q", output: "12 passed in 0.88s", passed: true), title: "Focused tests", caption: "Run by Oasis on the Mac"),
                                   ],
                                   proofs: [CriterionProof(criterion: "Timer starts when a set is logged", proof: "Recording"),
                                            CriterionProof(criterion: "Buzz when the timer ends", proof: "No evidence yet", met: false)]))
            updateTask(14) { $0.status = .prReady(n); $0.activity.append(Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #\(n)")) }
            appendChat("fulcrum", .taskReady(task: 14, pr: n))
            flash("PR #\(n) is ready to review")
            updateTask(15) { if $0.status != .queued { $0.status = .running(.check)
                $0.activity.append(Activity(phase: .check, icon: "xmark-circle", title: "Check: 1 failing (2 of 3)", output: "FAILED test_active_set.py::test_timer_starts", isError: true)) } }

            try? await Task.sleep(for: .seconds(step))
            updateTask(15) { if $0.status != .queued {
                $0.status = .stuck("The check failed 3 times. test_timer_starts never sees the countdown begin.")
                $0.activity.append(Activity(phase: .check, icon: "xmark-circle", title: "Check failed (3 of 3) · worker stopped", output: "FAILED test_active_set.py::test_timer_starts\nAssertionError: timer.state == .idle", isError: true)) } }
            if case .stuck = task(15)?.status {
                appendChat("fulcrum", .taskStuck(15))
                flash("Task 15 is stuck")
            }
        }
    }

    /// A note to a working worker: it reads it as its next message. A stuck task restarts with it instead.
    func note(_ id: Int, _ text: String) {
        guard let t = task(id) else { return }
        if case .stuck = t.status { retry(id, note: text); return }
        if mode == .live {
            live?.command("task.note", .obj(["task": .num(id), "text": .str(text)]), machine: machine(of: t.workspace), label: "Your note")
            return
        }
        updateTask(id) { $0.activity.append(Activity(phase: $0.status.phase, icon: "message-text", title: "Your note: \(text)")) }
        flash("Sent to task \(id)")
    }

    /// Compacts the lead's context now: its older turns become a summary.
    func compact(_ ws: String) {
        if mode == .live {
            live?.command("session.compact", .obj(["workspace": .str(ws)]), machine: machine(of: ws), label: "Compacting")
            return
        }
        flash("Context compacted to 6%")
    }

    /// Retires or restores a decision. Only you do this; the agent cannot.
    func setDecision(_ ws: String, _ id: String, retired: Bool, note: String? = nil) {
        if mode == .live {
            live?.command("decision.update", .obj(["workspace": .str(ws), "id": .str(id), "status": .str(retired ? "retired" : "active"), "note": .str(note)]),
                          machine: machine(of: ws), label: retired ? "Retiring the decision" : "Restoring the decision")
            return
        }
        updateWorkspaceLocal(ws) { w in
            guard let i = w.decisions.firstIndex(where: { $0.id == id }) else { return }
            w.decisions[i].retired = retired
            w.decisions[i].note = note
        }
    }

    /// `model` nil keeps the task's model; "" goes back to the workspace default.
    func retry(_ id: Int, note: String? = nil, model: String? = nil) {
        guard let t = task(id) else { return }
        if mode == .live {
            live?.command("task.retry", .obj(["task": .num(id), "note": .str(note), "model": .str(model)]), machine: machine(of: t.workspace), label: "Retry")
            return
        }
        if let model { updateTask(id) { $0.model = model.isEmpty ? nil : model } }
        // A note to a worker waits on this iPhone like a chat message.
        let m = machine(of: t.workspace)
        if link(of: m) != .live, let note { waitForMac("Your note to task \(id)", on: m) { $0.retry(id, note: note) }; return }
        updateTask(id) { $0.status = .running(.build)
            $0.activity.append(Activity(phase: .build, icon: "refresh-double", title: note.map { "Retry with your note: \($0)" } ?? "Retrying")) }
        flash("Task \(id) is running again")
        Task {
            try? await Task.sleep(for: .seconds(2.5))
            updateTask(id) { $0.status = .running(.check) }
            try? await Task.sleep(for: .seconds(2.5))
            let n = nextPR; nextPR += 1
            prs.append(PullRequest(id: n, workspace: t.workspace, taskID: id, title: t.title, branch: t.branch,
                                   summary: "Fixes the failing check after your note. All criteria now pass.",
                                   oasisCheck: "All passed", actions: "2/2 green",
                                   files: [FileChange(path: "src/fix.py", added: 12, removed: 5, diff: ["-    return round(total, 2)", "+    return total.quantize(Decimal(\"0.01\"), ROUND_HALF_UP)"])],
                                   state: .open,
                                   evidence: [Evidence(kind: .log(command: t.checkCommand, output: "test_invoice_totals PASSED\nAll checks passed", passed: true), title: "Check after your note", caption: "Run by Oasis on the Mac")]))
            updateTask(id) { $0.status = .prReady(n); for i in $0.criteria.indices { $0.criteria[i].done = true }
                $0.activity.append(Activity(phase: .pr, icon: "git-pull-request", title: "Opened PR #\(n)")) }
            appendChat(t.workspace, .taskReady(task: id, pr: n))
            flash("PR #\(n) is ready to review")
        }
    }

    /// Files a run changed, by "task:run" (`task.run_diff`); absent until the Mac answers.
    var runDiffs: [String: [FileChange]] = [:]
    /// "task:run" keys whose `task.run_diff` the Mac refused (the checkpoint or worktree is gone).
    var runDiffFailed: Set<String> = []
    func loadRunDiff(_ task: Int, _ run: Int) {
        guard mode == .live, let t = self.task(task) else { return }
        let key = "\(task):\(run)"
        runDiffFailed.remove(key)
        live?.read("task.run_diff", .obj(["task": .num(task), "run": .num(run)]), machine: machine(of: t.workspace)) { [weak self] _ in
            self?.runDiffFailed.insert(key)
        }
    }
    /// Puts the task's worktree back to the end of `run`. The Mac refuses while the worker runs.
    func revert(_ task: Int, to run: Int) {
        guard mode == .live, let t = self.task(task) else { return }
        live?.command("task.revert", .obj(["task": .num(task), "run": .num(run)]), machine: machine(of: t.workspace), label: "Revert")
    }

    func stop(_ id: Int) {
        if mode == .live {
            live?.command("task.stop", .obj(["task": .num(id)]), machine: machine(of: task(id)?.workspace ?? ""), label: "Stop")
            return
        }
        updateTask(id) { $0.status = .stopped }
        flash("Worker stopped · branch kept")
    }

    // MARK: Live runtime controls

    /// Answers a runtime's approval request with `scope` (`once`, `session`, `always`). Queues while the Mac is away.
    func approve(task id: Int, request: String, scope: String = "once") {
        guard let t = task(id) else { return }
        if mode == .live {
            live?.command("task.approve", .obj(["task": .num(id), "request": .string(request), "scope": .string(scope)]),
                          machine: machine(of: t.workspace), label: "Your approval")
            return
        }
        let m = machine(of: t.workspace)
        let run = { (s: AppStore) in s.finishRequest(id, approved: true, scope: scope, note: nil) }
        guard link(of: m) == .live else { waitForMac("Your approval for task \(id)", on: m, run); return }
        run(self)
    }

    /// Denies the request; the optional note goes to the worker as its next instruction. Queues while the Mac is away.
    func deny(task id: Int, request: String, note: String? = nil) {
        guard let t = task(id) else { return }
        let text = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmed = (text?.isEmpty ?? true) ? nil : text
        if mode == .live {
            live?.command("task.deny", .obj(["task": .num(id), "request": .string(request), "note": .str(trimmed)]),
                          machine: machine(of: t.workspace), label: "Your note")
            return
        }
        let m = machine(of: t.workspace)
        let run = { (s: AppStore) in s.finishRequest(id, approved: false, scope: nil, note: trimmed) }
        guard link(of: m) == .live else { waitForMac("Your note to task \(id)", on: m, run); return }
        run(self)
    }

    private func finishRequest(_ id: Int, approved: Bool, scope: String?, note: String?) {
        updateTask(id) { t in
            t.request = nil
            t.status = .running(.build)
            t.activity.append(Activity(phase: .build, icon: approved ? "shield-check" : "shield-xmark",
                                       title: TaskRequest.answerTitle(approved: approved, scope: scope), notice: true))
            if let note { t.activity.append(Activity(phase: .build, icon: "message-text", title: "Your note: \(note)")) }
        }
        flash(approved ? "Task \(id) is running again" : "Task \(id) has your note")
    }

    /// Text into the running turn. Queues while the Mac is away; the Mac makes it a plain note when no turn runs.
    func steer(task id: Int, text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let t = task(id), !trimmed.isEmpty else { return }
        if mode == .live {
            live?.command("task.steer", .obj(["task": .num(id), "text": .string(trimmed)]), machine: machine(of: t.workspace), label: "Your message")
            return
        }
        updateTask(id) { $0.activity.append(Activity(phase: $0.status.phase, icon: "message-text", title: "Your note: \(trimmed)", steered: true)) }
        flash("Sent to task \(id)")
    }

    /// Ends the running turn. The task stops and its session stays, so a note continues it. Needs the Mac.
    func interrupt(task id: Int) {
        guard let t = task(id) else { return }
        if mode == .live {
            live?.command("task.interrupt", .obj(["task": .num(id)]), machine: machine(of: t.workspace), label: "Pause")
            return
        }
        updateTask(id) { $0.status = .stopped; $0.activity.append(Activity(phase: $0.status.phase, icon: "pause", title: "Paused by you", notice: true)) }
        flash("Worker paused · a message resumes it")
    }

    /// Merges with `method`, or the GitHub setting's method when nil.
    func merge(_ n: Int, method: MergeMethod? = nil) {
        guard let i = prs.firstIndex(where: { $0.id == n }), prs[i].state == .open else { return }
        if mode == .live {
            live?.command("pr.merge", .obj(["pr": .num(n), "method": .str(method?.wire)]), machine: machine(of: prs[i].workspace), label: "Merge")
            return
        }
        let used = method ?? mergeMethod
        prs[i].state = .merged
        updateTask(prs[i].taskID) { $0.status = .merged(n) }
        if used != mergeMethod { appendChat(prs[i].workspace, .status("You merged PR #\(n) with \(used.rawValue.lowercased())")) }
        flash(deleteBranch ? "PR #\(n) merged · worktree removed" : "PR #\(n) merged · branch kept")
        if autoRebase { rebaseOpenPRs(after: prs[i]) }
    }

    /// The other open PRs in the merged PR's repo, which go stale when main moves.
    func openPRs(after pr: PullRequest) -> [PullRequest] {
        let first = workspace(pr.workspace)?.allRepos.first ?? ""
        return prs.filter { $0.state == .open && $0.id != pr.id && $0.workspace == pr.workspace && ($0.repo ?? first) == (pr.repo ?? first) }
    }

    /// Each stale PR's worker rebases on the new main and re-runs its check; the PR stays ready.
    private func rebaseOpenPRs(after merged: PullRequest) {
        let stale = openPRs(after: merged)
        guard !stale.isEmpty else { return }
        Task {
            try? await Task.sleep(for: .seconds(2))
            for pr in stale {
                updateTask(pr.taskID) { $0.activity.append(Activity(phase: .pr, icon: "git-branch", title: "Rebased on main after PR #\(merged.id) · check passed")) }
                appendChat(pr.workspace, .status("PR #\(pr.id) rebased on main · check passed"))
            }
            flash(stale.count == 1 ? "PR #\(stale[0].id) rebased on main" : "\(stale.count) PRs rebased on main")
        }
    }

    /// Closes without merging. Deleting the branch also removes the worker's worktree; keeping it lets a later task reuse it.
    func close(_ n: Int, deleteBranch delete: Bool) {
        guard let i = prs.firstIndex(where: { $0.id == n }), prs[i].state == .open else { return }
        if mode == .live {
            live?.command("pr.close", .obj(["pr": .num(n), "delete_branch": .bool(delete)]), machine: machine(of: prs[i].workspace), label: "Close PR")
            return
        }
        prs[i].state = .closed
        updateTask(prs[i].taskID) { $0.status = .stopped }
        appendChat(prs[i].workspace, .status(delete ? "You closed PR #\(n) and deleted its branch" : "You closed PR #\(n) · branch kept"))
        flash(delete ? "PR #\(n) closed · branch deleted" : "PR #\(n) closed")
    }

    /// Sends review notes to the task's worker. Passing another agent hands the branch over: the
    /// new agent starts a fresh session from the brief, the branch diff and a summary of the old transcript.
    func requestChanges(_ n: Int, note: String, agent: Provider? = nil) {
        guard let pr = pr(n), let t = task(pr.taskID) else { return }
        let m = machine(of: pr.workspace)
        if mode == .live {
            live?.command("pr.request_changes", .obj(["pr": .num(n), "note": .string(note), "provider": .str(agent?.wire)]), machine: m, label: "Change request")
            return
        }
        if link(of: m) != .live { waitForMac("Your change request on PR #\(n)", on: m) { $0.requestChanges(n, note: note, agent: agent) }; return }
        let next = agent ?? t.provider
        let handoff = next != t.provider
        updateTask(pr.taskID) {
            if handoff {
                $0.activity.append(Activity(phase: .build, icon: "refresh-double",
                                            title: "Handoff: \(t.provider.title) to \(next.title)",
                                            output: "Brief: \(t.title)\nBranch: \(t.branch) (git diff main...\(t.branch))\nPrevious session: summary of \(t.activity.count) steps\nReview note: \(note)"))
                $0.provider = next
            }
            $0.status = .changesRequested(n)
            $0.activity.append(Activity(phase: .build, icon: "message-text", title: "Your note: \(note)"))
        }
        appendChat(pr.workspace, .status(handoff ? "\(next.title) picked up task \(pr.taskID) on \(t.branch)" : "You asked task \(pr.taskID) for changes on PR #\(n)"))
        flash(handoff ? "Handed task \(pr.taskID) to \(next.title)" : "Sent to the worker on task \(pr.taskID)")
        Task {
            try? await Task.sleep(for: .seconds(4))
            updateTask(pr.taskID) { $0.status = .prReady(n)
                $0.activity.append(Activity(phase: .pr, icon: "arrow-up", title: "Pushed changes to PR #\(n)")) }
            flash("PR #\(n) updated")
        }
    }

    /// Handled and older inbox entries, newest first.
    var history: [InboxItem] {
        var items: [InboxItem] = []
        for pr in prs.reversed() where pr.state == .merged && workspace(pr.workspace)?.archived == false {
            items.append(InboxItem(id: "merged-\(pr.id)", kind: .review, age: pr.id == 51 ? "Yesterday" : "Today",
                                   workspace: "\(workspace(pr.workspace)?.name ?? "") · PR \(pr.label)", title: "Merged",
                                   detail: pr.title, icon: "git-merge", tint: T.merged, route: .pr(pr.id)))
        }
        if mode == .demo { items.append(InboxItem(id: "ws-pebble", kind: .system, age: "2 d", workspace: "Pebble", title: "Workspace created",
                               detail: "Agent read 41 files · xcodebuild test passes", icon: "folder", tint: T.ink2, route: .workspace("pebble"))) }
        return items
    }

    /// The Profile and Home figures: the Mac's own count when live, a scripted week in the demo.
    var profileStats: WeekStats {
        mode == .live ? (weekStats ?? WeekStats())
                      : WeekStats(prsMerged: prs.filter { $0.state == .merged }.count + 4, tasksRun: tasks.count + 9, workerSeconds: 41_400, checksTotal: 9, checksFirstTry: 7)
    }
    var mergedThisWeek: Int { profileStats.prsMerged }
    /// The weekly share used on the lead's plan (live), else the highest weekly window any plan reports.
    var weeklyUsage: Double {
        guard mode == .live else { return nearLimit ? 0.92 : 0.46 }
        let weekly = { (l: PlanLimits) in l.windows.filter { $0.label.lowercased().contains("week") }.map(\.used).max() }
        let leadVendor: Provider? = leadModel.provider == "anthropic" ? .claude : leadModel.provider == "openai" ? .codex : nil
        if let p = leadVendor, let l = planLimits.first(where: { $0.provider == p }), let u = weekly(l) { return u }
        return planLimits.compactMap(weekly).max() ?? 0
    }

    func signOut() {
        withAnimation(.snappy) { onboarded = false }
        if mode == .live {
            live?.unpairAll()
            leaveLive()
            return
        }
        reset()
    }

    /// Sends the picks (or a skip) for the open ask, and hides it until the daemon moves on.
    private func answerLive(_ ws: String) {
        guard let live, let a = workspace(ws)?.pendingAsk else { return }
        let given: [JSON] = a.questions.indices.compactMap { q in
            guard let p = picks[a.key(q)], p < a.questions[q].options.count else { return nil }
            return .obj(["question": .string(a.questions[q].text), "pick": .num(p), "text": .string(a.questions[q].options[p])])
        }
        let answers: JSON? = given.isEmpty ? nil : .array(given)
        let skipped: JSON? = given.isEmpty ? .bool(true) : nil
        let c = live.command("ask.answer", .obj(["workspace": .string(ws), "call": .string(a.id), "answers": answers, "skipped": skipped]),
                             machine: machine(of: ws), label: "Your answer")
        live.markAnswered(a.id, by: c)
    }

    func createWorkspace(name: String, repos: [String], agent: LeadModel, workers: Provider, machine: String = AppStore.home) -> String {
        let id = name.lowercased().replacingOccurrences(of: " ", with: "-")
        if mode == .live {
            let source: JSON = repos.isEmpty ? .obj(["kind": .string("new"), "repo": .string(id)])
                : .obj(["kind": .string("github"), "repos": .array(repos.map { .string($0) })])
            live?.command("workspace.create", .obj(["name": .string(name), "source": source, "agent_provider": .string(agent.provider),
                                                     "agent_model": .string(agent.model), "worker_provider": .string(workers.wire)]),
                          machine: liveMachine(machine), label: "Creating a workspace")
            return id
        }
        let read = repos.count > 1
            ? "I read the \(repos.count) repos: \(repos.joined(separator: ", ")). I can work across them, and each worker takes one repo and opens its PR there."
            : "I read the repo. It is a SwiftUI app with 64 Swift files and a test target, and `xcodebuild test` passes on main."
        workspaces.insert(Workspace(id: id, name: name, repo: repos.count > 1 ? "\(repos[0]) +\(repos.count - 1)" : (repos.first ?? "local"), isNew: true, chat: [
            ChatItem(kind: .lead(read)),
            ChatItem(kind: .lead("What should we work on first?"))
        ], repos: repos, agentModel: agent, workerProvider: workers), at: 0)
        updateWorkspace(id) { $0.machine = machine }
        return id
    }
}


extension TaskStatus {
    /// "Waiting for the usage limit · resumes 3:00 PM" (a date when it is not today).
    static func limitText(_ at: Date?) -> String {
        guard let at else { return "Waiting for the usage limit" }
        let f = DateFormatter()
        f.dateStyle = Calendar.current.isDateInToday(at) ? .none : .medium
        f.timeStyle = .short
        return "Waiting for the usage limit · resumes \(f.string(from: at))"
    }

}
