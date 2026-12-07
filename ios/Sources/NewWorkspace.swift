import SwiftUI

struct NewWorkspaceSheet: View {
    enum Source: String, CaseIterable {
        case repo = "GitHub repos"
        case new = "New repo"
        case folder = "Local folder"
    }

    enum RepoFilter: String, CaseIterable {
        case all = "All"
        case owner = "Yours"
        case collaborator = "Shared"
        case priv = "Private"
    }

    @Environment(AppStore.self) private var store
    @Environment(Nav.self) private var nav
    @Environment(\.dismiss) private var dismiss
    var onCreated: (WorkspaceRef) -> Void

    @State private var machine: String

    /// `preselect` is the Mac to target; nil picks the default Mac.
    init(preselect: String? = nil, onCreated: @escaping (WorkspaceRef) -> Void) {
        self.onCreated = onCreated
        _machine = State(initialValue: preselect ?? "")
    }
    @State private var name = ""
    @State private var source: Source = .repo
    @State private var picked: [String] = []
    @State private var search = ""
    @State private var repoFilter: RepoFilter = .all
    @State private var privateRepo = true
    @State private var folderPath = ""
    @State private var claudeHost = false
    @State private var agyHost = false
    @State private var showingFolderPicker = false
    @State private var busy = false
    @State private var failed: String?

    private var activeMachine: String {
        store.machines.contains { $0.id == machine } ? machine : defaultMachine
    }
    /// The Mac of the Workspace tab's current workspace, else the first live Mac, else the first paired one.
    private var defaultMachine: String {
        if let m = nav.currentWorkspace?.machine, store.machine(for: m) != nil { return m }
        return store.machines.first { store.link(of: $0.id) == .live }?.id ?? store.machines.first?.id ?? ""
    }
    private var activeMachineLabel: String {
        store.machine(for: activeMachine)?.label ?? activeMachine
    }
    private var rootPath: String {
        store.workspaceRoot(for: activeMachine) ?? "~/Workspaces"
    }
    private var githubLogin: String? {
        store.githubLogin(for: activeMachine)
    }

    private var slug: String {
        let s = name.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: #"[^a-z0-9._-]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return s.isEmpty ? "workspace" : s
    }

    private var newRepoSlug: String {
        if let handle = githubLogin, !handle.isEmpty { return "\(handle)/\(slug)" }
        return slug
    }

    private var canCreate: Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !busy, store.link(of: activeMachine) == .live else { return false }
        switch source {
        case .repo: return !picked.isEmpty
        case .new: return githubLogin != nil
        case .folder: return !folderPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if busy || failed != nil {
                    progressView
                } else {
                    formView
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "New workspace", subtitle: store.machines.count > 1 ? activeMachineLabel : nil)
            } trailing: {
                if !busy && failed == nil {
                    CircleButton(icon: "check", label: "Create", action: create)
                        .disabled(!canCreate)
                        .needsMac("Creating a workspace")
                        .environment(\.machine, activeMachine)
                } else {
                    HeaderSpacer()
                }
            }
        }
        .task(id: activeMachine) {
            if machine.isEmpty { machine = defaultMachine }
            if store.githubReposByMachine[activeMachine] == nil {
                store.loadGithubRepos(machine: activeMachine)
            }
        }
        .sheet(isPresented: $showingFolderPicker) {
            HostFolderPicker(machine: activeMachine, initialPath: folderPath.isEmpty ? nil : folderPath) { pickedPath in
                folderPath = pickedPath
                if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let tail = (pickedPath as NSString).lastPathComponent
                    if !tail.isEmpty, tail != "~" {
                        name = tail.replacingOccurrences(of: "-", with: " ").capitalized
                    }
                }
            }
        }
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }

    private var formView: some View {
        Page(spacing: 22) {
            if store.machines.count > 1 {
                SectionLabel(text: "Mac")
                Card {
                    Menu {
                        Picker("Mac", selection: $machine) {
                            ForEach(store.machines) { m in
                                Text("\(m.label) · \(store.workspaceRoot(for: m.id) ?? "~/Workspaces")").tag(m.id)
                            }
                        }
                        .pickerStyle(.inline)
                    } label: {
                        Row(icon: store.machine(for: activeMachine)?.icon ?? "sf.macmini", title: "Target Mac",
                            detail: "Workspace Home: \(rootPath)") {
                            ValueChevron(value: activeMachineLabel)
                        }
                    }
                    .buttonStyle(.plain)
                }
            }

            if store.link(of: activeMachine) != .live {
                Card {
                    Row(icon: "warning-triangle", title: "\(activeMachineLabel) not connected",
                        detail: "Creating a workspace needs it online", iconColor: T.warning) { EmptyView() }
                }
            }

            SectionLabel(text: "Source")
            Segmented(options: Source.allCases.map { ($0, $0.rawValue) }, selection: $source)

            switch source {
            case .repo:
                repoList
            case .new:
                newRepoCard
            case .folder:
                existingFolderCard
            }

            SectionLabel(text: "Workspace")
            Card {
                TextField("Name (for example Fulcrum)", text: $name)
                    .font(.sans(16))
                    .padding(.horizontal, 16).padding(.vertical, 14)
                if source != .folder {
                    Hairline()
                    layoutPreview
                }
            }

            SectionLabel(text: "Agents")
            Card {
                Row(icon: Agent.claude.icon, title: Agent.claude.title, detail: "Start sessions from the Claude app") {
                    Toggle("", isOn: $claudeHost).labelsHidden().tint(T.toggle)
                }
                Hairline()
                Row(icon: Agent.agy.icon, title: Agent.agy.title, detail: "Offer this workspace to Antigravity") {
                    Toggle("", isOn: $agyHost).labelsHidden().tint(T.toggle)
                }
            }
        }
    }

    private var repoList: some View {
        let all = store.githubReposByMachine[activeMachine] ?? []
        let loading = store.githubReposLoading.contains(activeMachine)
        let err = store.githubReposErrors[activeMachine]
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let filtered = all.filter { r in
            let roleMatch: Bool = switch repoFilter {
            case .all: true
            case .owner: r.role == "owner"
            case .collaborator: r.role != "owner"
            case .priv: r.isPrivate
            }
            let queryMatch = q.isEmpty || r.id.lowercased().contains(q) || (r.description?.lowercased().contains(q) ?? false)
            return roleMatch && queryMatch
        }

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                SectionLabel(text: "GitHub repositories")
                Spacer()
                Button { store.loadGithubRepos(machine: activeMachine, fresh: true) } label: {
                    HStack(spacing: 4) {
                        if loading { ProgressView().controlSize(.mini) }
                        Text(loading ? "Loading…" : "Refresh").font(.sans(13, .semibold)).foregroundStyle(T.accent)
                    }
                }
                .buttonStyle(.plain)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(RepoFilter.allCases, id: \.self) { f in
                        Button { withAnimation(.snappy) { repoFilter = f } } label: {
                            Text(f.rawValue)
                                .font(.sans(13, repoFilter == f ? .semibold : .regular))
                                .foregroundStyle(repoFilter == f ? T.onAccent : T.ink)
                                .padding(.horizontal, 12).frame(height: 30)
                                .background(repoFilter == f ? T.accent : T.well, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            Card {
                HStack(spacing: 10) {
                    Icon("search", size: 18, color: T.ink3)
                    TextField("Filter owner/repo", text: $search).font(.sans(16))
                    if !picked.isEmpty {
                        Text("\(picked.count) selected").font(.mono(12, .medium)).foregroundStyle(T.accent)
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 13)

                if let err {
                    Hairline()
                    VStack(alignment: .leading, spacing: 8) {
                        Text(err).font(.sans(14)).foregroundStyle(T.danger)
                        Button("Retry") { store.loadGithubRepos(machine: activeMachine, fresh: true) }
                            .buttonStyle(.oasis(.secondary, compact: true))
                    }
                    .padding(16)
                } else if loading && all.isEmpty {
                    Hairline()
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Listing repos with gh on \(activeMachineLabel)…").font(.sans(14)).foregroundStyle(T.ink2)
                    }
                    .padding(16)
                } else if filtered.isEmpty {
                    Hairline()
                    Text(all.isEmpty ? "No GitHub repositories found." : "No repositories match your filter.")
                        .font(.sans(14)).foregroundStyle(T.ink2).padding(16)
                } else {
                    ForEach(Array(filtered.enumerated()), id: \.element.id) { _, r in
                        Hairline()
                        Button { toggle(r.id) } label: {
                            HStack(spacing: 12) {
                                Icon(r.isPrivate ? "lock" : "github", size: 18, color: r.isPrivate ? T.warning : T.ink2).frame(width: 22)
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(r.id).font(.mono(13.5, .medium)).foregroundStyle(T.ink).fixedSize(horizontal: false, vertical: true)
                                        if r.role != "owner" {
                                            Tag(text: r.role, color: T.ink2)
                                        }
                                    }
                                    let meta = [r.isPrivate ? "Private" : "Public", r.updatedAt?.shortAgo, r.description].compactMap { $0 }.filter { !$0.isEmpty }
                                    Text(meta.joined(separator: " · ")).font(.sans(12.5)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 8)
                                Icon(picked.contains(r.id) ? "check-circle" : "circle", size: 20,
                                     color: picked.contains(r.id) ? T.accent : T.ink3)
                            }
                            .padding(.horizontal, 16).padding(.vertical, 12)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            Text("Multi-select any public, private, owned, or collaborator repos. Listed via gh on \(activeMachineLabel).")
                .font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
        }
    }

    private var newRepoCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Card {
                Row(icon: "github", title: "Repository") {
                    if let handle = githubLogin {
                        Text("\(handle)/\(slug)").font(.mono(13)).foregroundStyle(T.ink)
                    } else {
                        Text("gh not signed in").font(.sans(14)).foregroundStyle(T.danger)
                    }
                }
                Hairline()
                Row(icon: "lock", title: "Private repository") {
                    Toggle("", isOn: $privateRepo).labelsHidden().tint(T.toggle)
                }
                Hairline()
                Row(icon: "page", title: "Initialized with") {
                    Text("Initial commit + main remote").font(.sans(13.5)).foregroundStyle(T.ink2)
                }
            }
            Text("Creates \(newRepoSlug) on GitHub via gh, then clones it into \(rootPath)/\(slug).")
                .font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
        }
    }

    private var existingFolderCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Card {
                Button { showingFolderPicker = true } label: {
                    Row(icon: "folder", title: "Folder on \(activeMachineLabel)",
                        detail: folderPath.isEmpty ? "Browse your Mac filesystem" : folderPath) {
                        ValueChevron(value: folderPath.isEmpty ? "Browse" : "Change")
                    }
                }
                .buttonStyle(.plain)
                .needsMac("Browsing Mac folders")
                .environment(\.machine, activeMachine)
            }
            Text("Registers an existing Mac folder without moving it. You can attach a GitHub repo afterwards.")
                .font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
        }
    }

    private var layoutPreview: some View {
        let previewRepos = source == .repo ? picked : [newRepoSlug]
        return VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 12) {
                Icon("folder", size: 18, color: T.ink2).frame(width: 22)
                Text("\(rootPath)/\(slug)").font(.mono(12.5)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.head)
                Spacer()
            }
            ForEach(Array(previewRepos.enumerated()), id: \.element) { i, r in
                HStack(spacing: 8) {
                    Text(i == previewRepos.count - 1 ? "└" : "├").font(.mono(12.5)).foregroundStyle(T.ink3)
                    Text(r.repoName).font(.mono(12.5)).foregroundStyle(T.ink2)
                }
                .padding(.leading, 34)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 13)
    }

    private var progressView: some View {
        Page {
            VStack(alignment: .leading, spacing: 6) {
                Text(failed == nil ? "Setting up \(name)…" : "Setup stopped").font(.serif(28)).foregroundStyle(T.ink)
                Text("On \(activeMachineLabel) · \(source == .folder ? folderPath : "\(rootPath)/\(slug)")")
                    .font(.mono(12)).foregroundStyle(T.ink2)
            }
            Card {
                HStack(spacing: 14) {
                    if failed != nil {
                        Icon("xmark-circle", size: 20, color: T.danger)
                    } else {
                        ProgressView().controlSize(.small)
                    }
                    Text(progressLabel)
                        .font(.sans(15.5, .medium)).foregroundStyle(T.ink)
                    Spacer()
                }
                .padding(16)
            }
            if let failed {
                VStack(alignment: .leading, spacing: 12) {
                    Text(failed).font(.sans(14)).foregroundStyle(T.danger)
                    HStack(spacing: 10) {
                        Button("Edit") { self.failed = nil; busy = false }.buttonStyle(.oasis(.secondary, compact: true))
                        Button("Retry") { self.failed = nil; create() }.buttonStyle(.oasis(.primary, compact: true))
                    }
                }
                .padding(16)
                .background(T.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        }
    }

    private var progressLabel: String {
        switch source {
        case .repo: "Cloning \(picked.count) GitHub \(picked.count == 1 ? "repository" : "repositories") on \(activeMachineLabel)…"
        case .new: "Creating \(newRepoSlug) on GitHub & cloning…"
        case .folder: "Scanning \(folderPath) on \(activeMachineLabel)…"
        }
    }

    private func toggle(_ id: String) {
        if let i = picked.firstIndex(of: id) {
            picked.remove(at: i)
        } else {
            picked.append(id)
        }
        if picked.count == 1, name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           let only = picked.first?.split(separator: "/").last {
            name = only.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
        }
    }

    private func create() {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty else { return }
        let payload: JSON
        switch source {
        case .repo:
            payload = .obj(["kind": .string("github"), "repos": .array(picked.map { .string($0) })])
        case .new:
            payload = .obj(["kind": .string("new"), "repo": .string(newRepoSlug), "private": .bool(privateRepo)])
        case .folder:
            payload = .obj(["kind": .string("folder"), "path": .string(folderPath)])
        }

        busy = true
        failed = nil
        Task { @MainActor in
            do {
                let id = try await store.createWorkspace(name: cleanName, source: payload, machine: activeMachine, claude: claudeHost, agy: agyHost)
                busy = false
                dismiss()
                store.flash("\(cleanName) ready")
                onCreated(WorkspaceRef(machine: activeMachine, id: id))
            } catch {
                busy = false
                failed = error.localizedDescription
            }
        }
    }
}

/// Live filesystem directory browser on a paired Mac (`fs.browse`).
struct HostFolderPicker: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let machine: String
    @State private var currentPath: String?
    var onPick: (String) -> Void

    init(machine: String, initialPath: String? = nil, onPick: @escaping (String) -> Void) {
        self.machine = machine
        _currentPath = State(initialValue: initialPath)
        self.onPick = onPick
    }

    private var lookupKey: String { "\(machine)|\(currentPath ?? "")" }
    private var dir: HostDirInfo? { store.hostDirs[lookupKey] }
    private var error: String? { store.hostDirErrors[lookupKey] }

    var body: some View {
        NavigationStack {
            Page {
                if let resolved = dir?.path ?? currentPath {
                    Text(resolved).font(.mono(13)).foregroundStyle(T.ink2).padding(.horizontal, 4)
                }
                Card {
                    if let parent = dir?.parent, !parent.isEmpty {
                        Button { currentPath = parent } label: {
                            Row(icon: "nav-arrow-left", title: "Up", detail: parent) { EmptyView() }
                        }
                        .buttonStyle(.plain)
                        Hairline()
                    }
                    if let error {
                        Text(error).font(.sans(14)).foregroundStyle(T.danger).padding(16)
                    } else if let entries = dir?.entries {
                        if entries.isEmpty {
                            Text("No subfolders here").font(.sans(14)).foregroundStyle(T.ink2).padding(16)
                        }
                        ForEach(Array(entries.enumerated()), id: \.element.id) { i, entry in
                            if i > 0 { Hairline() }
                            Button { currentPath = entry.path } label: {
                                Row(icon: entry.isRepo ? "github" : "folder", title: entry.name,
                                    detail: entry.repoSlug ?? (entry.isRepo ? "Local git repo" : nil)) {
                                    HStack(spacing: 6) {
                                        if entry.isRepo && !entry.hasRemote {
                                            Tag(text: "local git", color: T.warning)
                                        }
                                        Chevron()
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    } else {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("Reading folders on your Mac…").font(.sans(14)).foregroundStyle(T.ink2)
                        }
                        .padding(16)
                    }
                }
                if let chosen = dir?.path {
                    Button { onPick(chosen); dismiss() } label: {
                        Text("Use “\((chosen as NSString).lastPathComponent)”")
                    }
                    .buttonStyle(.oasis(.primary))
                    .environment(\.fullWidthButtons, true)
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Choose folder", subtitle: store.machine(for: machine)?.label)
            } trailing: {
                if let chosen = dir?.path {
                    CircleButton(icon: "check", label: "Use folder") { onPick(chosen); dismiss() }
                } else {
                    HeaderSpacer()
                }
            }
        }
        .task(id: lookupKey) {
            store.browseHostDir(machine: machine, path: currentPath)
        }
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }
}
