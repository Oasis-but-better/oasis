import SwiftUI

/// The Workspace lane: today's Repos screen, then Git, Files and Terminal entry points and the Agents section.
struct WorkspaceLane: View {
    @Environment(Nav.self) private var nav
    let ws: Workspace
    @Binding var selectedRepo: String?
    @Binding var sheet: WorkspaceSheet?

    var body: some View {
        @Bindable var nav = nav
        VStack(spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(WorkspaceTab.allCases, id: \.self) { t in
                        Chip(title: t.title, on: nav.wsTab == t) { nav.wsTab = t }
                    }
                }
                .padding(.horizontal, 16)
            }
            .padding(.bottom, 8)
            Group {
                switch nav.wsTab {
                case .repos: WorkspaceReposTab(ws: ws, selectedRepo: $selectedRepo, sheet: $sheet)
                case .git: GitTab(ws: ws)
                case .files: FilesTab(ws: ws)
                case .terminal: TerminalTab(ws: ws)
                case .agents: AgentsTab(ws: ws)
                }
            }
            .id("\(ws.id)-\(nav.wsTab.rawValue)")
        }
    }
}

/// Recent commits per repo, with a way into the full graph.
private struct GitTab: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace

    var body: some View {
        let repos = ws.allRepos.filter { $0 != "local" && !$0.hasPrefix("local/") }
        Page(spacing: 22) {
            if repos.isEmpty {
                EmptyState(icon: "git-commit", title: "No git history here", detail: "This workspace has no repository yet. Attach one under Repos.")
            }
            ForEach(repos, id: \.self) { repo in
                let o = store.repoOverview(ws.id, repo)
                VStack(alignment: .leading, spacing: 14) {
                    SectionLabel(text: repo.repoName)
                    Card {
                        if let o {
                            ForEach(Array(o.commits.prefix(6).enumerated()), id: \.element.id) { i, c in
                                if i > 0 { Hairline(inset: 16) }
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(c.subject).font(.sans(15)).foregroundStyle(T.ink).lineLimit(2)
                                    Text([String(c.sha.prefix(7)), c.author, c.date?.shortAgo].compactMap { $0 }.joined(separator: " · "))
                                        .font(.mono(11.5)).foregroundStyle(T.ink2).lineLimit(1)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 16).padding(.vertical, 11)
                            }
                            Hairline(inset: 0)
                        } else {
                            HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the history on your Mac").font(.sans(15)).foregroundStyle(T.ink2) }
                                .padding(16)
                        }
                        Button { push(.commitGraph(workspace: ws.id, repo: repo)) } label: {
                            Row(icon: "git-commit", title: "Commit graph", detail: o.map { repoStatusLine($0.status) }, detailLines: nil) { Chevron() }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .task { store.loadRepoOverview(ws.id, repo) }
            }
        }
    }
}

/// The workspace root, one level, with the full browser behind it.
private struct FilesTab: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace

    var body: some View {
        let f = store.folder(ws.id, "", hidden: false)
        Page(spacing: 18) {
            Card {
                if let f {
                    let rows = f.entries.sorted { ($0.kind == .dir ? 0 : 1, $0.name.lowercased()) < ($1.kind == .dir ? 0 : 1, $1.name.lowercased()) }
                    ForEach(Array(rows.prefix(14).enumerated()), id: \.element.id) { i, e in
                        if i > 0 { Hairline() }
                        Button { push(e.kind == .dir ? .files(workspace: ws.id, path: e.name) : .file(workspace: ws.id, path: e.name)) } label: {
                            HStack(spacing: 14) {
                                Icon(FileLook.icon(e), size: 20).frame(width: 22)
                                Text(e.name).font(.sans(16)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                                Spacer(minLength: 8)
                                if e.kind == .dir { Chevron() }
                            }
                            .padding(.horizontal, 16).padding(.vertical, 12).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    Hairline()
                } else {
                    HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the folder on your Mac").font(.sans(15)).foregroundStyle(T.ink2) }
                        .padding(16)
                }
                Button { push(.files(workspace: ws.id, path: "")) } label: {
                    Row(icon: "folder", title: "Browse all files", detail: ws.folder.abbreviatingHome) { Chevron() }
                }
                .buttonStyle(.plain)
            }
        }
        .task { store.loadFolder(ws.id, "", hidden: false) }
    }
}

private struct TerminalTab: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace

    var body: some View {
        Page {
            Card {
                Button { push(.terminal(workspace: ws.id)) } label: {
                    Row(icon: "terminal", title: "Open terminal", detail: "A real shell on \(store.machineName(for: ws.id)), in \(ws.folder.abbreviatingHome)") { Chevron() }
                }
                .buttonStyle(.plain)
                .needsMac("Terminal")
                .environment(\.machine, ws.machine)
            }
        }
    }
}
