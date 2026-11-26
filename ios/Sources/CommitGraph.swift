import SwiftUI

// A repo's history as a graph, the way an IDE shows it: every local and remote branch, one row per commit, lanes
// drawn per row so lines meet across rows. Live mode reads `repo.graph` a page at a time and `repo.commit` for one
// commit (docs/protocol.md); demo mode builds a plausible history.

// MARK: - Model

struct GraphCommitInfo: Identifiable, Hashable {
    var id: String { sha }
    let sha: String
    var parents: [String]
    var subject: String
    var author: String
    var date: Date?
    var refs: [String]
    var short: String { String(sha.prefix(7)) }
}

struct GraphPage {
    var commits: [GraphCommitInfo] = []
    var head: String?
    var next: String?
    var readAt: Date?
}

struct CommitDetailInfo {
    var sha: String
    var parents: [String]
    var author: String
    var email: String
    var date: Date?
    var message: String
    var refs: [String]
    var files: [FileChange]
}

@MainActor
@Observable
final class GraphHub {
    /// Pages joined in order, by `machine|workspace|repo`.
    var graphs: [String: GraphPage] = [:]
    var commits: [String: CommitDetailInfo] = [:]
    var errors: [String: String] = [:]
    var loading: Set<String> = []

    static func key(_ parts: String...) -> String { parts.joined(separator: "|") }

    static func refs(_ j: JSON?) -> [String] { (j?.array ?? []).compactMap(\.string) }

    func apply(page v: JSON, id: String, machine: String) {
        guard let ws = v["workspace"]?.string, let repo = v["repo"]?.string else { return }
        let key = Self.key(machine, ws, repo)
        let rows = (v["commits"]?.array ?? []).compactMap { c -> GraphCommitInfo? in
            guard let sha = c["sha"]?.string else { return nil }
            return GraphCommitInfo(sha: sha, parents: (c["parents"]?.array ?? []).compactMap(\.string), subject: c["subject"]?.string ?? "",
                                   author: c["author"]?.string ?? "", date: c["date"]?.string.flatMap(Wire.date), refs: Self.refs(c["refs"]))
        }
        let first = id.hasSuffix("|0")
        var page = first ? GraphPage() : (graphs[key] ?? GraphPage())
        let seen = Set(page.commits.map(\.sha))
        page.commits += rows.filter { !seen.contains($0.sha) }
        page.head = v["head"]?.string
        page.next = v["next_cursor"]?.string
        page.readAt = v["read_at"]?.string.flatMap(Wire.date)
        graphs[key] = page
        loading.remove(key)
        errors[key] = nil
    }

    func apply(commit v: JSON, machine: String) {
        guard let ws = v["workspace"]?.string, let repo = v["repo"]?.string, let sha = v["sha"]?.string else { return }
        let files = (v["files"]?.array ?? []).compactMap { f in
            f["path"]?.string.map { FileChange(path: $0, added: f["added"]?.int ?? 0, removed: f["removed"]?.int ?? 0, diff: f["diff"]?.array?.compactMap(\.string) ?? []) }
        }
        let d = CommitDetailInfo(sha: sha, parents: (v["parents"]?.array ?? []).compactMap(\.string), author: v["author"]?.string ?? "", email: v["email"]?.string ?? "",
                                 date: v["date"]?.string.flatMap(Wire.date), message: v["message"]?.string ?? "", refs: Self.refs(v["refs"]), files: files)
        commits[Self.key(machine, ws, repo, sha)] = d
        // A short sha asked for files under its full one too.
        commits[Self.key(machine, ws, repo, String(sha.prefix(7)))] = d
    }
}

extension AppStore {
    func loadGraph(_ ws: String, _ repo: String, cursor: String? = nil, fresh: Bool = false) {
        guard mode == .live, let live else { return }
        let m = machine(of: ws)
        let key = GraphHub.key(m, ws, repo)
        if cursor != nil && graphHub.loading.contains(key) { return }
        graphHub.loading.insert(key)
        live.read("repo.graph", .obj(["workspace": .string(ws), "repo": .string(repo), "cursor": cursor.map { .string($0) }, "fresh": fresh ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.graphHub.loading.remove(key); self?.graphHub.errors[key] = err
        }
    }

    func loadCommit(_ ws: String, _ repo: String, _ sha: String) {
        guard mode == .live, let live else { return }
        let m = machine(of: ws)
        live.read("repo.commit", .obj(["workspace": .string(ws), "repo": .string(repo), "sha": .string(sha)]), machine: m) { [weak self] err in
            self?.graphHub.errors[GraphHub.key(m, ws, repo, sha)] = err
        }
    }

    func graph(_ ws: String, _ repo: String) -> GraphPage? {
        mode == .live ? graphHub.graphs[GraphHub.key(machine(of: ws), ws, repo)] : DemoGraph.page(self, ws, repo)
    }

    func commitDetail(_ ws: String, _ repo: String, _ sha: String) -> CommitDetailInfo? {
        mode == .live ? graphHub.commits[GraphHub.key(machine(of: ws), ws, repo, sha)] : DemoGraph.detail(self, ws, repo, sha)
    }
}

// MARK: - Lanes

/// One row's drawing: the commit's lane, and the lines through the top and bottom halves of the row.
struct GraphRowLayout: Hashable {
    struct Edge: Hashable { let from: Int; let to: Int; let color: Int }
    let lane: Int
    let color: Int
    let top: [Edge]
    let bottom: [Edge]
    let width: Int
    let merge: Bool
}

enum GraphLayout {
    /// Lanes as an IDE draws them: a commit takes the lane that expects it (or a free one); its first parent keeps
    /// the lane, other parents join a lane that expects them or open a new one. Colors follow the lane.
    static func rows(_ commits: [GraphCommitInfo]) -> [GraphRowLayout] {
        var lanes: [String?] = []
        var colors: [Int] = []
        var nextColor = 0
        var out: [GraphRowLayout] = []
        func freeSlot(avoid: Int? = nil) -> Int {
            if let i = lanes.indices.first(where: { lanes[$0] == nil && $0 != avoid }) { return i }
            lanes.append(nil); colors.append(0); return lanes.count - 1
        }
        for c in commits {
            var idx = lanes.firstIndex(where: { $0 == c.sha }) ?? -1
            if idx < 0 { idx = freeSlot(); colors[idx] = nextColor; nextColor += 1 }
            var top: [GraphRowLayout.Edge] = []
            for (i, s) in lanes.enumerated() where s != nil {
                top.append(.init(from: i, to: s == c.sha ? idx : i, color: colors[i]))
            }
            for i in lanes.indices where lanes[i] == c.sha { lanes[i] = nil }
            let color = colors[idx]
            var targets: [Int] = []
            if let first = c.parents.first {
                lanes[idx] = first
                targets.append(idx)
                for p in c.parents.dropFirst() {
                    if let j = lanes.firstIndex(where: { $0 == p }) { targets.append(j) }
                    else { let j = freeSlot(avoid: idx); lanes[j] = p; colors[j] = nextColor; nextColor += 1; targets.append(j) }
                }
            }
            var bottom: [GraphRowLayout.Edge] = targets.map { .init(from: idx, to: $0, color: $0 == idx ? color : colors[$0]) }
            for (i, s) in lanes.enumerated() where s != nil && !targets.contains(i) { bottom.append(.init(from: i, to: i, color: colors[i])) }
            while let last = lanes.last, last == nil { lanes.removeLast(); colors.removeLast() }
            let width = max(idx + 1, (top + bottom).map { max($0.from, $0.to) + 1 }.max() ?? 1)
            out.append(.init(lane: idx, color: color, top: top, bottom: bottom, width: width, merge: c.parents.count > 1))
        }
        return out
    }

    static let palette: [Color] = [T.accent, T.merged, T.success, T.warning, T.danger, T.codeInk]
    static func color(_ i: Int) -> Color { palette[i % palette.count] }
}

private struct LaneCanvas: View {
    let row: GraphRowLayout
    let lanes: Int
    static let step: CGFloat = 14
    static let maxLanes = 10

    var body: some View {
        Canvas { ctx, size in
            let h = size.height, mid = h / 2
            func x(_ i: Int) -> CGFloat { 10 + CGFloat(min(i, Self.maxLanes - 1)) * Self.step }
            func line(_ from: CGPoint, _ to: CGPoint, _ c: Int) {
                var p = Path()
                p.move(to: from)
                if from.x == to.x { p.addLine(to: to) }
                else { p.addCurve(to: to, control1: CGPoint(x: from.x, y: (from.y + to.y) / 2), control2: CGPoint(x: to.x, y: (from.y + to.y) / 2)) }
                ctx.stroke(p, with: .color(GraphLayout.color(c)), style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
            }
            for e in row.top { line(CGPoint(x: x(e.from), y: 0), CGPoint(x: x(e.to), y: mid), e.color) }
            for e in row.bottom { line(CGPoint(x: x(e.from), y: mid), CGPoint(x: x(e.to), y: h), e.color) }
            let r: CGFloat = row.merge ? 4.5 : 4
            let dot = Path(ellipseIn: CGRect(x: x(row.lane) - r, y: mid - r, width: r * 2, height: r * 2))
            ctx.fill(dot, with: .color(row.merge ? T.card : GraphLayout.color(row.color)))
            ctx.stroke(dot, with: .color(GraphLayout.color(row.color)), lineWidth: row.merge ? 2 : 1)
        }
        .frame(width: 10 + CGFloat(min(lanes, Self.maxLanes)) * Self.step)
        .accessibilityHidden(true)
    }
}

/// A ref as a chip: the checked-out branch, a local branch, a remote branch or a tag.
struct RefChip: View {
    let ref: String
    var body: some View {
        let (text, color, icon): (String, Color, String) =
            ref.hasPrefix("HEAD -> ") ? (String(ref.dropFirst(8)), T.accent, "git-branch")
            : ref.hasPrefix("tag: ") ? (String(ref.dropFirst(5)), T.warning, "check-circle")
            : ref == "HEAD" ? ("HEAD", T.accent, "git-commit")
            : ref.contains("/") ? (ref, T.ink2, "cloud-sync")
            : (ref, T.success, "git-branch")
        HStack(spacing: 4) {
            Icon(icon, size: 11, color: color)
            Text(text).font(.mono(11)).foregroundStyle(color).lineLimit(1)
        }
        .padding(.horizontal, 7).padding(.vertical, 2)
        .background(color.opacity(0.12), in: Capsule())
    }
}

// MARK: - Graph view

struct CommitGraphView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let workspace: String
    let repo: String

    private var key: String { GraphHub.key(store.machine(of: workspace), workspace, repo) }

    var body: some View {
        let page = store.graph(workspace, repo)
        ScrollView {
            if let page {
                let layout = GraphLayout.rows(page.commits)
                let lanes = min(layout.map(\.width).max() ?? 1, LaneCanvas.maxLanes)
                LazyVStack(spacing: 0) {
                    ForEach(Array(page.commits.enumerated()), id: \.element.id) { i, c in
                        Button { push(.commit(workspace: workspace, repo: repo, sha: c.sha)) } label: {
                            HStack(spacing: 6) {
                                LaneCanvas(row: layout[i], lanes: lanes)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(c.subject).font(.sans(14.5)).foregroundStyle(T.ink).lineLimit(2)
                                    if !c.refs.isEmpty {
                                        HStack(spacing: 5) {
                                            ForEach(c.refs.prefix(2), id: \.self) { RefChip(ref: $0) }
                                            if c.refs.count > 2 { Text("+\(c.refs.count - 2)").font(.mono(11)).foregroundStyle(T.ink3) }
                                        }
                                    }
                                    Text([c.short, c.author, c.date?.shortAgo].compactMap { $0 }.joined(separator: " · ")).font(.mono(11.5)).foregroundStyle(T.ink2).lineLimit(1)
                                }
                                .padding(.vertical, 8)
                                Spacer(minLength: 0)
                            }
                            .frame(minHeight: 54)
                            .padding(.trailing, 12)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button { UIPasteboard.general.string = c.sha } label: { Label("Copy SHA", systemImage: "doc.on.doc") }
                        }
                        .onAppear { if let next = page.next, i >= page.commits.count - 10 { store.loadGraph(workspace, repo, cursor: next) } }
                    }
                    if page.next != nil { ProgressView().controlSize(.small).padding(14) }
                }
                .padding(.vertical, 8)
                .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
            } else {
                Card(padding: 16) {
                    if let err = store.graphHub.errors[key] { Text(err).font(.sans(15)).foregroundStyle(T.ink2) }
                    else { HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the history on your Mac").font(.sans(15)).foregroundStyle(T.ink2) } }
                }
                .padding(16)
            }
        }
        .background(T.canvas)
        .refreshable { store.loadGraph(workspace, repo, fresh: true) }
        .task { if store.graph(workspace, repo) == nil { store.loadGraph(workspace, repo) } }
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: "Commit graph", subtitle: [repo.repoName, page?.head].compactMap { $0 }.joined(separator: " · "))
        } trailing: { HeaderSpacer() }
    }
}

// MARK: - One commit

struct CommitDetailView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let workspace: String
    let repo: String
    let sha: String
    @State private var open: Set<String> = []

    var body: some View {
        let d = store.commitDetail(workspace, repo, sha)
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                if let d {
                    Card(padding: 16) {
                        VStack(alignment: .leading, spacing: 10) {
                            if !d.refs.isEmpty {
                                FlowChips(refs: d.refs)
                            }
                            Text(d.message).font(.sans(16)).foregroundStyle(T.ink).textSelection(.enabled)
                            Text([d.author, d.date.map { $0.formatted(date: .abbreviated, time: .shortened) }].compactMap { $0 }.joined(separator: " · "))
                                .font(.sans(13)).foregroundStyle(T.ink2)
                        }
                    }
                    Card {
                        Row(icon: "git-commit", title: String(d.sha.prefix(12)), detail: "Commit") {
                            Button { UIPasteboard.general.string = d.sha } label: { Icon("copy", size: 18, color: T.ink3) }.accessibilityLabel("Copy SHA")
                        }
                        ForEach(d.parents, id: \.self) { p in
                            Hairline()
                            Button { push(.commit(workspace: workspace, repo: repo, sha: p)) } label: {
                                Row(icon: "git-merge", title: String(p.prefix(12)), detail: d.parents.count > 1 ? "Parent \((d.parents.firstIndex(of: p) ?? 0) + 1)" : "Parent") { Chevron() }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    files(d)
                } else {
                    Card(padding: 16) {
                        if let err = store.graphHub.errors[GraphHub.key(store.machine(of: workspace), workspace, repo, sha)] { Text(err).font(.sans(15)).foregroundStyle(T.ink2) }
                        else { HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the commit").font(.sans(15)).foregroundStyle(T.ink2) } }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
        }
        .background(T.canvas)
        .task { if store.commitDetail(workspace, repo, sha) == nil { store.loadCommit(workspace, repo, sha) } }
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: String(sha.prefix(7)), subtitle: d.map { "\($0.files.count) file\($0.files.count == 1 ? "" : "s") changed" })
        } trailing: { HeaderSpacer() }
    }

    private func files(_ d: CommitDetailInfo) -> some View {
        VStack(alignment: .leading, spacing: 26) {
            SectionLabel(text: "Files")
            Card {
                if d.files.isEmpty { Text("No file changes").font(.sans(15)).foregroundStyle(T.ink2).padding(16) }
                ForEach(Array(d.files.enumerated()), id: \.element.path) { i, f in
                    if i > 0 { Hairline(inset: 16) }
                    Button { withAnimation(.snappy) { if open.contains(f.path) { open.remove(f.path) } else { open.insert(f.path) } } } label: {
                        HStack(spacing: 8) {
                            Icon("page", size: 16).frame(width: 18)
                            Text(f.path).font(.mono(13)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                            Spacer()
                            Text("+\(f.added)").font(.mono(12)).foregroundStyle(T.success)
                            Text("−\(f.removed)").font(.mono(12)).foregroundStyle(T.danger)
                            Icon("nav-arrow-down", size: 14, color: T.ink3).rotationEffect(.degrees(open.contains(f.path) ? 180 : 0))
                        }
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    if open.contains(f.path) {
                        ScrollView(.horizontal) {
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(f.diff.enumerated()), id: \.offset) { _, line in
                                    let add = line.hasPrefix("+"), del = line.hasPrefix("-")
                                    Text(line.isEmpty ? " " : line).font(.mono(11.5))
                                        .foregroundStyle(add ? T.success : (del ? T.danger : T.ink))
                                        .fixedSize()
                                        .padding(.horizontal, 10).padding(.vertical, 2)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(add ? T.success.opacity(0.1) : (del ? T.danger.opacity(0.1) : .clear))
                                }
                            }
                        }
                        .padding(.bottom, 8)
                    }
                }
            }
        }
    }
}

private struct FlowChips: View {
    let refs: [String]
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) { ForEach(refs, id: \.self) { RefChip(ref: $0) } }
        }
    }
}

// MARK: - Demo data

/// Demo mode's history: main with two merged feature branches, one open branch and its remote.
@MainActor
enum DemoGraph {
    private static func ago(_ h: Double) -> Date { Date().addingTimeInterval(-h * 3600) }

    private static func commits(_ repo: String) -> [GraphCommitInfo] {
        func sha(_ n: Int) -> String { String(repeating: String(format: "%02x", (n * 37 + repo.count) % 256), count: 20) }
        let spec: [(Int, [Int], String, String, [String])] = [
            (1, [2, 3], "Merge branch 'feat/plates'", "you", ["HEAD -> main", "origin/main"]),
            (3, [5], "Round plate math to 2.5 kg", "maya", ["feat/plates", "origin/feat/plates"]),
            (2, [4], "Tighten the README setup steps", "you", []),
            (4, [5], "Bump dependencies", "dependabot[bot]", []),
            (5, [6, 7], "Merge branch 'fix/rest-timer'", "you", ["tag: v1.2.0"]),
            (7, [8], "Keep the rest timer running in the background", "you", []),
            (6, [9], "Onboarding copy fix", "maya", []),
            (8, [9], "Add a failing test for the timer reset", "you", []),
            (9, [10], "Weekly stats screen", "you", ["tag: v1.1.0"]),
            (12, [10], "Try plate rounding", "you", ["wip/scratch"]),
            (10, [11], "Track sets per exercise", "you", []),
            (11, [], "Initial commit", "you", []),
        ]
        return spec.enumerated().map { i, s in
            GraphCommitInfo(sha: sha(s.0), parents: s.1.map(sha), subject: s.2, author: s.3, date: ago(Double(i) * 9 + 1), refs: s.4)
        }
    }

    static func page(_ store: AppStore, _ ws: String, _ repo: String) -> GraphPage {
        GraphPage(commits: commits(repo), head: "main", next: nil, readAt: Date())
    }

    static func detail(_ store: AppStore, _ ws: String, _ repo: String, _ sha: String) -> CommitDetailInfo? {
        guard let c = commits(repo).first(where: { $0.sha == sha || $0.sha.hasPrefix(sha) }) else { return nil }
        let files = c.parents.count > 1 ? [] : [
            FileChange(path: "Sources/Plates.swift", added: 3, removed: 1, diff: ["@@ -8,7 +8,9 @@ struct Plates {", "     func load(for total: Double) -> [Double] {", "-        var left = total / 2", "+        // Round to the nearest 2.5 kg first.", "+        let rounded = (total / 2.5).rounded() * 2.5", "+        var left = (rounded - bar) / 2", "         return plates.compactMap { p in"]),
            FileChange(path: "Tests/PlatesTests.swift", added: 6, removed: 0, diff: ["@@ -0,0 +1,6 @@", "+import XCTest", "+", "+final class PlatesTests: XCTestCase {", "+    func testRounds() { XCTAssertEqual(Plates().load(for: 61).reduce(0, +), 20) }", "+}", "+"]),
        ]
        return CommitDetailInfo(sha: c.sha, parents: c.parents, author: c.author, email: "\(c.author)@example.com", date: c.date,
                                message: c.subject + (c.parents.count > 1 ? "" : "\n\nKeeps the plate math in one place and adds a test for it."), refs: c.refs, files: files)
    }
}
