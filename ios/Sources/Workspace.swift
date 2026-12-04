import SwiftUI

/// A sheet the Workspace lane's header menu opens.
enum WorkspaceSheet: Identifiable, Hashable {
    case delete, attach, archive
    /// Hand this workspace over to its twin on another Mac (the target).
    case handover(WorkspaceRef)
    var id: Self { self }
}

/// The Repos tab: the workspace's GitHub repos, or the local-folder page when none is linked.
struct WorkspaceReposTab: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let ws: Workspace
    @Binding var selectedRepo: String?
    @Binding var sheet: WorkspaceSheet?

    var body: some View {
        if ws.hasGithubRepo {
            RepoView(ws: ws, picked: $selectedRepo)
                .refreshable {
                    for r in ws.allRepos where r != "local" { store.loadRepoOverview(ws.ref, r, fresh: true) }
                    if let group = store.linkGroup(of: ws.ref) { store.loadWorkspaceStatuses(group) }
                    store.loadFolder(ws.ref, "", hidden: false)
                }
        } else {
            Page(spacing: 22) {
                SectionLabel(text: "Local folder")
                Card {
                    Row(icon: "folder", title: ws.name, detail: ws.folder) {
                        Tag(text: "Local only", color: T.warning)
                    }
                    Hairline()
                    Button { push(.files(workspace: ws.ref, path: "")) } label: {
                        Row(icon: "page", title: "Browse files", detail: "Inspect files on \(store.machineLabel(ws.machine))") { Chevron() }
                    }
                    .buttonStyle(.plain)
                    Hairline()
                    Button { push(.terminal(workspace: ws.ref)) } label: {
                        Row(icon: "terminal", title: "Terminal", detail: "Open a shell on \(store.machineLabel(ws.machine))") { Chevron() }
                    }
                    .buttonStyle(.plain)
                }

                SectionLabel(text: "GitHub")
                Card {
                    Row(icon: "github", title: "No GitHub remote linked",
                        detail: "Create a new GitHub repository or attach an existing one and push this folder.") { EmptyView() }
                    Hairline()
                    Button { sheet = .attach } label: {
                        Row(icon: "plus", title: "Attach GitHub repo", iconColor: T.accent, titleColor: T.accent) { Chevron() }
                    }
                    .buttonStyle(.plain)
                    .needsMac("Attaching a GitHub repo")
                    .environment(\.machine, ws.machine)
                }
            }
        }
    }
}

extension View {
    /// The sheets the Workspace lane's header menu opens, for one workspace.
    func workspaceSheets(_ ws: Workspace, sheet: Binding<WorkspaceSheet?>, onGone: @escaping () -> Void) -> some View {
        self
            .sheet(item: sheet) { s in
                switch s {
                case .delete: DeleteWorkspaceSheet(ref: ws.ref, done: onGone)
                case .attach: AttachGitHubSheet(workspaceRef: ws.ref, path: nil)
                case .archive: EmptyView()
                case .handover(let target): HandoverSheet(source: ws.ref, target: target)
                }
            }
            .archiveDialog(ref: ws.ref, isPresented: Binding(get: { sheet.wrappedValue == .archive },
                                                           set: { if !$0 && sheet.wrappedValue == .archive { sheet.wrappedValue = nil } }),
                           done: onGone)
    }
}

/// The rows of the Workspace lane's "more" menu.
@MainActor
func workspaceMenuItems(_ ws: Workspace, store: AppStore, push: @escaping (Route) -> Void, openURL: OpenURLAction,
                        repo: String?, sheet: @escaping (WorkspaceSheet) -> Void) -> [MenuItem] {
    // Files and the terminal live on the workspace page; Archive and Delete in Workspace settings.
    var items: [MenuItem] = []
    let clis = store.workerClis(for: ws.machine)
    for p in Provider.taggable where clis[p]?.appName != nil { // Only the agents Oasis runs: no Codex.
        items.append(MenuItem(title: "Open in \(p.shortName)", icon: p.icon) {
            guard store.reachable("Open \(p.shortName)", on: ws.machine) else { return }
            Task {
                do {
                    let withFolder = try await store.openApp(ws.ref, p)
                    let mac = store.machineLabel(ws.machine)
                    store.flash(withFolder ? "Opened \(p.shortName) on \(mac)" : "Opened \(p.shortName) on \(mac). It cannot open a folder: pick \(ws.name) there")
                } catch {
                    store.flash(error.localizedDescription, error: true)
                }
            }
        })
    }
    items.append(MenuItem(title: "Workspace settings", icon: "settings") { push(.workspaceSettings(ws.ref)) })
    // A linked workspace can move to its twin on each other Mac, when both Macs are live.
    if let group = store.linkGroup(of: ws.ref) {
        for other in group.members where other != ws.ref {
            let away = store.notConnected(ws.machine, other.machine)
            items.append(MenuItem(title: "Hand over to \(store.machineLabel(other.machine))", icon: "laptop",
                                  detail: away.map { "\($0) is not connected" }, disabled: away != nil) { sheet(.handover(other)) })
        }
    }
    if !ws.hasGithubRepo {
        items.append(MenuItem(title: "Attach GitHub repo", icon: "github") {
            if store.reachable("Attach GitHub repo", on: ws.machine) { sheet(.attach) }
        })
    } else if let target = repo ?? (!ws.isMultiRepo ? ws.allRepos.first : nil),
              let url = store.repoOverview(ws.ref, target)?.url ?? URL(string: "https://github.com/\(target)") {
        items.append(MenuItem(title: ws.isMultiRepo ? "Open \(target.repoName) on GitHub" : "Open on GitHub", icon: "open-new-window") { openURL(url) })
    } else if let url = URL(string: "https://github.com") {
        items.append(MenuItem(title: "Open GitHub", icon: "open-new-window") { openURL(url) })
    }
    return items
}

/// Attaches an existing or new GitHub repository to a local folder inside a workspace (`repo.attach_github`).
struct AttachGitHubSheet: View {
    enum Mode: String, CaseIterable { case createNew = "New GitHub repo", existing = "Existing repo" }

    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let workspaceRef: WorkspaceRef
    let path: String?

    @State private var mode: Mode = .createNew
    @State private var repoName = ""
    @State private var isPrivate = true
    @State private var selectedExisting = ""
    @State private var busy = false
    @State private var errorText: String?

    private var ws: Workspace? { store.workspace(workspaceRef) }
    private var machine: String { workspaceRef.machine }
    private var handle: String? { store.githubLogin(for: machine) }

    private var slug: String {
        let base = repoName.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: #"[^a-z0-9._-]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return base.isEmpty ? (ws?.id ?? "repo") : base
    }

    private var targetSlug: String {
        if mode == .existing { return selectedExisting }
        if let handle, !handle.isEmpty { return "\(handle)/\(slug)" }
        return slug
    }

    private var canSubmit: Bool {
        guard !busy else { return false }
        if mode == .existing { return !selectedExisting.isEmpty }
        return handle != nil
    }

    var body: some View {
        NavigationStack {
            Page(spacing: 20) {
                Segmented(options: Mode.allCases.map { ($0, $0.rawValue) }, selection: $mode)

                if mode == .createNew {
                    Card {
                        TextField("Repository name", text: $repoName)
                            .font(.sans(16)).padding(.horizontal, 16).padding(.vertical, 13)
                        Hairline()
                        Row(icon: "github", title: "Will create") {
                            Text(handle.map { "\($0)/\(slug)" } ?? "gh not signed in")
                                .font(.mono(13)).foregroundStyle(handle == nil ? T.danger : T.ink2)
                        }
                        Hairline()
                        Row(icon: "lock", title: "Private") {
                            Toggle("", isOn: $isPrivate).labelsHidden().tint(T.toggle)
                        }
                    }
                    Text("Initializes git if needed, commits existing files, creates the repo via gh, and pushes main.")
                        .font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
                } else {
                    let repos = store.githubReposByMachine[machine] ?? []
                    Card {
                        if repos.isEmpty {
                            Text("Loading your repositories…").font(.sans(14)).foregroundStyle(T.ink2).padding(16)
                        }
                        ForEach(Array(repos.prefix(40).enumerated()), id: \.element.id) { i, r in
                            if i > 0 { Hairline() }
                            Button { selectedExisting = r.id } label: {
                                Row(icon: r.isPrivate ? "lock" : "github", title: r.id, detail: r.role) {
                                    Icon(selectedExisting == r.id ? "check-circle" : "circle", size: 20,
                                         color: selectedExisting == r.id ? T.accent : T.ink3)
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if let errorText {
                    Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4)
                }

                Button { submit() } label: {
                    if busy { ProgressView().tint(T.onAccent) } else { Text("Attach & push") }
                }
                .buttonStyle(.oasis(.primary))
                .disabled(!canSubmit)
                .environment(\.fullWidthButtons, true)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Attach GitHub repo", subtitle: ws?.name)
            } trailing: {
                RefreshButton { store.loadGithubRepos(machine: machine, fresh: true) }
            }
        }
        .onAppear {
            if repoName.isEmpty { repoName = ws?.id ?? "" }
            if store.githubReposByMachine[machine] == nil { store.loadGithubRepos(machine: machine) }
        }
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }

    private func submit() {
        busy = true
        errorText = nil
        let target = targetSlug
        let creating = mode == .createNew
        let priv = isPrivate
        Task { @MainActor in
            do {
                try await store.attachGithubRepo(workspace: workspaceRef, path: path, repo: target, isPrivate: priv, create: creating)
                busy = false
                dismiss()
                store.flash("Attached \(target)")
            } catch {
                busy = false
                errorText = error.localizedDescription
            }
        }
    }
}
