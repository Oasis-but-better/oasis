import SwiftUI

// MARK: - Model

/// What deleting one repo folder would lose, read by the daemon with git on the Mac.
struct RepoCheck: Identifiable {
    var id: String { repo }
    let repo: String
    /// Disk space the folder and its worker worktrees use.
    let megabytes: Int
    let uncommitted: Int
    let stashes: Int
    /// Local commits on branches that GitHub does not have, as "branch · N commits".
    let unpushed: [String]
    var safe: Bool { uncommitted == 0 && stashes == 0 && unpushed.isEmpty }

    /// One line per thing that would be lost.
    var losses: [String] {
        var out: [String] = []
        if uncommitted > 0 { out.append("\(uncommitted) uncommitted file\(uncommitted == 1 ? "" : "s")") }
        if stashes > 0 { out.append("\(stashes) stash\(stashes == 1 ? "" : "es")") }
        out += unpushed.map { "Not on GitHub: \($0)" }
        return out
    }
}

enum DiskSize {
    static func text(_ mb: Int) -> String { mb >= 1024 ? String(format: "%.1f GB", Double(mb) / 1024) : "\(mb) MB" }
}

extension AppStore {
    var activeWorkspaces: [Workspace] { workspaces.filter { !$0.archived } }
    var archivedWorkspaces: [Workspace] { workspaces.filter(\.archived) }

    /// Workers that would keep running in a workspace: live, or waiting on you.
    func activeTasks(in ws: String) -> [WorkerTask] {
        tasks(in: ws).filter { if case .waiting = $0.status { return true }; return $0.status.isLive }
    }

    func updateWorkspace(_ id: String, _ change: (inout Workspace) -> Void) {
        guard let i = workspaces.firstIndex(where: { $0.id == id }) else { return }
        let before = workspaces[i]
        change(&workspaces[i])
        if mode == .live { sendWorkspaceChanges(from: before, to: workspaces[i]) }
    }

    /// `workspace.update` carries only the fields that changed: memory, providers, a check per repo.
    private func sendWorkspaceChanges(from a: Workspace, to b: Workspace) {
        var args: [String: JSON] = [:]
        if a.memory != b.memory { args["memory"] = .array(b.memory.map { .string($0) }) }
        if a.agentModel != b.agentModel { args.merge(b.agentModel.fields) { $1 } }
        if a.contextLimit != b.contextLimit { args["context_limit"] = b.contextLimit.map { .number(Double($0)) } ?? .null }
        if a.workerProvider != b.workerProvider { args["worker_provider"] = .string(b.workerProvider.wire) }
        if a.workerModels != b.workerModels {
            var models: [String: JSON] = [:]
            for p in Provider.allCases where a.workerModels[p] != b.workerModels[p] { models[p.wire] = b.workerModels[p].map { JSON.string($0) } ?? JSON.null }
            args["worker_models"] = .object(models)
        }
        if a.checks != b.checks {
            var checks: [String: JSON] = [:]
            for repo in Set(a.checks.keys).union(b.checks.keys) where a.checks[repo] != b.checks[repo] {
                checks[repo] = b.checks[repo].map { JSON.string($0) } ?? JSON.null
            }
            args["checks"] = .object(checks)
        }
        guard !args.isEmpty else { return }
        args["workspace"] = .string(b.id)
        live?.command("workspace.update", .object(args), machine: b.machine, label: "Changing the workspace")
    }

    /// Hides the workspace. Its folder, branches and session stay on the Mac; stopped workers keep their branches.
    func archive(_ id: String, stopWorkers: Bool) {
        if mode == .live {
            live?.command("workspace.archive", .obj(["workspace": .string(id), "workers": .string(stopWorkers ? "stop" : "finish")]),
                          machine: machine(of: id), label: "Archive")
            return
        }
        if stopWorkers { for t in activeTasks(in: id) { updateTask(t.id) { $0.status = .stopped } } }
        withAnimation(.snappy) { updateWorkspace(id) { $0.archived = true } }
        flash("\(workspace(id)?.name ?? "Workspace") archived")
    }

    func restore(_ id: String) {
        if mode == .live {
            live?.command("workspace.restore", .obj(["workspace": .string(id)]), machine: machine(of: id), label: "Restore")
            return
        }
        withAnimation(.snappy) { updateWorkspace(id) { $0.archived = false } }
        flash("\(workspace(id)?.name ?? "Workspace") restored")
    }

    /// The daemon's git check of each repo folder before a delete.
    func repoChecks(_ id: String) -> [RepoCheck] {
        guard let ws = workspace(id) else { return [] }
        // The daemon has no pre-delete check in the contract yet, so a live workspace reports nothing to lose.
        if mode == .live { return ws.allRepos.map { RepoCheck(repo: $0, megabytes: 0, uncommitted: 0, stashes: 0, unpushed: []) } }
        return ws.allRepos.map { repo in
            switch repo {
            case "you/btw-erp": RepoCheck(repo: repo, megabytes: 1_840, uncommitted: 0, stashes: 1, unpushed: ["task/7-gst-rounding · 2 commits"])
            case "you/btw-design-system": RepoCheck(repo: repo, megabytes: 412, uncommitted: 3, stashes: 0, unpushed: [])
            case "you/fulcrum": RepoCheck(repo: repo, megabytes: 286, uncommitted: 0, stashes: 0, unpushed: [])
            case "you/pebble": RepoCheck(repo: repo, megabytes: 1_120, uncommitted: 0, stashes: 0, unpushed: [])
            case "you/cadence": RepoCheck(repo: repo, megabytes: 960, uncommitted: 0, stashes: 0, unpushed: [])
            default: RepoCheck(repo: repo, megabytes: 230, uncommitted: 0, stashes: 0, unpushed: [])
            }
        }
    }

    /// Removes the workspace's Oasis records and every repo folder except `keep`. Stops its workers first.
    func deleteWorkspace(_ id: String, keep: Set<String>) {
        if mode == .live {
            live?.command("workspace.delete", .obj(["workspace": .string(id)]), machine: machine(of: id), label: "Delete")
            return
        }
        let checks = repoChecks(id)
        let freed = checks.filter { !keep.contains($0.repo) }.map(\.megabytes).reduce(0, +)
        let name = workspace(id)?.name ?? "Workspace"
        withAnimation(.snappy) {
            workspaces.removeAll { $0.id == id }
            tasks.removeAll { $0.workspace == id }
            prs.removeAll { $0.workspace == id }
        }
        plans = plans.filter { $0.value.workspace != id }
        flash(keep.isEmpty ? "\(name) deleted · \(DiskSize.text(freed)) freed" : "\(name) deleted · \(DiskSize.text(freed)) freed, \(keep.count) folder\(keep.count == 1 ? "" : "s") kept")
    }

    /// Clones a repo into the workspace folder. The session records it so the agent knows the repo exists.
    func addRepo(_ repo: String, to id: String) {
        guard let ws = workspace(id), !ws.allRepos.contains(repo) else { return }
        if mode == .live {
            live?.command("repo.add", .obj(["workspace": .string(id), "repo": .string(repo)]), machine: ws.machine, label: "Adding a repo")
            return
        }
        updateWorkspace(id) { $0.repos = $0.allRepos + [repo] }
        appendChat(id, .status("You added \(repo.repoName) · cloned to \(ws.folder)/\(repo.repoName)"), time: Self.clock())
        flash("Cloned \(repo.repoName)")
    }

    /// A repo with any unfinished task (live, waiting, stuck, or with an open PR) cannot be removed.
    func canRemove(_ repo: String, from id: String) -> Bool {
        guard let ws = workspace(id), ws.allRepos.count > 1 else { return false }
        return !tasks(in: id).contains { t in
            if case .merged = t.status { return false }
            if case .stopped = t.status { return false }
            return (t.repo ?? ws.allRepos[0]) == repo
        }
    }

    func removeRepo(_ repo: String, from id: String) {
        guard canRemove(repo, from: id), let first = workspace(id)?.allRepos.first else { return }
        if mode == .live {
            live?.command("repo.remove", .obj(["workspace": .string(id), "repo": .string(repo)]), machine: machine(of: id), label: "Removing a repo")
            return
        }
        // Tasks and PRs with no explicit repo belong to the first repo; pin them before the first repo changes.
        for i in tasks.indices where tasks[i].workspace == id && tasks[i].repo == nil { tasks[i].repo = first }
        for i in prs.indices where prs[i].workspace == id && prs[i].repo == nil { prs[i].repo = first }
        updateWorkspace(id) { ws in
            let rest = ws.allRepos.filter { $0 != repo }
            ws.repos = rest
            ws.repo = rest[0]
            ws.checks[repo] = nil
        }
        appendChat(id, .status("You removed \(repo.repoName) from the workspace"), time: Self.clock())
        flash("Removed \(repo.repoName)")
    }

    /// The check a repo's workers run: the workspace setting, else the newest task's.
    func check(for repo: String, in id: String) -> String {
        if let set = workspace(id)?.checks[repo] { return set }
        let ws = workspace(id)
        return tasks(in: id).last { ($0.repo ?? ws?.allRepos.first) == repo }?.checkCommand ?? "Not set"
    }
}

// MARK: - Settings page

/// One workspace's name, repos, default agents, checks and memory, with archive and delete.
struct WorkspaceSettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @Environment(Nav.self) private var nav
    let id: String
    @State private var addingRepo = false
    @State private var confirmArchive = false
    @State private var deleting = false
    @State private var editingCheck: String?
    @State private var checkDraft = ""
    @State private var newNote = ""
    @State private var removing: String?

    var body: some View {
        if let ws = store.workspace(id) {
            Page(spacing: 24) {
                SectionLabel(text: "Name")
                Card {
                    TextField("Workspace name", text: Binding(get: { ws.name }, set: { v in store.updateWorkspace(id) { $0.name = v } }))
                        .font(.sans(16)).foregroundStyle(T.ink)
                        .padding(.horizontal, 16).padding(.vertical, 13)
                    Hairline()
                    Row(icon: "folder", title: "Folder on \(store.machineName(for: ws.id))") { Text(ws.folder).font(.mono(13)).foregroundStyle(T.ink2) }
                }

                SectionLabel(text: ws.isMultiRepo ? "\(ws.allRepos.count) repos" : "Repo")
                Card {
                    ForEach(Array(ws.allRepos.enumerated()), id: \.element) { i, repo in
                        if i > 0 { Hairline(inset: 16) }
                        repoRow(ws, repo)
                    }
                    Hairline()
                    Button { addingRepo = true } label: {
                        Row(icon: "plus", title: "Add a repo", detail: "Clones it into the workspace folder", iconColor: T.accent, titleColor: T.accent) { EmptyView() }
                    }
                    .buttonStyle(.plain)
                    .needsMac("Adding a repo")
                }
                Text("Tap a repo to change the command Oasis runs to check its workers' branches.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4).padding(.top, -16)

                SectionLabel(text: "Agents")
                Card {
                    Row(icon: ws.agentModel.info.icon, title: "Agent", detail: ws.agentModel.info.title) {
                        LeadPicker(selection: Binding(get: { ws.agentModel }, set: { m in store.updateWorkspace(id) { $0.agentModel = m } }))
                    }
                    Hairline()
                    ContextLimitRow(ws: ws)
                    Hairline()
                    Row(icon: ws.workerProvider.icon, title: "Workers", detail: "Default for new tasks") {
                        ProviderPicker(selection: Binding(get: { ws.workerProvider }, set: { p in store.updateWorkspace(id) { $0.workerProvider = p } }))
                    }
                    if store.caps(ws.workerProvider).modelChoice {
                    Hairline()
                    Row(icon: "cpu", title: "Worker model",
                        detail: ws.workerModels[ws.workerProvider] == nil && store.macWorkerModels[ws.workerProvider] != nil ? "Set on the Mac" : "For \(ws.workerProvider.title)") {
                        WorkerModelPicker(provider: ws.workerProvider, selection: Binding(
                            get: { ws.workerModels[ws.workerProvider] },
                            set: { m in store.updateWorkspace(id) { $0.workerModels[$0.workerProvider] = m } }),
                            inherited: ("Mac default", store.macWorkerModels[ws.workerProvider]))
                    }
                    }
                }

                SectionLabel(text: "Decisions")
                Card {
                    Button { push(.decisions(id)) } label: {
                        Row(icon: "check-circle", title: "Decisions", detail: "What the agent keeps to until you change it") {
                            ValueChevron(value: "\(ws.decisions.filter { !$0.retired }.count) active")
                        }
                    }.buttonStyle(.plain)
                }

                SectionLabel(text: "Memory")
                Card {
                    ForEach(Array(ws.memory.enumerated()), id: \.offset) { i, note in
                        if i > 0 { Hairline(inset: 16) }
                        HStack(alignment: .top, spacing: 12) {
                            Text(note).font(.sans(15)).foregroundStyle(T.ink).frame(maxWidth: .infinity, alignment: .leading)
                            Button { store.updateWorkspace(id) { $0.memory.remove(at: i) } } label: { Icon("xmark", size: 14, color: T.ink3) }
                                .buttonStyle(.plain).accessibilityLabel("Remove note")
                        }
                        .padding(.horizontal, 16).padding(.vertical, 12)
                    }
                    if !ws.memory.isEmpty { Hairline() }
                    HStack(spacing: 10) {
                        TextField("Add a note for the agent", text: $newNote, axis: .vertical).font(.sans(16)).lineLimit(1...4)
                        if !newNote.trimmingCharacters(in: .whitespaces).isEmpty {
                            Button("Add") {
                                let note = newNote.trimmingCharacters(in: .whitespacesAndNewlines)
                                store.updateWorkspace(id) { $0.memory.append(note) }
                                newNote = ""
                            }
                            .buttonStyle(.oasis(.quiet, compact: true))
                        }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 12)
                }
                Text("The agent reads these at the start of every session in this workspace.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4).padding(.top, -16)

                VStack(spacing: 10) {
                    Button { if store.reachable("Archive", on: store.machine(of: id)) { confirmArchive = true } } label: {
                        Card { Row(icon: "archive", title: "Archive workspace", detail: "Hides it; the folder and chat stay") { EmptyView() } }
                    }
                    .buttonStyle(.plain)
                    DangerRow(icon: "trash", title: "Delete workspace") { deleting = true }
                        .needsMac("Deleting a workspace")
                }
                .padding(.top, 8)
            }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: "Workspace settings", subtitle: ws.name) } trailing: { HeaderSpacer() }
            .sheet(isPresented: $addingRepo) { AddRepoSheet(id: id) }
            .sheet(isPresented: $deleting) { DeleteWorkspaceSheet(id: id) { nav.show(.home) } }
            .archiveDialog(id: id, isPresented: $confirmArchive) { nav.show(.home) }
            .alert("Check for \(editingCheck?.repoName ?? "")", isPresented: Binding(get: { editingCheck != nil }, set: { if !$0 { editingCheck = nil } })) {
                TextField("Command", text: $checkDraft)
                Button("Save") {
                    if let repo = editingCheck {
                        let cmd = checkDraft.trimmingCharacters(in: .whitespaces)
                        store.updateWorkspace(id) { $0.checks[repo] = cmd.isEmpty ? nil : cmd }
                    }
                    editingCheck = nil
                }
                Button("Cancel", role: .cancel) { editingCheck = nil }
            } message: { Text("Oasis runs this on \(store.machineName(for: id)) after each worker turn. Workers cannot change it.") }
            .confirmationDialog("Remove \(removing?.repoName ?? "") from \(ws.name)?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
                Button("Remove repo", role: .destructive) { if let r = removing { store.removeRepo(r, from: id) }; removing = nil }
            } message: { Text("Deletes its folder and worktrees on \(store.machineName(for: id)). Open PRs stay on GitHub.") }
        } else {
            EmptyState(icon: "folder", title: "Not found", detail: "This workspace was deleted.")
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    private func repoRow(_ ws: Workspace, _ repo: String) -> some View {
        let removable = store.canRemove(repo, from: id)
        let busy = ws.isMultiRepo && !removable
        return HStack(spacing: 14) {
            Button { checkDraft = ws.checks[repo] ?? store.check(for: repo, in: id); editingCheck = repo } label: {
                HStack(spacing: 14) {
                    Icon("github", size: 20).frame(width: 22)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(repo).font(.mono(14)).foregroundStyle(T.ink)
                        Text("Check: \(store.check(for: repo, in: id))").font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1)
                        if busy { Text("Has unfinished tasks, so it stays").font(.sans(13)).foregroundStyle(T.ink3) }
                    }
                    Spacer(minLength: 8)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if ws.isMultiRepo {
                Menu {
                    Button(role: .destructive) { if store.reachable("Remove repo", on: store.machine(of: id)) { removing = repo } } label: { Label { Text("Remove repo") } icon: { MenuGlyph.image("trash", T.danger) } }
                        .disabled(!removable)
                } label: { Icon("more-horiz", size: 18, color: T.ink3).frame(width: 32, height: 32).contentShape(Rectangle()) }
                .accessibilityLabel("Actions for \(repo.repoName)")
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}

// MARK: - Archive

extension View {
    /// Asks before archiving; when workers are active it offers to stop them or let them finish.
    func archiveDialog(id: String, isPresented: Binding<Bool>, done: @escaping () -> Void) -> some View {
        modifier(ArchiveDialog(id: id, isPresented: isPresented, done: done))
    }
}

private struct ArchiveDialog: ViewModifier {
    @Environment(AppStore.self) private var store
    let id: String
    @Binding var isPresented: Bool
    var done: () -> Void

    func body(content: Content) -> some View {
        let active = store.activeTasks(in: id).count
        content.confirmationDialog("Archive \(store.workspace(id)?.name ?? "")?", isPresented: $isPresented, titleVisibility: .visible) {
            if active > 0 {
                Button("Stop \(active) worker\(active == 1 ? "" : "s") and archive", role: .destructive) { store.archive(id, stopWorkers: true); done() }
                Button("Archive, let them finish") { store.archive(id, stopWorkers: false); done() }
            } else {
                Button("Archive") { store.archive(id, stopWorkers: false); done() }
            }
        } message: {
            Text("It leaves the sidebar and inbox. The folder, branches and chat stay on \(store.machineName(for: id)); restore it from the sidebar.")
        }
    }
}

/// Archived workspaces, each with Restore.
struct ArchivedSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Page {
                Card {
                    ForEach(Array(store.archivedWorkspaces.enumerated()), id: \.element.id) { i, ws in
                        if i > 0 { Hairline(inset: 16) }
                        Row(icon: "archive", title: ws.name, detail: ws.isMultiRepo ? "\(ws.allRepos.count) repos" : ws.repo) {
                            Button("Restore") { store.restore(ws.id); if store.archivedWorkspaces.isEmpty { dismiss() } }
                                .buttonStyle(.oasis(.secondary, compact: true))
                        }
                    }
                }
                Text("Archived workspaces keep their folder and chat on \(store.primaryMachineLabel).").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Close") { dismiss() } } center: { HeaderTitle(title: "Archived") } trailing: { HeaderSpacer() }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }
}

// MARK: - Delete

/// Shows what each repo folder would lose before deleting. A safe folder is deleted; one with
/// unsaved work is kept unless you turn on "Delete anyway" for it.
struct DeleteWorkspaceSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let id: String
    var done: () -> Void
    @State private var force: Set<String> = []

    var body: some View {
        let checks = store.repoChecks(id)
        let keep = Set(checks.filter { !$0.safe && !force.contains($0.repo) }.map(\.repo))
        let freed = checks.filter { !keep.contains($0.repo) }.map(\.megabytes).reduce(0, +)
        NavigationStack {
            Page(spacing: 20) {
                Text("Removes the chat, plans and task history from Oasis, and the repo folders and worktrees from \(store.machineName(for: id)). PRs stay on GitHub.")
                    .font(.sans(15)).foregroundStyle(T.ink2)
                ForEach(checks) { c in
                    Card(padding: 16) {
                        VStack(alignment: .leading, spacing: 10) {
                            AdaptiveStack {
                                HStack(spacing: 10) {
                                    Icon(c.safe ? "check-circle" : "warning-triangle", size: 18, color: c.safe ? T.success : T.warning)
                                    Text(c.repo.repoName).font(.mono(15, .medium)).foregroundStyle(T.ink)
                                }
                                Spacer(minLength: 0)
                                Text(DiskSize.text(c.megabytes)).font(.mono(13)).foregroundStyle(T.ink2)
                            }
                            if c.safe {
                                Text("Everything is on GitHub. Safe to delete.").font(.sans(14)).foregroundStyle(T.ink2)
                            } else {
                                ForEach(c.losses, id: \.self) { l in
                                    HStack(alignment: .top, spacing: 8) {
                                        Text("·").font(.sans(14)).foregroundStyle(T.ink3)
                                        Text(l).font(.sans(14)).foregroundStyle(T.ink)
                                    }
                                }
                                Toggle(isOn: Binding(get: { force.contains(c.repo) }, set: { on in if on { force.insert(c.repo) } else { force.remove(c.repo) } })) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("Delete anyway").font(.sans(15)).foregroundStyle(T.ink)
                                        Text(force.contains(c.repo) ? "This work is lost" : "The folder stays on \(store.machineName(for: id))").font(.sans(13)).foregroundStyle(force.contains(c.repo) ? T.danger : T.ink2)
                                    }
                                }
                                .tint(T.danger)
                            }
                        }
                    }
                }
                VStack(spacing: 10) {
                    Button("Delete and free \(DiskSize.text(freed))") { store.deleteWorkspace(id, keep: keep); dismiss(); done() }
                        .buttonStyle(.oasis(.destructive))
                        .needsMac("Deleting a workspace")
                    if !keep.isEmpty {
                        Text("Keeps \(keep.map(\.repoName).sorted().joined(separator: ", ")) on \(store.machineName(for: id)).").font(.sans(13)).foregroundStyle(T.ink3)
                    }
                }
                .environment(\.fullWidthButtons, true)
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Cancel") { dismiss() } } center: {
                HeaderTitle(title: "Delete \(store.workspace(id)?.name ?? "")?")
            } trailing: { HeaderSpacer() }
        }
        .presentationBackground(T.canvas)
    }
}

// MARK: - Add a repo

/// Your GitHub repos not yet in the workspace, listed by gh on the Mac.
struct AddRepoSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let id: String
    @State private var search = ""
    private let all = [("you/fulcrum-ios", "Swift · 2 weeks ago"), ("you/fulcrum", "Python · 3 days ago"), ("you/pebble", "Swift · yesterday"),
                       ("you/cadence", "Swift · today"), ("you/btw-erp", "Python · today"), ("you/btw-design-system", "CSS · 4 days ago"),
                       ("you/btw-parsing-engine", "Python · last week"), ("you/dotfiles", "Shell · last month")]

    var body: some View {
        let have = Set(store.workspace(id)?.allRepos ?? [])
        let list = all.filter { !have.contains($0.0) && (search.isEmpty || $0.0.contains(search.lowercased())) }
        NavigationStack {
            Page {
                Card {
                    HStack(spacing: 10) {
                        Icon("search", size: 18)
                        TextField("Search your repos", text: $search).font(.sans(16))
                    }
                    .padding(.horizontal, 16).padding(.vertical, 13)
                    ForEach(list, id: \.0) { r in
                        Hairline()
                        Button { store.addRepo(r.0, to: id); dismiss() } label: {
                            Row(icon: "github", title: r.0, detail: r.1) { Icon("plus", size: 18, color: T.accent) }
                        }
                        .buttonStyle(.plain)
                    }
                }
                Text("Oasis clones it next to the workspace's other repos. The agent sees it from its next turn.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Cancel") { dismiss() } } center: { HeaderTitle(title: "Add a repo") } trailing: { HeaderSpacer() }
        }
        .presentationBackground(T.canvas)
    }
}
