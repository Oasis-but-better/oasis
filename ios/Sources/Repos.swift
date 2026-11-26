import SwiftUI

// The Repos tab: GitHub as seen from the Mac. Live mode reads `repo.overview`, `repo.prs` and `pr.view`
// (docs/protocol.md); demo mode builds plausible stand-ins from the scripted store.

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
    /// Set when an Oasis task opened this PR.
    var oasisPR: Int?
    var oasisTask: Int?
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
    var oasisPR: Int?
    var oasisTask: Int?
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

// MARK: - Hub

/// What the Mac last sent for the Repos tab, by `machine|workspace|repo[|state|number]`. Written by `LiveSync`.
@MainActor
@Observable
final class RepoHub {
    var overviews: [String: RepoOverviewInfo] = [:]
    var pages: [String: PRPage] = [:]
    var details: [String: GhPRDetail] = [:]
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
                    url: j["url"]?.string.flatMap(URL.init(string:)), oasisPR: j["oasis_pr"]?.int, oasisTask: j["oasis_task"]?.int)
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
                                  pr: b["pr"]?.int, oasisPR: b["oasis_pr"]?.int, oasisTask: b["oasis_task"]?.int)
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
}

// MARK: - Reads

extension AppStore {
    /// Asks the Mac for the repo's overview. Demo mode has nothing to ask.
    func loadRepoOverview(_ ws: String, _ repo: String, fresh: Bool = false) {
        guard mode == .live, let live else { return }
        let m = machine(of: ws)
        let key = RepoHub.key(m, ws, repo)
        repoHub.loading.insert(key)
        live.read("repo.overview", .obj(["workspace": .string(ws), "repo": .string(repo), "fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.repoHub.loading.remove(key); self?.repoHub.errors[key] = err
        }
    }

    /// One page of the PR list; `cursor` nil starts again from the top.
    func loadRepoPRs(_ ws: String, _ repo: String, state: PRState, cursor: String? = nil, fresh: Bool = false) {
        guard mode == .live, let live else { return }
        let m = machine(of: ws)
        let key = RepoHub.key(m, ws, repo, state.wire)
        repoHub.loading.insert(key)
        live.read("repo.prs", .obj(["workspace": .string(ws), "repo": .string(repo), "state": .string(state.wire), "cursor": cursor.map { .string($0) }, "fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.repoHub.loading.remove(key); self?.repoHub.errors[key] = err
        }
    }

    func loadGhPR(_ ws: String, _ repo: String, number: Int, fresh: Bool = false) {
        guard mode == .live, let live else { return }
        let m = machine(of: ws)
        let key = RepoHub.key(m, ws, repo, String(number))
        repoHub.loading.insert(key)
        live.read("pr.view", .obj(["workspace": .string(ws), "repo": .string(repo), "number": .number(Double(number)), "fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.repoHub.loading.remove(key); self?.repoHub.errors[key] = err
        }
    }

    func repoOverview(_ ws: String, _ repo: String) -> RepoOverviewInfo? {
        mode == .live ? repoHub.overviews[RepoHub.key(machine(of: ws), ws, repo)] : DemoRepos.overview(self, ws, repo)
    }

    func repoPage(_ ws: String, _ repo: String, _ state: PRState) -> PRPage? {
        mode == .live ? repoHub.pages[RepoHub.key(machine(of: ws), ws, repo, state.wire)] : DemoRepos.page(self, ws, repo, state)
    }

    func ghPRDetail(_ ws: String, _ repo: String, _ number: Int) -> GhPRDetail? {
        mode == .live ? repoHub.details[RepoHub.key(machine(of: ws), ws, repo, String(number))] : DemoRepos.detail(self, ws, repo, number)
    }
}

extension PRState {
    var wire: String { switch self { case .open: "open"; case .merged: "merged"; case .closed: "closed" } }
}

// MARK: - Demo data

/// Demo mode's repo data: the scripted Oasis PRs plus a few from other people, so the tab reads like a real repo.
@MainActor
enum DemoRepos {
    private static func ago(_ hours: Double) -> Date { Date().addingTimeInterval(-hours * 3600) }

    private static func oasisRows(_ store: AppStore, _ ws: String, _ repo: String) -> [GhPR] {
        let first = store.workspace(ws)?.allRepos.first
        return store.prs(in: ws).filter { ($0.repo ?? first) == repo }.map { p in
            GhPR(number: p.number ?? p.id, title: p.title, author: store.github, state: p.state, branch: p.branch, updatedAt: ago(Double(p.id % 7) + 1),
                 checks: p.state == .open ? (p.githubChecks ?? "passing") : nil, review: p.review, url: p.url, oasisPR: p.id, oasisTask: p.taskID)
        }
    }

    private static func others(_ store: AppStore, _ repo: String) -> [GhPR] {
        let top = store.prs.map { $0.number ?? $0.id }.max() ?? 50
        let name = repo.repoName
        return [
            GhPR(number: top + 3, title: "Tighten the README setup steps", author: "maya", state: .open, branch: "docs/setup-steps", updatedAt: ago(5), checks: "passing", review: "review_required"),
            GhPR(number: top + 2, title: "Bump dependencies for \(name)", author: "dependabot[bot]", state: .open, branch: "dependabot/weekly", updatedAt: ago(30), checks: "pending"),
            GhPR(number: top - 9, title: "Fix a typo in the onboarding copy", author: "maya", state: .merged, branch: "fix/onboarding-typo", updatedAt: ago(70)),
            GhPR(number: top - 13, title: "Try a new empty state", author: "sam", state: .closed, branch: "exp/empty-state", updatedAt: ago(240)),
        ]
    }

    private static func all(_ store: AppStore, _ ws: String, _ repo: String) -> [GhPR] {
        (oasisRows(store, ws, repo) + others(store, repo)).sorted { $0.number > $1.number }
    }

    static func overview(_ store: AppStore, _ ws: String, _ repo: String) -> RepoOverviewInfo {
        let rows = all(store, ws, repo)
        let open = rows.filter { $0.state == .open }
        var o = RepoOverviewInfo(repo: repo)
        o.url = URL(string: "https://github.com/\(repo)")
        o.prs = Array(open.prefix(5))
        o.counts = (open.count, rows.filter { $0.state == .merged }.count + 14, rows.filter { $0.state == .closed }.count + 2)
        let first = store.workspace(ws)?.allRepos.first
        let tasks = store.tasks(in: ws).filter { ($0.repo ?? first) == repo }
        var branches = [RepoBranchInfo(name: "main", subject: "feat(plates): plate math for kg and lb", date: ago(1), isDefault: true, current: true)]
        for t in tasks {
            if case .merged = t.status { continue }
            let pr = open.first { $0.branch == t.branch }
            branches.append(RepoBranchInfo(name: t.branch, subject: t.title, date: ago(Double(t.id % 5) + 0.5), ahead: 2 + t.id % 3, behind: 0, presence: pr == nil ? .local : .both,
                                           pr: pr?.number, oasisPR: pr?.oasisPR, oasisTask: t.id))
        }
        branches.append(RepoBranchInfo(name: "docs/setup-steps", subject: "Tighten the README setup steps", date: ago(5), ahead: 1, behind: 2, presence: .remote, pr: open.first { $0.branch == "docs/setup-steps" }?.number))
        branches.append(RepoBranchInfo(name: "wip/scratch", subject: "Try plate rounding", date: ago(48), ahead: 1, behind: 4, presence: .local))
        o.branches = branches
        o.commits = [
            RepoCommitInfo(sha: "a41c9e2", subject: "feat(plates): plate math for kg and lb", author: store.github, date: ago(1)),
            RepoCommitInfo(sha: "7be0f13", subject: "fix(review): handle an empty week", author: store.github, date: ago(48)),
            RepoCommitInfo(sha: "3d90b6a", subject: "Fix a typo in the onboarding copy", author: "maya", date: ago(70)),
            RepoCommitInfo(sha: "c18e2f4", subject: "chore: bump the toolchain", author: "dependabot[bot]", date: ago(150)),
            RepoCommitInfo(sha: "90ab11d", subject: "feat(sets): remember the last rest time", author: store.github, date: ago(200)),
        ]
        o.readAt = Date()
        return o
    }

    static func page(_ store: AppStore, _ ws: String, _ repo: String, _ state: PRState) -> PRPage {
        PRPage(prs: all(store, ws, repo).filter { $0.state == state }, next: nil, loaded: true)
    }

    static func detail(_ store: AppStore, _ ws: String, _ repo: String, _ number: Int) -> GhPRDetail? {
        guard let pr = all(store, ws, repo).first(where: { $0.number == number }) else { return nil }
        var d = GhPRDetail(pr: pr)
        d.body = "Small change from \(pr.author). See the diff for the details."
        d.additions = 14; d.deletions = 3
        d.files = [("README.md", 12, 3), ("docs/setup.md", 2, 0)]
        d.checkRuns = [("build", pr.checks == "pending" ? "pending" : "passing", nil), ("lint", "passing", nil)]
        if pr.review == "approved" { d.reviews = [(store.github, "approved", ago(2))] }
        return d
    }
}

// MARK: - Helpers

func checksColor(_ c: String?) -> Color {
    switch c { case "passing": T.success; case "failing": T.danger; case "pending": T.warning; default: T.ink3 }
}

extension Date {
    var shortAgo: String { formatted(.relative(presentation: .numeric, unitsStyle: .abbreviated)) }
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
                if pr.oasisPR != nil { Tag(text: "Oasis", color: T.accent) }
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

/// One repo, or a workspace folder of several. With several repos, "All" lists each repo's state and a tap opens one;
/// a single repo shows its pull requests, branches and commits straight away.
struct RepoView: View {
    @Environment(AppStore.self) private var store
    let ws: Workspace
    @State private var picked: String?

    var body: some View {
        Page {
            if ws.isMultiRepo {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        chip("All", on: picked == nil) { picked = nil }
                        ForEach(ws.allRepos, id: \.self) { r in chip(r.repoName, on: picked == r) { picked = r } }
                    }
                    .padding(.horizontal, 2)
                }
                .scrollClipDisabled()
            }
            if let repo = picked ?? (ws.isMultiRepo ? nil : ws.allRepos[0]) {
                RepoDetail(ws: ws, repo: repo).id(repo)
            } else {
                Card {
                    ForEach(Array(ws.allRepos.enumerated()), id: \.element) { i, r in
                        if i > 0 { Hairline() }
                        Button { withAnimation(.snappy) { picked = r } } label: { RepoSummaryRow(ws: ws, repo: r) }.buttonStyle(.plain)
                    }
                    Hairline()
                    Link(destination: URL(string: "https://github.com")!) { Row(icon: "open-new-window", title: "Open GitHub") { Chevron() } }.buttonStyle(.plain)
                }
            }
        }
        .animation(.snappy, value: picked)
    }

    private func chip(_ title: String, on: Bool, action: @escaping () -> Void) -> some View {
        Button { withAnimation(.snappy) { action() } } label: {
            Text(title).font(.sans(14, on ? .semibold : .regular)).foregroundStyle(on ? T.onAccent : T.ink)
                .padding(.horizontal, 14).frame(height: 34)
                .background(on ? T.accent : T.well, in: Capsule())
        }
        .buttonStyle(.plain)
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
        let o = store.repoOverview(ws.id, repo)
        Row(icon: "github", title: repo.repoName, detail: o.map { "\($0.counts?.open ?? $0.prs.count) open PRs" }) {
            if let o { Text(repoStatusLine(o.status)).font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1) } else { ProgressView().controlSize(.small) }
        }
        .task { store.loadRepoOverview(ws.id, repo) }
    }
}

private struct RepoDetail: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @Environment(\.openURL) private var openURL
    let ws: Workspace
    let repo: String
    @State private var allBranches = false

    private var key: String { RepoHub.key(store.machine(of: ws.id), ws.id, repo) }
    private let branchPreview = 8

    var body: some View {
        let o = store.repoOverview(ws.id, repo)
        VStack(alignment: .leading, spacing: 26) {
            header(o)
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
                    } else if store.mode == .live && store.link(of: store.machine(of: ws.id)) != .live {
                        Text("Waiting for your Mac").font(.sans(15)).foregroundStyle(T.ink2)
                    } else {
                        HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the repo on your Mac").font(.sans(15)).foregroundStyle(T.ink2) }
                    }
                }
            }
        }
        .task(id: key) {
            store.loadRepoOverview(ws.id, repo)
            store.repoHub.watch(key) { store.loadRepoOverview(ws.id, repo, fresh: true) }
        }
        .onDisappear { store.repoHub.unwatch(key) }
    }

    private func header(_ o: RepoOverviewInfo?) -> some View {
        let running = store.tasks(in: ws.id).filter { ($0.repo ?? ws.allRepos[0]) == repo && $0.status.isLive }.count
        let url = o?.url ?? URL(string: "https://github.com/\(repo)")!
        return Card {
            Row(icon: "github", title: ws.isMultiRepo ? repo.repoName : repo,
                detail: o.flatMap { $0.defaultBehind > 0 ? "Checkout is \($0.defaultBehind) commit\($0.defaultBehind == 1 ? "" : "s") behind origin" : nil }) {
                if let o { Text(repoStatusLine(o.status) + (running > 0 ? " · \(running) worker\(running == 1 ? "" : "s")" : "")).font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1) }
            }
            Hairline()
            Button { push(.files(workspace: ws.id, path: ws.dir(of: repo))) } label: { Row(icon: "folder", title: "Browse files") { Chevron() } }.buttonStyle(.plain)
            Hairline()
            Button { push(.commitGraph(workspace: ws.id, repo: repo)) } label: { Row(icon: "git-merge", title: "Commit graph", detail: "Every branch, as a tree") { Chevron() } }.buttonStyle(.plain)
            Hairline()
            Link(destination: url) { Row(icon: "open-new-window", title: "Open on GitHub") { Chevron() } }.buttonStyle(.plain)
        }
    }

    private func open(_ pr: GhPR) {
        if let id = pr.oasisPR, store.pr(id) != nil { push(.pr(id)) } else { push(.ghPR(workspace: ws.id, repo: repo, number: pr.number)) }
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
                    Button { push(.repoPRs(workspace: ws.id, repo: repo)) } label: {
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
        if let id = b.oasisPR, store.pr(id) != nil { push(.pr(id)) }
        else if let n = b.pr { push(.ghPR(workspace: ws.id, repo: repo, number: n)) }
        else if let t = b.oasisTask, store.task(t) != nil { push(.task(t)) }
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
                            Text([c.sha, c.author, c.date?.shortAgo].compactMap { $0 }.joined(separator: " · ")).font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1)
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
                    Text(branch.name).font(.mono(13, .medium)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                    if branch.isDefault { Tag(text: "default", color: T.accent) }
                    if branch.current && !branch.isDefault { Tag(text: "checked out", color: T.accent) }
                    switch branch.presence {
                    case .local: Tag(text: "local only", color: T.warning)
                    case .remote: Tag(text: "remote only", color: T.ink2)
                    case .both: EmptyView()
                    }
                }
                if !branch.subject.isEmpty { Text(branch.subject).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1) }
                if let sync = syncText { Text(sync).font(.mono(11)).foregroundStyle(T.ink3) }
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 4) {
                if let n = branch.pr { Text("#\(n)").font(.mono(12, .medium)).foregroundStyle(T.accent) }
                if branch.oasisTask != nil { Tag(text: "Oasis", color: T.accent) }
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
    let workspace: String
    let repo: String
    @State private var state: PRState = .open

    private var key: String { RepoHub.key(store.machine(of: workspace), workspace, repo, state.wire) }
    private var watchKey: String { RepoHub.key("prs", store.machine(of: workspace), workspace, repo) }

    var body: some View {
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
                        if let err = store.repoHub.errors[key] { Text(err).font(.sans(15)).foregroundStyle(T.ink2) }
                        else { HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading from your Mac").font(.sans(15)).foregroundStyle(T.ink2) } }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
        }
        .background(T.canvas)
        .refreshable { await store.refreshLive() }
        .task(id: state) {
            store.loadRepoPRs(workspace, repo, state: state)
            store.repoHub.watch(watchKey) { store.loadRepoPRs(workspace, repo, state: state, fresh: true) }
        }
        .onDisappear { store.repoHub.unwatch(watchKey) }
        .floatingHeader { BackButton() } center: { HeaderTitle(title: "Pull requests", subtitle: repo.repoName) } trailing: { HeaderSpacer() }
    }

    private func open(_ pr: GhPR) {
        if let id = pr.oasisPR, store.pr(id) != nil { push(.pr(id)) } else { push(.ghPR(workspace: workspace, repo: repo, number: pr.number)) }
    }
}

// MARK: - A pull request nobody here opened

/// Read-only: Merge and Close act on Oasis's own PR ids, so a PR from anyone else is reviewed on GitHub.
struct GhPRDetailView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openURL) private var openURL
    let workspace: String
    let repo: String
    let number: Int

    private var key: String { RepoHub.key(store.machine(of: workspace), workspace, repo, String(number)) }
    private var url: URL { store.ghPRDetail(workspace, repo, number)?.pr.url ?? URL(string: "https://github.com/\(repo)/pull/\(number)")! }

    var body: some View {
        Group {
            if let d = store.ghPRDetail(workspace, repo, number) {
                Page { content(d) }
            } else {
                EmptyState(icon: "git-pull-request", title: store.repoHub.errors[key] == nil ? "Reading PR #\(number)" : "Not available",
                           detail: store.repoHub.errors[key] ?? "Asking your Mac for it.")
            }
        }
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
            Card(padding: 16) {
                Text((try? AttributedString(markdown: d.body, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(d.body))
                    .font(.sans(15)).foregroundStyle(T.ink).lineSpacing(3)
            }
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
        Card {
            Link(destination: url) { Row(icon: "open-new-window", title: "Open on GitHub", detail: "Merge, close and review there") { Chevron() } }.buttonStyle(.plain)
        }
    }
}
