import SwiftUI

struct WorkspaceView: View {
    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.push) private var push
    @Environment(\.openURL) private var openURL
    let id: String
    var initialRepo: String? = nil

    @State private var selectedRepo: String?
    @State private var confirmArchive = false
    @State private var deleting = false
    @State private var attachingGitHub = false

    var body: some View {
        if let ws = store.workspace(id) {
            workspaceContent(ws)
                .background(T.canvas)
                .onAppear {
                    if selectedRepo == nil { selectedRepo = initialRepo ?? (ws.isMultiRepo ? nil : ws.allRepos.first) }
                }
                .refreshable {
                    for r in ws.allRepos where r != "local" {
                        store.loadRepoOverview(ws.id, r, fresh: true)
                    }
                    store.loadFolder(ws.id, "", hidden: false)
                }
                .floatingHeader {
                    MenuButton()
                } center: {
                    HeaderTitle(title: ws.name, subtitle: store.machines.count > 1 ? store.machineName(for: ws.id) : nil)
                } trailing: {
                    HStack(spacing: 8) {
                        CircleButton(icon: "folder", label: "Files") {
                            push(.files(workspace: ws.id, path: ""))
                        }
                        if !openableApps(ws).isEmpty {
                            CircleMenu(icon: "mac-os-window", label: "Open on Mac", items: openOnMacItems(ws))
                        }
                        CircleMenu(icon: "more-horiz", label: "Workspace actions", items: menuItems(ws))
                    }
                }
                .sheet(isPresented: $deleting) { DeleteWorkspaceSheet(id: ws.id) { nav.show(.home) } }
                .sheet(isPresented: $attachingGitHub) { AttachGitHubSheet(workspaceID: ws.id, path: nil) }
                .archiveDialog(id: ws.id, isPresented: $confirmArchive) { nav.show(.home) }
        } else {
            EmptyState(icon: "folder", title: "Workspace not found", detail: "It may have been deleted or belongs to a disconnected Mac.")
                .floatingHeader { MenuButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    @ViewBuilder private func workspaceContent(_ ws: Workspace) -> some View {
        if ws.hasGithubRepo {
            RepoView(ws: ws, picked: $selectedRepo)
        } else {
            Page(spacing: 22) {
                SectionLabel(text: "Local folder")
                Card {
                    Row(icon: "folder", title: ws.name, detail: ws.folder) {
                        Tag(text: "Local only", color: T.warning)
                    }
                    Hairline()
                    Button { push(.files(workspace: ws.id, path: "")) } label: {
                        Row(icon: "page", title: "Browse files", detail: "Inspect files on \(store.machineName(for: ws.id))") { Chevron() }
                    }
                    .buttonStyle(.plain)
                    Hairline()
                    Button { push(.terminal(workspace: ws.id)) } label: {
                        Row(icon: "terminal", title: "Terminal", detail: "Open a shell on \(store.machineName(for: ws.id))") { Chevron() }
                    }
                    .buttonStyle(.plain)
                }

                SectionLabel(text: "GitHub")
                Card {
                    Row(icon: "github", title: "No GitHub remote linked",
                        detail: "Create a new GitHub repository or attach an existing one and push this folder.") { EmptyView() }
                    Hairline()
                    Button { attachingGitHub = true } label: {
                        Row(icon: "plus", title: "Attach GitHub repo", iconColor: T.accent, titleColor: T.accent) { Chevron() }
                    }
                    .buttonStyle(.plain)
                    .needsMac("Attaching a GitHub repo")
                    .environment(\.machine, ws.machine)
                }
            }
        }
    }

    /// The agent apps installed on this workspace's Mac, in the order the app lists providers.
    private func openableApps(_ ws: Workspace) -> [Provider] {
        let clis = store.workerClis(for: ws.machine)
        return Provider.allCases.filter { clis[$0]?.appName != nil }
    }

    private func openOnMacItems(_ ws: Workspace) -> [MenuItem] {
        openableApps(ws).map { p in
            MenuItem(title: p.shortName, icon: p.icon) {
                guard store.reachable("Open \(p.shortName)", on: ws.machine) else { return }
                Task {
                    do {
                        let withFolder = try await store.openApp(ws.id, p)
                        let mac = store.machineName(for: ws.id)
                        store.flash(withFolder ? "Opened \(p.shortName) on \(mac)" : "Opened \(p.shortName) on \(mac). It cannot open a folder: pick \(ws.name) there")
                    } catch {
                        store.flash(error.localizedDescription, error: true)
                    }
                }
            }
        }
    }

    private func menuItems(_ ws: Workspace) -> [MenuItem] {
        var items: [MenuItem] = [
            MenuItem(title: "Browse files", icon: "folder") { push(.files(workspace: ws.id, path: "")) },
            MenuItem(title: "Terminal", icon: "terminal") { push(.terminal(workspace: ws.id)) },
            MenuItem(title: "Workspace settings", icon: "settings") { push(.workspaceSettings(ws.id)) },
        ]
        if !ws.hasGithubRepo {
            items.append(MenuItem(title: "Attach GitHub repo", icon: "github") {
                if store.reachable("Attach GitHub repo", on: ws.machine) { attachingGitHub = true }
            })
        } else if let target = selectedRepo ?? (!ws.isMultiRepo ? ws.allRepos.first : nil),
                  let url = store.repoOverview(ws.id, target)?.url ?? URL(string: "https://github.com/\(target)") {
            items.append(MenuItem(title: ws.isMultiRepo ? "Open \(target.repoName) on GitHub" : "Open on GitHub", icon: "open-new-window") { openURL(url) })
        } else if let url = URL(string: "https://github.com") {
            items.append(MenuItem(title: "Open GitHub", icon: "open-new-window") { openURL(url) })
        }
        items.append(MenuItem(title: "Archive", icon: "archive") {
            if store.reachable("Archive", on: ws.machine) { confirmArchive = true }
        })
        items.append(MenuItem(title: "Delete workspace", icon: "trash", destructive: true) {
            if store.reachable("Delete", on: ws.machine) { deleting = true }
        })
        return items
    }
}

/// Attaches an existing or new GitHub repository to a local folder inside a workspace (`repo.attach_github`).
struct AttachGitHubSheet: View {
    enum Mode: String, CaseIterable { case createNew = "New GitHub repo", existing = "Existing repo" }

    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let workspaceID: String
    let path: String?

    @State private var mode: Mode = .createNew
    @State private var repoName = ""
    @State private var isPrivate = true
    @State private var selectedExisting = ""
    @State private var busy = false
    @State private var errorText: String?

    private var ws: Workspace? { store.workspace(workspaceID) }
    private var machine: String { ws?.machine ?? store.selectedMachineID }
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
                try await store.attachGithubRepo(workspace: workspaceID, path: path, repo: target, isPrivate: priv, create: creating)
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
