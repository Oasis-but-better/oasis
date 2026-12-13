import SwiftUI

// The Repos tab: GitHub, git actions, and local Mac checks. Reads `repo.overview`, `repo.prs`, `pr.view`, and runs
// `repo.fetch`, `repo.pull`, `repo.checkout`, `repo.run_check`, `pr.merge`, `pr.close` (docs/protocol.md).

// MARK: - Model

struct GhPR: Identifiable, Hashable {
    var id: Int { number }
    let number: Int
    var title: String
    var author: String
    var state: PRState
    var draft = false
    var branch: String
    var updatedAt: Date?
    /// passing, failing or pending; nil when the repo has no checks.
    var checks: String?
    /// approved, changes_requested or review_required.
    var review: String?
    var url: URL?
}

struct RepoStatusInfo: Hashable {
    var branch = "main"
    var upstream: String?
    var ahead = 0
    var behind = 0
    var staged = 0
    var unstaged = 0
    var untracked = 0
    var conflicted = 0
    var changes: Int { staged + unstaged + untracked + conflicted }
    var clean: Bool { changes == 0 }
}

struct RepoBranchInfo: Identifiable, Hashable {
    enum Presence { case both, local, remote }
    var id: String { name }
    let name: String
    var subject = ""
    var date: Date?
    var ahead = 0
    var behind = 0
    var presence: Presence = .both
    var isDefault = false
    var current = false
    var pr: Int?
}

struct RepoCommitInfo: Identifiable, Hashable {
    var id: String { sha }
    let sha: String
    var subject: String
    var author: String
    var date: Date?
}

struct RepoOverviewInfo {
    var repo: String
    var defaultBranch = "main"
    var github = true
    var githubError: String?
    var url: URL?
    var status = RepoStatusInfo()
    var prs: [GhPR] = []
    var counts: (open: Int, merged: Int, closed: Int)?
    var branches: [RepoBranchInfo] = []
    var commits: [RepoCommitInfo] = []
    var commitsFrom = "main"
    var defaultBehind = 0
    var readAt: Date?
}

struct GhPRDetail {
    var pr: GhPR
    var base = "main"
    var body = ""
    var additions = 0
    var deletions = 0
    var files: [(path: String, added: Int, removed: Int)] = []
    var checkRuns: [(name: String, result: String, url: URL?)] = []
    var reviews: [(author: String, state: String, at: Date?)] = []
}

struct PRPage {
    var prs: [GhPR] = []
    var next: String?
    var loaded = false
}

struct RepoCheckResultInfo: Equatable {
    var workspace: String
    var repo: String
    var command: String
    var ok: Bool
    var exitCode: Int
    var durationMs: Int
    var output: String
    var ranAt: Date?
}

// MARK: - Hub

/// What the Mac last sent for the Repos tab, by `machine|workspace|repo[|state|number]`. Written by `LiveSync`.
@MainActor
@Observable
final class RepoHub {
    var overviews: [String: RepoOverviewInfo] = [:]
    var pages: [String: PRPage] = [:]
    var details: [String: GhPRDetail] = [:]
    var checks: [String: RepoCheckResultInfo] = [:]
    var runningChecks: Set<String> = []
    var loading: Set<String> = []
    var errors: [String: String] = [:]
    /// Reloads of the screens on view, run after a pull to refresh.
    private var watchers: [String: () -> Void] = [:]

    static func key(_ parts: String...) -> String { parts.joined(separator: "|") }

    func watch(_ key: String, reload: @escaping () -> Void) { watchers[key] = reload }
    func unwatch(_ key: String) { watchers[key] = nil }
    func reloadWatched() { for r in watchers.values { r() } }

    // Wire to model.

    private static func pr(_ j: JSON) -> GhPR? {
        guard let n = j["number"]?.int else { return nil }
        let state: PRState = switch j["state"]?.string { case "merged": .merged; case "closed": .closed; default: .open }
        return GhPR(number: n, title: j["title"]?.string ?? "PR #\(n)", author: j["author"]?.string ?? "", state: state, draft: j["draft"]?.bool ?? false,
                    branch: j["branch"]?.string ?? "", updatedAt: j["updated_at"]?.string.flatMap(Wire.date), checks: j["checks"]?.string, review: j["review"]?.string,
                    url: j["url"]?.string.flatMap(URL.init(string:)))
    }

    func apply(overview v: JSON, machine: String) {
        guard let ws = v["workspace"]?.string, let repo = v["repo"]?.string else { return }
        var o = RepoOverviewInfo(repo: repo)
        o.defaultBranch = v["default_branch"]?.string ?? "main"
        o.github = v["github"]?.bool ?? false
        o.githubError = v["github_error"]?.string
        o.url = v["url"]?.string.flatMap(URL.init(string:))
        let s = v["status"] ?? .null
        o.status = RepoStatusInfo(branch: s["branch"]?.string ?? o.defaultBranch, upstream: s["upstream"]?.string, ahead: s["ahead"]?.int ?? 0, behind: s["behind"]?.int ?? 0,
                                  staged: s["staged"]?.int ?? 0, unstaged: s["unstaged"]?.int ?? 0, untracked: s["untracked"]?.int ?? 0, conflicted: s["conflicted"]?.int ?? 0)
        o.prs = (v["prs"]?.array ?? []).compactMap(Self.pr)
        if let c = v["counts"] { o.counts = (c["open"]?.int ?? 0, c["merged"]?.int ?? 0, c["closed"]?.int ?? 0) }
        o.branches = (v["branches"]?.array ?? []).compactMap { b in
            guard let name = b["name"]?.string else { return nil }
            let presence: RepoBranchInfo.Presence = switch b["presence"]?.string { case "local": .local; case "remote": .remote; default: .both }
            return RepoBranchInfo(name: name, subject: b["subject"]?.string ?? "", date: b["date"]?.string.flatMap(Wire.date), ahead: b["ahead"]?.int ?? 0, behind: b["behind"]?.int ?? 0,
                                  presence: presence, isDefault: b["is_default"]?.bool ?? false, current: b["current"]?.bool ?? false,
                                  pr: b["pr"]?.int)
        }
        o.commits = (v["commits"]?.array ?? []).compactMap { c in
            guard let sha = c["sha"]?.string else { return nil }
            return RepoCommitInfo(sha: sha, subject: c["subject"]?.string ?? "", author: c["author"]?.string ?? "", date: c["date"]?.string.flatMap(Wire.date))
        }
        o.commitsFrom = v["commits_from"]?.string ?? o.defaultBranch
        o.defaultBehind = v["default_behind"]?.int ?? 0
        o.readAt = v["read_at"]?.string.flatMap(Wire.date)
        let key = Self.key(machine, ws, repo)
        overviews[key] = o
        loading.remove(key)
        errors[key] = nil
    }

    /// `id` is `<workspace>|<repo>|<state>|<cursor>`; cursor 0 starts the list again.
    func apply(page v: JSON, id: String, machine: String) {
        let parts = id.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 4 else { return }
        let key = Self.key(machine, parts[0], parts[1], parts[2])
        var page = pages[key] ?? PRPage()
        let rows = (v["prs"]?.array ?? []).compactMap(Self.pr)
        if parts[3] == "0" { page.prs = rows }
        else { let seen = Set(page.prs.map(\.number)); page.prs += rows.filter { !seen.contains($0.number) } }
        page.next = v["next_cursor"]?.string
        page.loaded = true
        pages[key] = page
        loading.remove(key)
        errors[key] = nil
    }

    func apply(detail v: JSON, machine: String) {
        guard let ws = v["workspace"]?.string, let repo = v["repo"]?.string, let pr = Self.pr(v) else { return }
        var d = GhPRDetail(pr: pr)
        d.base = v["base"]?.string ?? "main"
        d.body = v["body"]?.string ?? ""
        d.additions = v["additions"]?.int ?? 0
        d.deletions = v["deletions"]?.int ?? 0
        d.files = (v["files"]?.array ?? []).map { ($0["path"]?.string ?? "", $0["added"]?.int ?? 0, $0["removed"]?.int ?? 0) }
        d.checkRuns = (v["check_runs"]?.array ?? []).map { ($0["name"]?.string ?? "check", $0["result"]?.string ?? "pending", $0["url"]?.string.flatMap(URL.init(string:))) }
        d.reviews = (v["reviews"]?.array ?? []).map { ($0["author"]?.string ?? "", $0["state"]?.string ?? "commented", $0["at"]?.string.flatMap(Wire.date)) }
        let key = Self.key(machine, ws, repo, String(pr.number))
        details[key] = d
        loading.remove(key)
        errors[key] = nil
    }

    func apply(check v: JSON, machine: String) {
        guard let ws = v["workspace"]?.string, let repo = v["repo"]?.string, let cmd = v["command"]?.string else { return }
        let res = RepoCheckResultInfo(
            workspace: ws,
            repo: repo,
            command: cmd,
            ok: v["ok"]?.bool ?? false,
            exitCode: v["exit_code"]?.int ?? 1,
            durationMs: v["duration_ms"]?.int ?? 0,
            output: v["output"]?.string ?? "",
            ranAt: v["ran_at"]?.string.flatMap(Wire.date) ?? .now
        )
        let key = Self.key(machine, ws, repo)
        checks[key] = res
        runningChecks.remove(key)
    }
}

// MARK: - Reads

extension AppStore {
    func loadRepoOverview(_ ws: WorkspaceRef, _ repo: String, fresh: Bool = false) {
        guard let live else { return }
        let m = ws.machine
        let key = RepoHub.key(m, ws.id, repo)
        repoHub.errors[key] = nil
        repoHub.loading.insert(key)
        live.read("repo.overview", .obj(["workspace": .string(ws.id), "repo": .string(repo), "fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.repoHub.loading.remove(key); self?.repoHub.errors[key] = err
        }
    }

    /// One page of the PR list; `cursor` nil starts again from the top.
    func loadRepoPRs(_ ws: WorkspaceRef, _ repo: String, state: PRState, cursor: String? = nil, fresh: Bool = false) {
        guard let live else { return }
        let m = ws.machine
        let key = RepoHub.key(m, ws.id, repo, state.wire)
        repoHub.errors[key] = nil
        repoHub.loading.insert(key)
        live.read("repo.prs", .obj(["workspace": .string(ws.id), "repo": .string(repo), "state": .string(state.wire), "cursor": cursor.map { .string($0) }, "fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.repoHub.loading.remove(key); self?.repoHub.errors[key] = err
        }
    }

    func loadGhPR(_ ws: WorkspaceRef, _ repo: String, number: Int, fresh: Bool = false) {
        guard let live else { return }
        let m = ws.machine
        let key = RepoHub.key(m, ws.id, repo, String(number))
        repoHub.errors[key] = nil
        repoHub.loading.insert(key)
        live.read("pr.view", .obj(["workspace": .string(ws.id), "repo": .string(repo), "number": .number(Double(number)), "fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.repoHub.loading.remove(key); self?.repoHub.errors[key] = err
        }
    }

    func repoOverview(_ ws: WorkspaceRef, _ repo: String) -> RepoOverviewInfo? {
        repoHub.overviews[RepoHub.key(ws.machine, ws.id, repo)]
    }

    func repoPage(_ ws: WorkspaceRef, _ repo: String, _ state: PRState) -> PRPage? {
        repoHub.pages[RepoHub.key(ws.machine, ws.id, repo, state.wire)]
    }

    func ghPRDetail(_ ws: WorkspaceRef, _ repo: String, _ number: Int) -> GhPRDetail? {
        repoHub.details[RepoHub.key(ws.machine, ws.id, repo, String(number))]
    }

    func repoCheck(_ ws: WorkspaceRef, _ repo: String) -> RepoCheckResultInfo? {
        repoHub.checks[RepoHub.key(ws.machine, ws.id, repo)]
    }
}

extension PRState {
    var wire: String { switch self { case .open: "open"; case .merged: "merged"; case .closed: "closed" } }
}

// MARK: - Helpers

func checksColor(_ c: String?) -> Color {
    switch c { case "passing": T.success; case "failing": T.danger; case "pending": T.warning; default: T.ink3 }
}

extension Date {
    var shortAgo: String {
        abs(timeIntervalSinceNow) < 5 ? "just now" : formatted(.relative(presentation: .numeric, unitsStyle: .abbreviated))
    }
}

/// A PR row for the Repos tab and the full list: GitHub's number, author, branch, and what GitHub says about checks and review.
struct GhPRRow: View {
    let pr: GhPR
    var repoName: String? = nil

    var body: some View {
        HStack(spacing: 14) {
            Icon(pr.state.icon, size: 20, color: pr.draft ? T.ink3 : pr.state.color).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(pr.title).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(2).multilineTextAlignment(.leading)
                Text(detail).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1)
            }
            Spacer(minLength: 8)
            HStack(spacing: 8) {
                if pr.draft { Tag(text: "Draft", color: T.ink2) }
                if let c = pr.checks { StatusDot(color: checksColor(c)).accessibilityLabel("Checks \(c)") }
                if pr.review == "approved" { Icon("check-circle", size: 18, color: T.success).accessibilityLabel("Approved") }
                else if pr.review == "changes_requested" { Icon("warning-triangle", size: 18, color: T.danger).accessibilityLabel("Changes requested") }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
        .contentShape(Rectangle())
    }

    private var detail: String {
        var parts = [(repoName.map { "\($0) " } ?? "") + "#\(pr.number)"]
        if !pr.author.isEmpty { parts.append(pr.author) }
        if let d = pr.updatedAt { parts.append(d.shortAgo) }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Repos pane

/// One repo, or a workspace folder of several. With several repos, each repo is a row that pushes its page, then
/// Browse files for the folder; a single repo shows its pull requests, branches and commits straight away.
struct RepoView: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    let ws: Workspace

    var body: some View {
        Page {
            AgentsSection(ws: ws)
            if ws.isMultiRepo {
                VStack(alignment: .leading, spacing: 26) {
                    SectionLabel(text: "Repositories")
                    Card {
                        ForEach(Array(ws.allRepos.enumerated()), id: \.element) { i, r in
                            if i > 0 { Hairline() }
                            Button { push(.repo(workspace: ws.ref, repo: r)) } label: { RepoSummaryRow(ws: ws, repo: r) }.buttonStyle(.plain)
                        }
                    }
                }
                WorkspaceFolderCard(ws: ws)
            } else {
                RepoDetail(ws: ws, repo: ws.allRepos[0])
            }
        }
        .task(id: ws.ref) {
            // A link or launch arg that names one repo of several opens its page.
            if ws.isMultiRepo, let r = nav.initialRepos.removeValue(forKey: ws.ref), ws.allRepos.contains(r) {
                push(.repo(workspace: ws.ref, repo: r))
            }
        }
    }
}

/// One repo of a multi-repo workspace, pushed from its row: the same page a single-repo workspace shows inline.
struct RepoPageView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @Environment(\.openURL) private var openURL
    let workspace: WorkspaceRef
    let repo: String

    var body: some View {
        let ws = store.workspace(workspace)
        Group {
            if let ws {
                Page { RepoDetail(ws: ws, repo: repo) }
                    .refreshable { store.loadRepoOverview(workspace, repo, fresh: true) }
            } else {
                EmptyState(icon: "folder", title: "Workspace not found", detail: "It may have been archived or deleted.")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(T.canvas.ignoresSafeArea())
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: repo.repoName, subtitle: ws.map { store.multiMac ? "\($0.name) · \(store.machineLabel($0.machine))" : $0.name })
        } trailing: {
            if let ws {
                CircleMenu(icon: "more-horiz", label: "Repo actions",
                           items: workspaceMenuItems(ws, store: store, push: push, openURL: openURL, repo: repo) { _ in })
            } else {
                HeaderSpacer()
            }
        }
        .environment(\.machine, workspace.machine)
    }
}

/// "main · clean ↑1 ↓2", the line under a repo's name.
func repoStatusLine(_ s: RepoStatusInfo) -> String {
    var parts = [s.branch, s.clean ? "clean" : "\(s.changes) changed"]
    var sync = ""
    if s.ahead > 0 { sync += "↑\(s.ahead)" }
    if s.behind > 0 { sync += (sync.isEmpty ? "" : " ") + "↓\(s.behind)" }
    if !sync.isEmpty { parts.append(sync) }
    return parts.joined(separator: " · ")
}

/// One repo's line in the "All" list; each repo loads its own overview.
private struct RepoSummaryRow: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace
    let repo: String

    var body: some View {
        let o = store.repoOverview(ws.ref, repo)
        Row(icon: "github", title: repo.repoName,
            detail: o.map { ["\($0.counts?.open ?? $0.prs.count) open PRs", repoStatusLine($0.status)].joined(separator: "\n") }, detailLines: nil) {
            HStack(spacing: 8) {
                let revCount = store.prReviews(for: ws.ref, repo: repo).count
                if revCount > 0 { Tag(text: "\(revCount) review", color: T.warning) }
                if let env = ws.repoEnv[repo], env.set < env.total { Tag(text: "Env \(env.set)/\(env.total)", color: T.warning) }
                if o == nil { ProgressView().controlSize(.small) } else { Chevron() }
            }
        }
        .task { store.loadRepoOverview(ws.ref, repo) }
    }
}

private struct RepoDetail: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @Environment(\.openURL) private var openURL
    let ws: Workspace
    let repo: String
    @State private var allBranches = false
    @State private var syncingGit: String?
    @State private var branchChoice: RepoBranchInfo?
    @State private var editingCheck = false
    @State private var checkDraft = ""
    @State private var showAllCheckOutput = false

    private var key: String { RepoHub.key(ws.machine, ws.id, repo) }
    private let branchPreview = 8

    var body: some View {
        let o = store.repoOverview(ws.ref, repo)
        let reviews = store.prReviews(for: ws.ref, repo: repo)
        VStack(alignment: .leading, spacing: 26) {
            header(o)
            if !reviews.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    SectionLabel(text: "Reviews")
                    Card {
                        ForEach(Array(reviews.enumerated()), id: \.element.id) { i, r in
                            if i > 0 { Hairline() }
                            Row(icon: "chat-bubble",
                                title: "Review comment from @\(r.author) on #\(r.prNumber)",
                                detail: r.excerpt.isEmpty ? nil : r.excerpt,
                                detailLines: 2,
                                iconColor: T.warning) {
                                Button("Dismiss") { store.dismissPrReview(r, on: ws.machine) }
                                    .font(.sans(13, .semibold))
                                    .foregroundStyle(T.accent)
                                    .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            gitActions(o)
            localTests()
            if let o {
                if let err = o.githubError {
                    Card(padding: 16) { Text("GitHub did not answer on your Mac: \(err)").font(.sans(14)).foregroundStyle(T.ink2) }
                }
                if o.github || !o.prs.isEmpty { pulls(o) }
                branches(o)
                commits(o)
                if let at = o.readAt {
                    // A failed refresh keeps the last copy on screen and says so.
                    Text(store.repoHub.errors[key] == nil ? "Read \(at.shortAgo)" : "Read \(at.shortAgo) · couldn't refresh")
                        .font(.sans(12)).foregroundStyle(T.ink3).frame(maxWidth: .infinity)
                }
            } else {
                Card(padding: 16) {
                    if let err = store.repoHub.errors[key] {
                        Text(err).font(.sans(15)).foregroundStyle(T.ink2)
                    } else if store.link(of: ws.machine) != .live {
                        Text("Waiting for your Mac").font(.sans(15)).foregroundStyle(T.ink2)
                    } else {
                        HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the repo on your Mac").font(.sans(15)).foregroundStyle(T.ink2) }
                    }
                }
            }
        }
        .task(id: key) {
            store.loadRepoOverview(ws.ref, repo)
            store.repoHub.watch(key) { store.loadRepoOverview(ws.ref, repo, fresh: true) }
        }
        .onDisappear { store.repoHub.unwatch(key) }
        .alert("Local test command for \(repo.repoName)", isPresented: $editingCheck) {
            TextField("e.g. npm test or swift test", text: $checkDraft)
            Button("Save") { store.setCheck(for: repo, in: ws.ref, command: checkDraft) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Runs locally on \(store.machineLabel(ws.machine)) inside this repo — saves GitHub Actions minutes.")
        }
        .confirmationDialog(branchChoice?.name ?? "",
                            isPresented: Binding(get: { branchChoice != nil }, set: { if !$0 { branchChoice = nil } }),
                            titleVisibility: .visible) {
            if let b = branchChoice {
                if !b.current {
                    Button("Checkout \(b.name)") { checkout(b.name) }
                }
                if let n = b.pr {
                    Button("Open PR #\(n)") { push(.ghPR(workspace: ws.ref, repo: repo, number: n)) }
                }
            }
        }
    }

    private func header(_ o: RepoOverviewInfo?) -> some View {
        return Card {
            Row(icon: "github", title: ws.isMultiRepo ? repo.repoName : repo,
                detail: o.map { o in [o.defaultBehind > 0 ? "\(o.defaultBehind) commit\(o.defaultBehind == 1 ? "" : "s") behind origin" : nil,
                                      repoStatusLine(o.status)].compactMap { $0 }.joined(separator: "\n") }, detailLines: nil)
            Hairline()
            Button { push(.files(workspace: ws.ref, path: ws.dir(of: repo))) } label: { Row(icon: "folder", title: "Browse files") { Chevron() } }.buttonStyle(.plain)
            Hairline()
            Button { push(.commitGraph(workspace: ws.ref, repo: repo)) } label: { Row(icon: "git-merge", title: "Commit graph", detail: "Branches & commit history") { Chevron() } }.buttonStyle(.plain)
            if let env = ws.repoEnv[repo] {
                Hairline()
                Button { push(.env(workspace: ws.ref, repo: repo)) } label: {
                    Row(icon: "key", title: "Environment", detail: env.files == 0 ? "No env file" : envLabel(env)) {
                        HStack(spacing: 8) {
                            if env.set < env.total { Tag(text: "\(env.total - env.set) missing", color: T.warning) }
                            Chevron()
                        }
                    }
                }
                .buttonStyle(.plain)
            }
        }
    }

    @ViewBuilder private func gitActions(_ o: RepoOverviewInfo?) -> some View {
        let busyFetch = syncingGit == "fetch"
        let busyPull = syncingGit == "pull"
        let behind = o?.status.behind ?? 0
        let clean = o?.status.clean ?? true
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Button { runGit("fetch") } label: {
                    HStack(spacing: 7) {
                        if busyFetch { ProgressView().controlSize(.small) }
                        else { Icon("refresh", size: 16, color: T.ink) }
                        Text("Fetch").font(.sans(15, .semibold)).foregroundStyle(T.ink)
                    }
                    .frame(maxWidth: .infinity, minHeight: 46)
                    .background(T.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .disabled(syncingGit != nil)
                .needsMac("Fetching remote")
                .environment(\.machine, ws.machine)

                Button { runGit("pull") } label: {
                    HStack(spacing: 7) {
                        if busyPull { ProgressView().controlSize(.small) }
                        else { Icon("download", size: 16, color: behind > 0 ? T.accent : T.ink) }
                        Text(behind > 0 ? "Pull ↓\(behind)" : "Pull")
                            .font(.sans(15, .semibold))
                            .foregroundStyle(behind > 0 ? T.accent : T.ink)
                    }
                    .frame(maxWidth: .infinity, minHeight: 46)
                    .background(behind > 0 ? T.accentSoft : T.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(behind > 0 ? T.accent.opacity(0.35) : T.hairline, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .disabled(syncingGit != nil || !clean)
                .needsMac("Pulling latest commits")
                .environment(\.machine, ws.machine)
            }
            if !clean {
                Text("Commit or stash uncommitted changes on your Mac before pulling or switching branches.")
                    .font(.sans(12)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
        }
    }

    private func localTests() -> some View {
        let cmd = ws.checks[repo]
        let running = store.repoHub.runningChecks.contains(key)
        let res = store.repoCheck(ws.ref, repo)
        return VStack(alignment: .leading, spacing: 26) {
            SectionLabel(text: "Local checks", actionTitle: cmd == nil ? "Set" : "Edit") {
                checkDraft = cmd ?? ""
                editingCheck = true
            }
            Card {
                if let cmd, !cmd.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        CodeBlock(text: cmd, copyable: true)
                    }
                    .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 10)
                    Hairline(inset: 16)
                    Button { runTests() } label: {
                        Row(icon: "play", title: running ? "Running on \(store.machineLabel(ws.machine))…" : "Run tests on \(store.machineLabel(ws.machine))",
                            detail: "Runs locally — saves GitHub minutes",
                            iconColor: T.accent, titleColor: T.accent) {
                            if running { ProgressView().controlSize(.small) } else { Chevron() }
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(running)
                    .needsMac("Running local tests")
                    .environment(\.machine, ws.machine)
                } else {
                    Button {
                        checkDraft = ""
                        editingCheck = true
                    } label: {
                        Row(icon: "terminal", title: "Set local test command",
                            detail: "Runs locally — saves GitHub minutes",
                            iconColor: T.accent, titleColor: T.accent) { Chevron() }
                    }
                    .buttonStyle(.plain)
                }

                if let res {
                    Hairline(inset: 16)
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Tag(text: res.ok ? "Passed" : "Exit \(res.exitCode)", color: res.ok ? T.success : T.danger)
                            Text(String(format: "%.1fs", Double(res.durationMs) / 1000)).font(.mono(12)).foregroundStyle(T.ink2)
                            Spacer()
                            if let at = res.ranAt {
                                Text(at.shortAgo).font(.sans(12)).foregroundStyle(T.ink3)
                            }
                        }
                        if !res.output.isEmpty {
                            let lines = res.output.split(separator: "\n", omittingEmptySubsequences: false)
                            let truncated = !showAllCheckOutput && lines.count > 12
                            let shown = truncated ? lines.suffix(12).joined(separator: "\n") : res.output
                            CodeBlock(text: shown, isError: !res.ok, copyable: true, copyText: res.output)
                            if lines.count > 12 {
                                Button(showAllCheckOutput ? "Show tail" : "Show all \(lines.count) lines") {
                                    withAnimation(.snappy) { showAllCheckOutput.toggle() }
                                }
                                .font(.sans(13, .semibold)).foregroundStyle(T.accent)
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(16)
                }
            }
        }
    }

    private func runGit(_ mode: String) {
        guard syncingGit == nil else { return }
        syncingGit = mode
        Task {
            defer { syncingGit = nil }
            do {
                if mode == "fetch" {
                    try await store.fetchRepo(ws.ref, repo)
                    store.flash("Fetched \(repo.repoName)")
                } else {
                    try await store.pullRepo(ws.ref, repo)
                    store.flash("Pulled \(repo.repoName)")
                }
            } catch {
                store.flash(error.localizedDescription, error: true)
            }
        }
    }

    private func checkout(_ branch: String) {
        guard syncingGit == nil else { return }
        syncingGit = "checkout"
        Task {
            defer { syncingGit = nil }
            do {
                try await store.checkoutBranch(ws.ref, repo, branch: branch)
                store.flash("Checked out \(branch)")
            } catch {
                store.flash(error.localizedDescription, error: true)
            }
        }
    }

    private func runTests() {
        Task {
            do {
                try await store.runRepoCheck(ws.ref, repo)
                if let res = store.repoCheck(ws.ref, repo) {
                    store.flash(res.ok ? "Tests passed" : "Tests exited \(res.exitCode)", error: !res.ok)
                }
            } catch {
                store.flash(error.localizedDescription, error: true)
            }
        }
    }

    private func open(_ pr: GhPR) {
        push(.ghPR(workspace: ws.ref, repo: repo, number: pr.number))
    }

    private func pulls(_ o: RepoOverviewInfo) -> some View {
        VStack(alignment: .leading, spacing: 26) {
            SectionLabel(text: "Pull requests")
            Card {
                if o.prs.isEmpty { Text("No open pull requests").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
                ForEach(Array(o.prs.enumerated()), id: \.element.id) { i, pr in
                    if i > 0 { Hairline() }
                    Button { open(pr) } label: { GhPRRow(pr: pr) }.buttonStyle(.plain)
                }
                if let c = o.counts, c.open + c.merged + c.closed > 0 {
                    Hairline()
                    Button { push(.repoPRs(workspace: ws.ref, repo: repo)) } label: {
                        Row(icon: "list", title: "See all \(c.open + c.merged + c.closed)", detail: "\(c.open) open · \(c.merged) merged · \(c.closed) closed") { Chevron() }
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func branches(_ o: RepoOverviewInfo) -> some View {
        let shown = allBranches ? o.branches : Array(o.branches.prefix(branchPreview))
        return VStack(alignment: .leading, spacing: 26) {
            SectionLabel(text: "Branches")
            Card {
                if o.branches.isEmpty { Text("No branches").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
                ForEach(Array(shown.enumerated()), id: \.element.id) { i, b in
                    if i > 0 { Hairline() }
                    Button { openBranch(b) } label: { BranchRow(branch: b, base: o.defaultBranch) }.buttonStyle(.plain)
                }
                if o.branches.count > branchPreview {
                    Hairline()
                    Button { withAnimation(.snappy) { allBranches.toggle() } } label: {
                        Row(icon: nil, title: allBranches ? "Show fewer" : "Show all \(o.branches.count) branches", titleColor: T.accent)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func openBranch(_ b: RepoBranchInfo) {
        if !b.current {
            branchChoice = b
        } else if let n = b.pr {
            push(.ghPR(workspace: ws.ref, repo: repo, number: n))
        }
    }

    private func commits(_ o: RepoOverviewInfo) -> some View {
        VStack(alignment: .leading, spacing: 26) {
            SectionLabel(text: "Recent commits on \(o.defaultBranch)")
            Card {
                if o.commits.isEmpty { Text("No commits").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
                ForEach(Array(o.commits.enumerated()), id: \.element.id) { i, c in
                    if i > 0 { Hairline() }
                    HStack(spacing: 14) {
                        Icon("git-commit", size: 20).frame(width: 22)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(c.subject).font(.sans(15)).foregroundStyle(T.ink).lineLimit(2)
                            Text([c.sha, c.author, c.date?.shortAgo].compactMap { $0 }.joined(separator: " · ")).font(.mono(12)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 16).padding(.vertical, 12)
                }
            }
        }
    }
}

private struct BranchRow: View {
    let branch: RepoBranchInfo
    let base: String

    var body: some View {
        HStack(spacing: 14) {
            Icon("git-branch", size: 20, color: branch.current ? T.accent : T.ink2).frame(width: 22)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(branch.name).font(.mono(13, .medium)).foregroundStyle(T.ink).fixedSize(horizontal: false, vertical: true)
                    if branch.isDefault { Tag(text: "default", color: T.accent) }
                    if branch.current && !branch.isDefault { Tag(text: "checked out", color: T.accent) }
                    switch branch.presence {
                    case .local: Tag(text: "local only", color: T.warning)
                    case .remote: Tag(text: "remote only", color: T.ink2)
                    case .both: EmptyView()
                    }
                }
                if !branch.subject.isEmpty { Text(branch.subject).font(.sans(13)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true) }
                if let sync = syncText { Text(sync).font(.mono(11)).foregroundStyle(T.ink3) }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 4) {
                if let n = branch.pr { Text("#\(n)").font(.mono(12, .medium)).foregroundStyle(T.accent) }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    private var syncText: String? {
        guard !branch.isDefault, branch.ahead > 0 || branch.behind > 0 else { return nil }
        var parts: [String] = []
        if branch.ahead > 0 { parts.append("↑\(branch.ahead)") }
        if branch.behind > 0 { parts.append("↓\(branch.behind)") }
        return parts.joined(separator: " ") + " vs \(base)" + (branch.date.map { " · \($0.shortAgo)" } ?? "")
    }
}

// MARK: - All pull requests

/// "See all": every PR on the repo from any author, by state, loaded a page at a time as you scroll.
struct RepoPRsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let workspace: WorkspaceRef
    let repo: String
    @State private var state: PRState

    init(workspace: WorkspaceRef, repo: String, initialState: PRState = .open) {
        self.workspace = workspace
        self.repo = repo
        _state = State(initialValue: initialState)
    }

    private var key: String { RepoHub.key(workspace.machine, workspace.id, repo, state.wire) }
    private var watchKey: String { RepoHub.key("prs", workspace.machine, workspace.id, repo, state.wire) }

    var body: some View {
        let machine = workspace.machine
        let page = store.repoPage(workspace, repo, state)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                Segmented(options: [(PRState.open, "Open"), (.merged, "Merged"), (.closed, "Closed")], selection: $state)
                if let page, page.loaded {
                    if page.prs.isEmpty {
                        Card(padding: 16) { Text("No \(state.title.lowercased()) pull requests").font(.sans(15)).foregroundStyle(T.ink2) }
                    } else {
                        LazyVStack(spacing: 0) {
                            ForEach(Array(page.prs.enumerated()), id: \.element.id) { i, pr in
                                if i > 0 { Hairline() }
                                Button { open(pr) } label: { GhPRRow(pr: pr) }.buttonStyle(.plain)
                                    .onAppear { if let next = page.next, i >= page.prs.count - 3 { store.loadRepoPRs(workspace, repo, state: state, cursor: next) } }
                            }
                            if page.next != nil { ProgressView().controlSize(.small).frame(maxWidth: .infinity).padding(14) }
                        }
                        .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                    }
                } else {
                    Card(padding: 16) {
                        if let err = store.repoHub.errors[key] {
                            VStack(alignment: .leading, spacing: 10) {
                                Text(err).font(.sans(15)).foregroundStyle(T.ink2)
                                Button("Try again") { store.loadRepoPRs(workspace, repo, state: state, fresh: true) }
                                    .buttonStyle(.oasis(.secondary, compact: true))
                            }
                        } else if store.link(of: machine) != .live {
                            Text("Waiting for \(store.machineLabel(workspace.machine))").font(.sans(15)).foregroundStyle(T.ink2)
                        } else {
                            HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading from \(store.machineLabel(workspace.machine))").font(.sans(15)).foregroundStyle(T.ink2) }
                        }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
        }
        .background(T.canvas)
        .task(id: state) {
            store.loadRepoPRs(workspace, repo, state: state)
            store.repoHub.watch(watchKey) { store.loadRepoPRs(workspace, repo, state: state, fresh: true) }
        }
        .onChange(of: store.link(of: machine)) { _, now in
            if now == .live, store.repoPage(workspace, repo, state)?.loaded != true {
                store.loadRepoPRs(workspace, repo, state: state)
            }
        }
        .onDisappear { store.repoHub.unwatch(watchKey) }
        .floatingHeader { BackButton() } center: { HeaderTitle(title: "Pull requests", subtitle: repo.repoName) } trailing: {
            RefreshButton { store.loadRepoPRs(workspace, repo, state: state, fresh: true) }
        }
    }

    private func open(_ pr: GhPR) {
        push(.ghPR(workspace: workspace, repo: repo, number: pr.number))
    }
}

// MARK: - Pull request detail

/// A PR description as Markdown blocks, images included (GitHub images through the Mac's sign-in).
private struct PRBody: View {
    @Environment(AppStore.self) private var store
    let text: String
    let machine: String
    @State private var blocks: [MdBlock] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(blocks.indices, id: \.self) { MdBlockView(block: blocks[$0]) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.mdImageResolver, .loading(store.prImageLoader(machine: machine)))
        .environment(\.openURL, OpenURLAction { Markdown.isAllowed($0) ? .systemAction : .discarded })
        .task(id: text) {
            let t = text
            blocks = await Task.detached(priority: .userInitiated) { Markdown.parse(t) }.value
        }
    }
}

struct GhPRDetailView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openURL) private var openURL
    let workspace: WorkspaceRef
    let repo: String
    let number: Int

    @State private var method: MergeMethod?
    @State private var deleteBranch = true
    @State private var busyAction: String?
    @State private var confirmClose = false

    private var activeMethod: MergeMethod { method ?? store.mergeMethod }
    private var key: String { RepoHub.key(workspace.machine, workspace.id, repo, String(number)) }
    private var url: URL { store.ghPRDetail(workspace, repo, number)?.pr.url ?? URL(string: "https://github.com/\(repo)/pull/\(number)")! }

    var body: some View {
        Group {
            if let d = store.ghPRDetail(workspace, repo, number) {
                Page { content(d) }
                    .confirmSheet("Close PR #\(number)?", isPresented: $confirmClose,
                                  message: "Closes #\(number) on GitHub without merging into \(d.base).",
                                  confirm: "Close pull request") {
                        close(d)
                    }
            } else {
                EmptyState(icon: "git-pull-request", title: store.repoHub.errors[key] == nil ? "Reading PR #\(number)" : "Not available",
                           detail: store.repoHub.errors[key] ?? "Asking your Mac for it.")
            }
        }
        .onAppear { deleteBranch = store.deleteBranch }
        .task(id: key) {
            store.loadGhPR(workspace, repo, number: number)
            store.repoHub.watch(key) { store.loadGhPR(workspace, repo, number: number, fresh: true) }
        }
        .onDisappear { store.repoHub.unwatch(key) }
        .floatingHeader { BackButton() } center: { HeaderTitle(title: "PR #\(number)", subtitle: repo.repoName) } trailing: {
            CircleButton(icon: "open-new-window", label: "Open on GitHub") { openURL(url) }
        }
    }

    @ViewBuilder private func content(_ d: GhPRDetail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(d.pr.title).font(.sans(22, .semibold, relativeTo: .title2)).foregroundStyle(T.ink)
            HStack(spacing: 8) {
                Tag(text: d.pr.draft ? "Draft" : d.pr.state.title, color: d.pr.draft ? T.ink2 : d.pr.state.color)
                Text("\(d.pr.author) · \(d.pr.branch) → \(d.base)").font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
            }
        }
        if !d.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Card(padding: 16) { PRBody(text: d.body, machine: workspace.machine) }
        }
        SectionLabel(text: "Checks")
        Card {
            if d.checkRuns.isEmpty { Text("No checks").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
            ForEach(Array(d.checkRuns.enumerated()), id: \.offset) { i, c in
                if i > 0 { Hairline() }
                let row = Row(icon: nil, title: c.name) { HStack(spacing: 6) { StatusDot(color: checksColor(c.result)); Text(c.result).font(.mono(12)).foregroundStyle(T.ink2) } }
                if let u = c.url { Link(destination: u) { row }.buttonStyle(.plain) } else { row }
            }
            if let r = d.pr.review {
                Hairline()
                Row(icon: r == "approved" ? "check-circle" : "eye", title: "Review") {
                    Text(r.replacingOccurrences(of: "_", with: " ").capitalized).font(.mono(12, .medium))
                        .foregroundStyle(r == "approved" ? T.success : r == "changes_requested" ? T.danger : T.ink2)
                }
            }
        }
        if !d.reviews.isEmpty {
            SectionLabel(text: "Reviews")
            Card {
                ForEach(Array(d.reviews.enumerated()), id: \.offset) { i, r in
                    if i > 0 { Hairline() }
                    Row(icon: "user-circle", title: r.author, detail: r.at?.shortAgo) { Text(r.state.replacingOccurrences(of: "_", with: " ")).font(.mono(12)).foregroundStyle(T.ink2) }
                }
            }
        }
        SectionLabel(text: "\(d.files.count) files · +\(d.additions) −\(d.deletions)")
        Card {
            ForEach(Array(d.files.enumerated()), id: \.offset) { i, f in
                if i > 0 { Hairline() }
                HStack(spacing: 8) {
                    Text(f.path).font(.mono(12)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.head)
                    Spacer(minLength: 8)
                    Text("+\(f.added)").font(.mono(12)).foregroundStyle(T.success)
                    Text("−\(f.removed)").font(.mono(12)).foregroundStyle(T.danger)
                }
                .padding(.horizontal, 16).padding(.vertical, 11)
            }
        }
        if d.pr.state == .open {
            SectionLabel(text: "Actions")
            Card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Merge method").font(.sans(13, .semibold)).foregroundStyle(T.ink2)
                    Segmented(
                        options: MergeMethod.allCases.map { ($0, $0 == .merge ? "Merge" : $0.rawValue) },
                        selection: Binding(get: { activeMethod }, set: { method = $0 })
                    )
                }
                .padding(16)
                Hairline(inset: 16)
                Row(icon: "git-branch", title: "Delete branch after merge", detail: d.pr.branch) {
                    Toggle("", isOn: $deleteBranch).labelsHidden().tint(T.toggle)
                }
            }
            VStack(spacing: 10) {
                Button { merge(d) } label: {
                    HStack(spacing: 8) {
                        if busyAction == "merge" { ProgressView().controlSize(.small).tint(T.onAccent) }
                        Text(activeMethod.action)
                    }
                }
                .buttonStyle(.oasis(.primary))
                .disabled(busyAction != nil)
                .needsMac("Merging pull requests")
                .environment(\.machine, workspace.machine)

                Button("Close pull request") { confirmClose = true }
                    .buttonStyle(.oasis(.destructive))
                    .disabled(busyAction != nil)
                    .needsMac("Closing pull requests")
                    .environment(\.machine, workspace.machine)
            }
            .environment(\.fullWidthButtons, true)
        }
        Card {
            Link(destination: url) { Row(icon: "open-new-window", title: "Open on GitHub", detail: "View conversation and review diff on GitHub") { Chevron() } }.buttonStyle(.plain)
        }
    }

    private func merge(_ d: GhPRDetail) {
        guard busyAction == nil else { return }
        busyAction = "merge"
        Task {
            defer { busyAction = nil }
            do {
                try await store.mergeGitHubPR(workspace, repo, number: d.pr.number, method: activeMethod, deleteBranch: deleteBranch)
                store.flash("Merged PR #\(d.pr.number)")
            } catch {
                store.flash(error.localizedDescription, error: true)
            }
        }
    }

    private func close(_ d: GhPRDetail) {
        guard busyAction == nil else { return }
        busyAction = "close"
        Task {
            defer { busyAction = nil }
            do {
                try await store.closeGitHubPR(workspace, repo, number: d.pr.number, deleteBranch: deleteBranch)
                store.flash("Closed PR #\(d.pr.number)")
            } catch {
                store.flash(error.localizedDescription, error: true)
            }
        }
    }
}
