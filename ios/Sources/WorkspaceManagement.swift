import SwiftUI

enum DiskSize {
    static func text(_ mb: Int) -> String {
        if mb >= 1000 { return String(format: "%.1f GB", Double(mb) / 1000) }
        return "\(mb) MB"
    }
}

// MARK: - Settings page

struct WorkspaceSettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @Environment(Nav.self) private var nav
    let id: String

    @State private var nameDraft = ""
    @State private var addingRepo = false
    @State private var attachingGitHub = false
    @State private var confirmArchive = false
    @State private var deleting = false
    @State private var editingCheck: String?
    @State private var checkDraft = ""
    @State private var removing: String?

    var body: some View {
        if let ws = store.workspace(id) {
            Page(spacing: 24) {
                SectionLabel(text: "Name & location")
                Card {
                    HStack(spacing: 10) {
                        TextField("Workspace name", text: $nameDraft)
                            .font(.sans(16)).foregroundStyle(T.ink)
                            .submitLabel(.done)
                            .onSubmit { saveName(ws) }
                        if !nameDraft.trimmingCharacters(in: .whitespaces).isEmpty && nameDraft != ws.name {
                            Button("Save") { saveName(ws) }
                                .buttonStyle(.oasis(.secondary, compact: true))
                        }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 13)
                    Hairline()
                    Row(icon: "folder", title: "Folder on \(store.machineName(for: ws.id))", detail: ws.folder.abbreviatingHome) { EmptyView() }
                    Hairline()
                    Row(icon: "home-simple", title: "Workspace Home",
                        detail: (store.workspaceRoot(for: ws.machine) ?? "~/Workspaces").abbreviatingHome) { EmptyView() }
                }

                SectionLabel(text: ws.isMultiRepo ? "\(ws.allRepos.count) repositories" : "Repository")
                Card {
                    if !ws.hasGithubRepo {
                        Button { attachingGitHub = true } label: {
                            Row(icon: "github", title: "Attach GitHub repo", detail: "Create on GitHub or connect existing repo",
                                iconColor: T.accent, titleColor: T.accent) { Chevron() }
                        }
                        .buttonStyle(.plain)
                        .needsMac("Attaching a GitHub repo")
                    } else {
                        ForEach(Array(ws.allRepos.enumerated()), id: \.element) { i, repo in
                            if i > 0 { Hairline(inset: 16) }
                            repoRow(ws, repo)
                        }
                        Hairline()
                    Button { addingRepo = true } label: {
                        Row(icon: "plus", title: "Add a repo", detail: "Clone existing or create new",
                            iconColor: T.accent, titleColor: T.accent) { EmptyView() }
                    }
                    .buttonStyle(.plain)
                    .needsMac("Adding a repo")
                }
            }

            VStack(spacing: 10) {
                Button {
                    if store.reachable("Archive", on: store.machine(of: id)) { confirmArchive = true }
                } label: {
                    Card {
                        Row(icon: "archive", title: "Archive workspace",
                            detail: "Hides from Home; files stay on disk") { EmptyView() }
                    }
                }
                    .buttonStyle(.plain)

                    DangerRow(icon: "trash", title: "Delete workspace") {
                        deleting = true
                    }
                    .needsMac("Deleting a workspace")
                }
                .padding(.top, 6)
            }
            .onAppear { nameDraft = ws.name }
            .floatingHeader { BackButton() } center: { HeaderTitle(title: "Workspace settings", subtitle: ws.name) } trailing: { HeaderSpacer() }
            .sheet(isPresented: $addingRepo) { AddRepoSheet(id: id) }
            .sheet(isPresented: $attachingGitHub) { AttachGitHubSheet(workspaceID: id, path: nil) }
            .sheet(isPresented: $deleting) { DeleteWorkspaceSheet(id: id) { nav.show(.home) } }
            .archiveDialog(id: id, isPresented: $confirmArchive) { nav.show(.home) }
            .alert("Local test command for \(editingCheck?.repoName ?? "")",
                   isPresented: Binding(get: { editingCheck != nil }, set: { if !$0 { editingCheck = nil } })) {
                TextField("e.g. npm test or swift test", text: $checkDraft)
                Button("Save") {
                    if let repo = editingCheck { store.setCheck(for: repo, in: id, command: checkDraft) }
                    editingCheck = nil
                }
                Button("Cancel", role: .cancel) { editingCheck = nil }
            } message: {
                Text("Runs locally on \(store.machineName(for: id)) inside this repo — saves GitHub Actions minutes.")
            }
            .confirmationDialog("Remove \(removing?.repoName ?? "") from \(ws.name)?",
                                isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                                titleVisibility: .visible) {
                Button("Remove repo", role: .destructive) {
                    if let r = removing {
                        Task {
                            do {
                                try await store.removeRepo(r, from: id)
                                store.flash("Removed \(r.repoName)")
                            } catch {
                                store.flash(error.localizedDescription, error: true)
                            }
                        }
                    }
                    removing = nil
                }
            } message: {
                Text("Removes the cloned folder inside the workspace on \(store.machineName(for: id)). The GitHub repo itself is untouched.")
            }
        } else {
            EmptyState(icon: "folder", title: "Not found", detail: "This workspace was deleted.")
                .floatingHeader { BackButton() } center: { EmptyView() } trailing: { HeaderSpacer() }
        }
    }

    private func saveName(_ ws: Workspace) {
        let trimmed = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != ws.name else { return }
        store.renameWorkspace(id, to: trimmed)
        store.flash("Renamed workspace")
    }

    private func repoRow(_ ws: Workspace, _ repo: String) -> some View {
        let check = ws.checks[repo] ?? "Not set"
        return HStack(spacing: 14) {
            Button {
                checkDraft = ws.checks[repo] ?? ""
                editingCheck = repo
            } label: {
                HStack(spacing: 14) {
                    Icon("github", size: 20).frame(width: 22)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(repo).font(.mono(14)).foregroundStyle(T.ink)
                        Text("Tests: \(check)").font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1)
                    }
                    Spacer(minLength: 8)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if ws.isMultiRepo {
                Menu {
                    Button(role: .destructive) {
                        if store.reachable("Remove repo", on: store.machine(of: id)) { removing = repo }
                    } label: {
                        Label { Text("Remove repo") } icon: { MenuGlyph.image("trash", T.danger) }
                    }
                } label: {
                    Icon("more-horiz", size: 18, color: T.ink3).frame(width: 32, height: 32).contentShape(Rectangle())
                }
                .accessibilityLabel("Actions for \(repo.repoName)")
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }
}

// MARK: - Archive

extension View {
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
        content.confirmationDialog("Archive \(store.workspace(id)?.name ?? "")?", isPresented: $isPresented, titleVisibility: .visible) {
            Button("Archive") {
                store.archive(id)
                store.flash("Workspace archived")
                done()
            }
        } message: {
            Text("It leaves the workspace list while its folder and files stay on \(store.machineName(for: id)).")
        }
    }
}

struct ArchivedSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Page {
                Card {
                    ForEach(Array(store.archivedWorkspaces.enumerated()), id: \.element.id) { i, ws in
                        if i > 0 { Hairline(inset: 16) }
                        Row(icon: ws.hasGithubRepo ? "github" : "archive", title: ws.name, detail: ws.folder) {
                            Button("Restore") {
                                store.restore(ws.id)
                                if store.archivedWorkspaces.isEmpty { dismiss() }
                            }
                            .buttonStyle(.oasis(.secondary, compact: true))
                        }
                    }
                }
                Text("Archived workspaces keep every file on your Mac.")
                    .font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: "Archived")
            } trailing: {
                HeaderSpacer()
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }
}

// MARK: - Delete

struct DeleteWorkspaceSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let id: String
    var done: () -> Void

    @State private var force = false
    @State private var busy = false
    @State private var errorText: String?

    private var machine: String { store.machine(of: id) }
    private var inspectKey: String { "\(machine)|\(id)" }
    private var inspect: WorkspaceInspectInfo? { store.workspaceInspects[inspectKey] }

    var body: some View {
        let name = store.workspace(id)?.name ?? "workspace"
        let lossy = (inspect?.unpushed ?? []).filter(\.hasLoss)
        let blockedByLoss = !lossy.isEmpty && !force

        NavigationStack {
            Page(spacing: 20) {
                if let inspect {
                    Text(inspect.managed
                         ? "Removes this workspace from Oasis and deletes its managed folder on \(store.machineName(for: id))."
                         : "Removes this external folder from Oasis. Your files on disk at \(inspect.folder) stay intact.")
                        .font(.sans(15)).foregroundStyle(T.ink2)

                    ForEach(inspect.unpushed) { u in
                        Card(padding: 16) {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 10) {
                                    Icon(u.hasLoss ? "warning-triangle" : "check-circle", size: 18,
                                         color: u.hasLoss ? T.warning : T.success)
                                    Text(u.repo).font(.mono(14, .medium)).foregroundStyle(T.ink)
                                }
                                if u.hasLoss {
                                    ForEach(u.summaryLines, id: \.self) { line in
                                        Text("· \(line)").font(.sans(14)).foregroundStyle(T.ink)
                                    }
                                } else {
                                    Text("No unpushed commits or uncommitted changes.").font(.sans(14)).foregroundStyle(T.ink2)
                                }
                            }
                        }
                    }

                    if !lossy.isEmpty && inspect.managed {
                        Card {
                            Row(icon: "warning-triangle", title: "Delete anyway",
                                detail: force ? "Unpushed commits and uncommitted work will be lost" : "Enable to delete folder with local changes") {
                                Toggle("", isOn: $force).labelsHidden().tint(T.danger)
                            }
                        }
                    }
                } else if let err = store.workspaceInspectErrors[inspectKey] {
                    Text(err).font(.sans(14)).foregroundStyle(T.danger)
                } else {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Checking git status on \(store.machineName(for: id))…").font(.sans(15)).foregroundStyle(T.ink2)
                    }
                    .padding(.vertical, 8)
                }

                if let errorText {
                    Text(errorText).font(.sans(14)).foregroundStyle(T.danger)
                }

                Button { deleteNow() } label: {
                    if busy { ProgressView().tint(T.onDanger) } else { Text("Delete \(name)") }
                }
                .buttonStyle(.oasis(.destructive))
                .disabled(busy || inspect == nil || blockedByLoss)
                .needsMac("Deleting a workspace")
                .environment(\.fullWidthButtons, true)
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Delete \(name)?")
            } trailing: {
                RefreshButton { store.inspectWorkspace(id) }
            }
        }
        .task { store.inspectWorkspace(id) }
        .presentationBackground(T.canvas)
    }

    private func deleteNow() {
        busy = true
        errorText = nil
        Task { @MainActor in
            do {
                let res = try await store.deleteWorkspace(id, force: force)
                busy = false
                if res.deleted {
                    dismiss()
                    store.flash("Workspace deleted")
                    done()
                } else {
                    store.inspectWorkspace(id)
                    errorText = "Unpushed changes blocked delete. Enable “Delete anyway” above to remove."
                }
            } catch {
                busy = false
                errorText = error.localizedDescription
            }
        }
    }
}

// MARK: - Add a repo

struct AddRepoSheet: View {
    enum Mode: String, CaseIterable { case clone = "Clone existing", createNew = "New repo" }

    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let id: String

    @State private var mode: Mode = .clone
    @State private var search = ""
    @State private var newName = ""
    @State private var isPrivate = true
    @State private var busySlug: String?
    @State private var errorText: String?

    private var machine: String { store.machine(of: id) }
    private var handle: String? { store.githubLogin(for: machine) }

    private var newSlug: String {
        let base = newName.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: #"[^a-z0-9._-]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return base.isEmpty ? "repo" : base
    }

    var body: some View {
        let have = Set(store.workspace(id)?.allRepos ?? [])
        let all = store.githubReposByMachine[machine] ?? []
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let filtered = all.filter { !have.contains($0.id) && (q.isEmpty || $0.id.lowercased().contains(q)) }

        NavigationStack {
            Page(spacing: 18) {
                Segmented(options: Mode.allCases.map { ($0, $0.rawValue) }, selection: $mode)

                if let errorText {
                    Text(errorText).font(.sans(14)).foregroundStyle(T.danger)
                }

                if mode == .clone {
                    Card {
                        HStack(spacing: 10) {
                            Icon("search", size: 18, color: T.ink3)
                            TextField("Search repositories", text: $search).font(.sans(16))
                        }
                        .padding(.horizontal, 16).padding(.vertical, 13)

                        if store.githubReposLoading.contains(machine) && all.isEmpty {
                            Hairline()
                            HStack(spacing: 10) {
                                ProgressView().controlSize(.small)
                                Text("Loading GitHub repositories…").font(.sans(14)).foregroundStyle(T.ink2)
                            }
                            .padding(16)
                        } else if filtered.isEmpty {
                            Hairline()
                            Text("No matching repositories left to add.").font(.sans(14)).foregroundStyle(T.ink2).padding(16)
                        } else {
                            ForEach(filtered) { r in
                                Hairline()
                                Button { add(r.id, create: false) } label: {
                                    Row(icon: r.isPrivate ? "lock" : "github", title: r.id,
                                        detail: [r.role, r.updatedAt?.shortAgo].compactMap { $0 }.joined(separator: " · ")) {
                                        if busySlug == r.id { ProgressView().controlSize(.small) }
                                        else { Icon("plus", size: 18, color: T.accent) }
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(busySlug != nil)
                            }
                        }
                    }
                } else {
                    Card {
                        TextField("Repository name", text: $newName)
                            .font(.sans(16)).padding(.horizontal, 16).padding(.vertical, 13)
                        Hairline()
                        Row(icon: "github", title: "Repository") {
                            Text(handle.map { "\($0)/\(newSlug)" } ?? "gh not signed in")
                                .font(.mono(13)).foregroundStyle(handle == nil ? T.danger : T.ink2)
                        }
                        Hairline()
                        Row(icon: "lock", title: "Private") {
                            Toggle("", isOn: $isPrivate).labelsHidden().tint(T.toggle)
                        }
                    }
                    Button {
                        guard let handle else { return }
                        add("\(handle)/\(newSlug)", create: true)
                    } label: {
                        if busySlug != nil { ProgressView().tint(T.onAccent) } else { Text("Create & clone repo") }
                    }
                    .buttonStyle(.oasis(.primary))
                    .disabled(busySlug != nil || handle == nil || newName.trimmingCharacters(in: .whitespaces).isEmpty)
                    .environment(\.fullWidthButtons, true)
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Add a repo")
            } trailing: {
                RefreshButton { store.loadGithubRepos(machine: machine, fresh: true) }
            }
        }
        .onAppear {
            if store.githubReposByMachine[machine] == nil { store.loadGithubRepos(machine: machine) }
        }
        .presentationBackground(T.canvas)
    }

    private func add(_ slug: String, create: Bool) {
        busySlug = slug
        errorText = nil
        Task { @MainActor in
            do {
                try await store.addRepo(slug, to: id, create: create, isPrivate: isPrivate)
                busySlug = nil
                dismiss()
                store.flash("Added \(slug.repoName)")
            } catch {
                busySlug = nil
                errorText = error.localizedDescription
            }
        }
    }
}
