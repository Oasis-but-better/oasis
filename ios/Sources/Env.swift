import SwiftUI

// Workspace env files: lists a repo's `.env` keys and edits them. Reads `env.status` (no values), `env.reveal` and writes
// `env.set` and `env.template` (docs/protocol.md). Values live only in this screen's @State: never in a store, the disk cache or a log.

// MARK: - Model

struct EnvSummary: Hashable {
    var files = 0
    var set = 0
    var total = 0
}

struct EnvKeyInfo: Hashable {
    let key: String
    var set = false
    var inTemplate = false
    var inEnv = false
}

struct EnvFileInfo: Hashable, Identifiable {
    var id: String { path }
    let path: String
    var template: String?
    var exists = false
    var ignored = false
    var tracked = false
    var keys: [EnvKeyInfo] = []
}

struct RepoEnvInfo: Hashable {
    var workspace: String
    var repo: String
    var files: [EnvFileInfo] = []
    var readAt: Date?
}

extension Mapper {
    static func envSummary(_ j: JSON?) -> EnvSummary? {
        guard let j else { return nil }
        return EnvSummary(files: j["files"]?.int ?? 0, set: j["set"]?.int ?? 0, total: j["total"]?.int ?? 0)
    }

    static func envFile(_ j: JSON) -> EnvFileInfo? {
        guard let path = j["path"]?.string else { return nil }
        let keys = (j["keys"]?.array ?? []).compactMap { k -> EnvKeyInfo? in
            guard let key = k["key"]?.string else { return nil }
            return EnvKeyInfo(key: key, set: k["set"]?.bool ?? false, inTemplate: k["in_template"]?.bool ?? false, inEnv: k["in_env"]?.bool ?? false)
        }
        return EnvFileInfo(path: path, template: j["template"]?.string, exists: j["exists"]?.bool ?? false,
                           ignored: j["ignored"]?.bool ?? false, tracked: j["tracked"]?.bool ?? false, keys: keys)
    }

    static func repoEnv(_ j: JSON) -> RepoEnvInfo? {
        guard let ws = j["workspace"]?.string, let repo = j["repo"]?.string else { return nil }
        return RepoEnvInfo(workspace: ws, repo: repo, files: (j["files"]?.array ?? []).compactMap(envFile),
                           readAt: j["read_at"]?.string.flatMap(Wire.date))
    }
}

/// "3 of 8 set".
func envLabel(_ s: EnvSummary) -> String { "\(s.set) of \(s.total) set" }

struct EnvChange: Hashable {
    enum Kind { case added, changed }
    let key: String
    let value: String
    let kind: Kind
}

/// What copying `remote` onto `local` changes: keys that are new here or differ. An empty remote value is skipped. Never removes.
func envCopyPlan(local: [String: String], remote: [String: String]) -> [EnvChange] {
    remote.keys.sorted().compactMap { k in
        guard let v = remote[k], !v.isEmpty else { return nil }
        guard let have = local[k] else { return EnvChange(key: k, value: v, kind: .added) }
        return have == v ? nil : EnvChange(key: k, value: v, kind: .changed)
    }
}

/// The keys a save sends. `baseline` is what a reveal showed (nil while values are hidden: then only a typed value counts).
func envChanges(edits: [String: String], baseline: [String: String]?) -> [String: String] {
    edits.filter { k, v in baseline.map { v != ($0[k] ?? "") } ?? !v.isEmpty }
}

/// Key names that only one side has: in `.env` but not in the template, and in the template but not in `.env`. No values.
func envDrift(_ file: EnvFileInfo) -> (onlyEnv: [String], onlyTemplate: [String]) {
    (file.keys.filter { $0.inEnv && !$0.inTemplate }.map(\.key), file.keys.filter { $0.inTemplate && !$0.inEnv }.map(\.key))
}

/// The template's file name, as the screen names it ("Also add to .env.example"). `.env.example` when the repo has none yet.
func envTemplateName(_ file: EnvFileInfo) -> String { file.template.map { String($0.split(separator: "/").last ?? "") } ?? ".env.example" }

/// "2 keys not in .env.example".
func envDriftLabel(count: Int, template: String) -> String { "\(count) key\(count == 1 ? "" : "s") not in \(template)" }

func isValidEnvKey(_ s: String) -> Bool { s.range(of: "^[A-Za-z_][A-Za-z0-9_.]*$", options: .regularExpression) != nil }

/// The repo a workspace file belongs to: the one whose folder holds `path` (the deepest wins).
func envRepo(for path: String, in ws: Workspace) -> String? {
    ws.allRepos
        .map { (repo: $0, dir: ws.dir(of: $0)) }
        .filter { $0.dir.isEmpty || path == $0.dir || path.hasPrefix($0.dir + "/") }
        .max { $0.dir.count < $1.dir.count }?.repo
}

// MARK: - Commands

struct EnvCopySource: Identifiable, Hashable {
    var id: String { ref.key }
    let ref: WorkspaceRef
    let mac: String
}

extension AppStore {
    func repoEnv(_ ws: WorkspaceRef, _ repo: String) -> RepoEnvInfo? {
        repoEnvs["\(ws.machine)|\(ws.id)|\(repo)"]
    }

    func loadRepoEnv(_ ws: WorkspaceRef, _ repo: String) {
        guard let live else { return }
        repoEnvErrors["\(ws.machine)|\(ws.id)|\(repo)"] = nil
        live.read("env.status", .obj(["workspace": .string(ws.id), "repo": .string(repo)]), machine: ws.machine) { [weak self] err in
            self?.repoEnvErrors["\(ws.machine)|\(ws.id)|\(repo)"] = err
        }
    }

    /// A fresh `env.status`, waiting for the Mac's reply.
    func freshRepoEnv(_ ws: WorkspaceRef, _ repo: String) async -> RepoEnvInfo? {
        let key = "\(ws.machine)|\(ws.id)|\(repo)"
        repoEnvs[key] = nil
        loadRepoEnv(ws, repo)
        for _ in 0..<50 {
            if let info = repoEnvs[key] { return info }
            if repoEnvErrors[key] != nil { return nil }
            try? await Task.sleep(for: .milliseconds(200))
        }
        return nil
    }

    /// The values of one file, from the Mac to this screen only.
    func revealEnv(_ ws: WorkspaceRef, _ repo: String, path: String) async throws -> [String: String] {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync("env.reveal", .obj(["workspace": .string(ws.id), "repo": .string(repo), "path": .string(path)]),
                                            machine: ws.machine, timeoutSeconds: 30)
        var out: [String: String] = [:]
        if case .object(let o)? = r?["values"] { for (k, v) in o { if let s = v.string { out[k] = s } } }
        return out
    }

    /// `remove` keys are sent as `null`: the Mac deletes their lines.
    func setEnv(_ ws: WorkspaceRef, _ repo: String, path: String, values: [String: String], remove: [String] = [], exclude: Bool) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        var sent = values.mapValues { JSON.string($0) }
        for k in remove { sent[k] = JSON.null }
        _ = try await live.commandAsync("env.set", .obj([
            "workspace": .string(ws.id), "repo": .string(repo), "path": .string(path),
            "values": .object(sent),
            "exclude": exclude ? .bool(true) : nil,
        ]), machine: ws.machine, timeoutSeconds: 30)
        loadRepoEnv(ws, repo)
    }

    /// Key names into or out of the template next to `path`. No values are sent.
    func templateEnv(_ ws: WorkspaceRef, _ repo: String, path: String, add: [String] = [], remove: [String] = []) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("env.template", .obj([
            "workspace": .string(ws.id), "repo": .string(repo), "path": .string(path),
            "add": add.isEmpty ? nil : .array(add.map { .string($0) }),
            "remove": remove.isEmpty ? nil : .array(remove.map { .string($0) }),
        ]), machine: ws.machine, timeoutSeconds: 30)
        loadRepoEnv(ws, repo)
    }

    /// Other live Macs that hold this repo with env files.
    func envCopySources(for ws: Workspace, repo: String) -> [EnvCopySource] {
        guard repo != "local", !repo.hasPrefix("local/") else { return [] }
        return workspaces.compactMap { other in
            guard other.machine != ws.machine, !other.archived, link(of: other.machine) == .live,
                  other.allRepos.contains(repo), (other.repoEnv[repo]?.files ?? 0) > 0 else { return nil }
            return EnvCopySource(ref: other.ref, mac: machineLabel(other.machine))
        }
    }
}

/// The text for an `env.*` failure. The Mac's code stays readable and no value is ever in it.
func envErrorText(_ error: Error) -> String {
    let t = error.localizedDescription
    if t.contains("env_tracked") { return "This file is tracked by git, so Oasis will not change it." }
    return t
}

func envNeedsExclude(_ error: Error) -> Bool { error.localizedDescription.contains("env_not_ignored") }

// MARK: - Screen

private struct NewEnvKey: Identifiable, Equatable {
    let id = UUID()
    var name = ""
    var value = ""
    var toTemplate = true
}

/// A key marked for deletion: `Save` sends `null`, and the template too when `fromTemplate`.
private struct PendingDelete: Equatable {
    var path: String
    var key: String
    var fromTemplate: Bool
}

struct EnvView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var phase
    let workspace: WorkspaceRef
    let repo: String

    @State private var revealed = false
    @State private var revealing = false
    @State private var baseline: [String: [String: String]] = [:]
    @State private var edits: [String: [String: String]] = [:]
    @State private var added: [String: [NewEnvKey]] = [:]
    @State private var deleted: [PendingDelete] = []
    @State private var askDelete: (path: String, key: EnvKeyInfo, template: String)?
    @State private var saving = false
    @State private var errorText: String?
    @State private var excludePath: String?
    @State private var copySource: EnvCopySource?
    @State private var syncing = false

    private var ws: Workspace? { store.workspace(workspace) }
    private var info: RepoEnvInfo? { store.repoEnv(workspace, repo) }
    private var machine: String { workspace.machine }

    var body: some View {
        Group {
            if let ws {
                Page {
                    if let info {
                        if info.files.isEmpty {
                            EmptyState(icon: "key", title: "No env file", detail: "This repo has no .env.example and no .env.")
                        }
                        // Copy first: on a fresh clone it fills most keys in one step.
                        if info.files.contains(where: { f in f.keys.contains { !$0.set } }) { copySection(ws) }
                        ForEach(info.files) { file in fileSection(file) }
                        if !info.files.isEmpty { saveBar }
                    } else {
                        Card(padding: 16) {
                            if let err = store.repoEnvErrors["\(machine)|\(workspace.id)|\(repo)"] {
                                Text(err).font(.sans(15)).foregroundStyle(T.ink2)
                            } else if store.link(of: machine) != .live {
                                Text("Waiting for your Mac").font(.sans(15)).foregroundStyle(T.ink2)
                            } else {
                                HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the env files on your Mac").font(.sans(15)).foregroundStyle(T.ink2) }
                            }
                        }
                    }
                    if !(info?.files.contains(where: { f in f.keys.contains { !$0.set } }) ?? false) { copySection(ws) }
                }
            } else {
                EmptyState(icon: "folder", title: "Workspace not found", detail: "It may have been archived or deleted.")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(T.canvas.ignoresSafeArea())
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: "Environment", subtitle: repo.repoName)
        } trailing: {
            if revealing { ProgressView().controlSize(.small).frame(width: 44, height: 44) }
            else if (info?.files.contains { $0.exists } ?? false) { CircleButton(icon: revealed ? "eye-closed" : "eye", label: revealed ? "Hide values" : "Show values") { toggleReveal() } }
            else { HeaderSpacer() }
        }
        .environment(\.machine, machine)
        // Again when the Mac comes back: a read sent before the link was live fails.
        .task(id: store.link(of: machine) == .live) { if store.link(of: machine) == .live { store.loadRepoEnv(workspace, repo) } }
        .task {
            // `-envCopy 1` (screenshots): open the copy sheet from the first other Mac once it is known.
            guard UserDefaults.standard.bool(forKey: "envCopy"), let ws else { return }
            for _ in 0..<20 {
                if let s = store.envCopySources(for: ws, repo: repo).first { copySource = s; return }
                try? await Task.sleep(for: .milliseconds(500))
            }
        }
        .onDisappear { wipe() }
        .onChange(of: phase) { _, p in if p != .active { wipe() } }
        .sheet(item: $copySource) { src in
            EnvCopySheet(target: workspace, repo: repo, source: src).onDisappear { store.loadRepoEnv(workspace, repo) }
        }
        .confirmationDialog("Delete \(askDelete?.key.key ?? "") from \(askDelete?.path ?? "")?",
                            isPresented: Binding(get: { askDelete != nil }, set: { if !$0 { askDelete = nil } }),
                            titleVisibility: .visible) {
            if let d = askDelete {
                Button("Delete", role: .destructive) { markDeleted(d.path, d.key.key, fromTemplate: false) }
                if d.key.inTemplate { Button("Delete and remove from \(d.template)", role: .destructive) { markDeleted(d.path, d.key.key, fromTemplate: true) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: { Text("The key goes when you tap Save.") }
        .alert("Add to this Mac's git exclude and save?", isPresented: Binding(get: { excludePath != nil }, set: { if !$0 { excludePath = nil } })) {
            Button("Cancel", role: .cancel) {}
            Button("Add and save") { if let p = excludePath { save(excluding: [p]) } }
        } message: { Text("\(excludePath ?? "This file") is not ignored by git. The exclude stays on this Mac and does not change .gitignore.") }
    }

    // MARK: Sections

    @ViewBuilder private func fileSection(_ file: EnvFileInfo) -> some View {
        let blocked = file.tracked
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(file.path).font(.mono(13)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
                Spacer()
                if file.tracked { Tag(text: "Tracked by git", color: T.danger) }
                else if file.exists && !file.ignored { Tag(text: "Not ignored", color: T.warning) }
                else if !file.exists { Tag(text: "New", color: T.ink2) }
            }
            .padding(.horizontal, 4)
            driftRow(file)
            Card {
                ForEach(Array(file.keys.enumerated()), id: \.element.key) { i, k in
                    if i > 0 { Hairline(inset: 16) }
                    keyRow(file, k, locked: blocked)
                }
                ForEach(added[file.path] ?? []) { item in
                    if !file.keys.isEmpty || item.id != added[file.path]?.first?.id { Hairline(inset: 16) }
                    newKeyRow(file.path, item, templateName: envTemplateName(file))
                }
                if !blocked {
                    if !file.keys.isEmpty || !(added[file.path] ?? []).isEmpty { Hairline(inset: 16) }
                    Button { added[file.path, default: []].append(NewEnvKey()) } label: {
                        Row(icon: "plus", title: "Add key", iconColor: T.accent, titleColor: T.accent)
                    }
                    .buttonStyle(.plain)
                }
            }
            if blocked {
                Text("Oasis never edits a file that git tracks.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
        }
    }

    @ViewBuilder private func keyRow(_ file: EnvFileInfo, _ k: EnvKeyInfo, locked: Bool) -> some View {
        let pending = deleted.first { $0.path == file.path && $0.key == k.key }
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(k.key).font(.mono(13.5)).foregroundStyle(pending == nil ? T.ink : T.ink3).strikethrough(pending != nil)
                    .lineLimit(1).truncationMode(.middle)
                Spacer()
                if pending != nil {
                    Button { deleted.removeAll { $0.path == file.path && $0.key == k.key } } label: { Tag(text: "Will delete · Undo", color: T.danger) }
                        .buttonStyle(.plain)
                } else {
                    if !k.inTemplate { Text("not in template").font(.sans(12)).foregroundStyle(T.ink3) }
                    if k.set { Icon("check", size: 14, color: T.success) } else { Tag(text: "Missing", color: T.warning) }
                }
            }
            if pending == nil { valueField(file.path, key: k.key, locked: locked) }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .contentShape(Rectangle())
        .contextMenu {
            if !locked && pending == nil {
                Button(role: .destructive) { askDelete = (file.path, k, envTemplateName(file)) } label: { Label("Delete key", systemImage: "trash") }
            }
        }
        .simultaneousGesture(DragGesture(minimumDistance: 30).onEnded { g in
            if !locked, pending == nil, g.translation.width < -60, abs(g.translation.height) < 30 { askDelete = (file.path, k, envTemplateName(file)) }
        })
    }

    /// Keys that are only in `.env`: names first, then one action that adds them to the template.
    @ViewBuilder private func driftRow(_ file: EnvFileInfo) -> some View {
        let names = envDrift(file).onlyEnv
        if !names.isEmpty && file.exists {
            Card {
                Row(icon: "warning-triangle", title: envDriftLabel(count: names.count, template: envTemplateName(file)),
                    detail: names.joined(separator: ", "), detailLines: 3, iconColor: T.warning) { EmptyView() }
                Hairline(inset: 16)
                Button { addDrift(file, names) } label: {
                    Row(icon: "plus", title: "Add to \(envTemplateName(file))", iconColor: T.accent, titleColor: T.accent) {
                        if syncing { ProgressView().controlSize(.small) } else { EmptyView() }
                    }
                }
                .buttonStyle(.plain).disabled(syncing)
            }
            .needsMac("Changing the template")
        }
    }

    private func newKeyRow(_ path: String, _ item: NewEnvKey, templateName: String) -> some View {
        let binding = Binding<NewEnvKey>(
            get: { added[path]?.first { $0.id == item.id } ?? item },
            set: { v in if let i = added[path]?.firstIndex(where: { $0.id == item.id }) { added[path]?[i] = v } })
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                TextField("KEY_NAME", text: binding.name)
                    .font(.mono(13.5)).textInputAutocapitalization(.characters).autocorrectionDisabled()
                if !binding.wrappedValue.name.isEmpty && !isValidEnvKey(binding.wrappedValue.name) { Tag(text: "Invalid name", color: T.danger) }
                Button { added[path]?.removeAll { $0.id == item.id } } label: { Icon("xmark", size: 16, color: T.ink3) }
                    .buttonStyle(.plain).accessibilityLabel("Remove key")
            }
            field(binding.value, placeholder: "Set")
            Toggle("Also add to \(templateName)", isOn: binding.toTemplate)
                .font(.sans(14)).foregroundStyle(T.ink2).tint(T.accent)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
    }

    private func valueField(_ path: String, key: String, locked: Bool) -> some View {
        let base = revealed ? baseline[path]?[key] : nil
        let binding = Binding<String>(
            get: { edits[path]?[key] ?? base ?? "" },
            set: { edits[path, default: [:]][key] = $0 })
        return field(binding, placeholder: (info?.files.first { $0.path == path }?.keys.first { $0.key == key }?.set ?? false) ? "Set" : "Not set")
            .disabled(locked).opacity(locked ? 0.5 : 1)
    }

    @ViewBuilder private func field(_ text: Binding<String>, placeholder: String) -> some View {
        Group {
            if revealed { TextField(placeholder, text: text) } else { SecureField(placeholder, text: text) }
        }
        .font(.mono(14)).foregroundStyle(T.ink)
        .textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(.none)
        .padding(.horizontal, 12).padding(.vertical, 10)
        .background(T.well, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private struct FilePlan {
        var path: String
        var values: [String: String]
        var remove: [String]
        var templateAdd: [String]
        var templateRemove: [String]
        var count: Int { values.count + remove.count }
    }

    private var plan: [FilePlan] {
        guard let info else { return [] }
        return info.files.filter { !$0.tracked }.compactMap { f in
            let gone = deleted.filter { $0.path == f.path }
            var values = envChanges(edits: (edits[f.path] ?? [:]).filter { k, _ in !gone.contains { $0.key == k } }, baseline: revealed ? baseline[f.path] ?? [:] : nil)
            var toTemplate: [String] = []
            for n in added[f.path] ?? [] where isValidEnvKey(n.name) {
                values[n.name] = n.value
                if n.toTemplate { toTemplate.append(n.name) }
            }
            let p = FilePlan(path: f.path, values: values, remove: gone.map(\.key), templateAdd: toTemplate, templateRemove: gone.filter(\.fromTemplate).map(\.key))
            return p.count == 0 ? nil : p
        }
    }

    private var saveBar: some View {
        let count = plan.reduce(0) { $0 + $1.count }
        return VStack(alignment: .leading, spacing: 10) {
            if let errorText { Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4) }
            Button { save() } label: {
                if saving { ProgressView().tint(T.onAccent) } else { Text(count == 0 ? "Save" : "Save \(count) key\(count == 1 ? "" : "s")") }
            }
            .buttonStyle(.oasis(.primary))
            .disabled(count == 0 || saving)
            .needsMac("Saving env values")
            .environment(\.fullWidthButtons, true)
        }
    }

    @ViewBuilder private func copySection(_ ws: Workspace) -> some View {
        let sources = store.envCopySources(for: ws, repo: repo)
        if !sources.isEmpty {
            SectionLabel(text: "Copy from another Mac")
            Card {
                ForEach(Array(sources.enumerated()), id: \.element.id) { i, s in
                    if i > 0 { Hairline() }
                    Button { copySource = s } label: {
                        Row(icon: "copy", title: "Copy from \(store.machineLabel(s.mac))", detail: "Shows key names before copying") { Chevron() }
                    }
                    .buttonStyle(.plain)
                }
            }
            .needsMac("Copying env values")
        }
    }

    // MARK: Actions

    /// Drops every value from memory.
    private func wipe() {
        revealed = false
        baseline = [:]
        edits = [:]
        added = [:]
        deleted = []
    }

    private func markDeleted(_ path: String, _ key: String, fromTemplate: Bool) {
        deleted.removeAll { $0.path == path && $0.key == key }
        deleted.append(PendingDelete(path: path, key: key, fromTemplate: fromTemplate))
        edits[path]?[key] = nil
    }

    private func addDrift(_ file: EnvFileInfo, _ names: [String]) {
        guard store.reachable("Changing the template", on: machine), !syncing else { return }
        syncing = true
        errorText = nil
        Task { @MainActor in
            defer { syncing = false }
            do {
                try await store.templateEnv(workspace, repo, path: file.path, add: names)
                store.flash("Added to \(envTemplateName(file))")
            } catch { errorText = envErrorText(error) }
        }
    }

    private func toggleReveal() {
        if revealed { revealed = false; baseline = [:]; return }
        guard store.reachable("Showing env values", on: machine), let files = info?.files else { return }
        revealing = true
        errorText = nil
        Task { @MainActor in
            defer { revealing = false }
            do {
                var got: [String: [String: String]] = [:]
                for f in files where f.exists { got[f.path] = try await store.revealEnv(workspace, repo, path: f.path) }
                baseline = got
                revealed = true
            } catch { errorText = envErrorText(error) }
        }
    }

    private func save(excluding: Set<String> = []) {
        let work = plan
        guard !work.isEmpty, !saving else { return }
        saving = true
        errorText = nil
        Task { @MainActor in
            defer { saving = false }
            for item in work {
                do {
                    try await store.setEnv(workspace, repo, path: item.path, values: item.values, remove: item.remove, exclude: excluding.contains(item.path))
                    // Names only: no value goes to the template.
                    if !item.templateAdd.isEmpty || !item.templateRemove.isEmpty {
                        try await store.templateEnv(workspace, repo, path: item.path, add: item.templateAdd, remove: item.templateRemove)
                    }
                    edits[item.path] = nil
                    added[item.path] = nil
                    deleted.removeAll { $0.path == item.path }
                    if let b = baseline[item.path] { baseline[item.path] = b.merging(item.values) { _, new in new } }
                } catch {
                    if envNeedsExclude(error) { excludePath = item.path } else { errorText = envErrorText(error) }
                    return
                }
            }
            wipe()
            store.flash("Saved")
        }
    }
}

// MARK: - Copy from another Mac

private struct EnvCopyFile: Identifiable {
    var id: String { path }
    let path: String
    var changes: [EnvChange]
}

struct EnvCopySheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let target: WorkspaceRef
    let repo: String
    let source: EnvCopySource

    @State private var files: [EnvCopyFile]?
    @State private var errorText: String?
    @State private var saving = false
    @State private var excludePath: String?
    @Environment(\.scenePhase) private var phase

    private var count: Int { (files ?? []).reduce(0) { $0 + $1.changes.count } }

    var body: some View {
        NavigationStack {
            Page(spacing: 20) {
                if let files {
                    if count == 0 {
                        EmptyState(icon: "check-circle", title: "Nothing to copy", detail: "\(source.mac) has no key that is new or different.")
                    }
                    ForEach(files.filter { !$0.changes.isEmpty }) { f in
                        SectionLabel(text: f.path)
                        Card {
                            ForEach(Array(f.changes.enumerated()), id: \.element.key) { i, c in
                                if i > 0 { Hairline(inset: 16) }
                                HStack(spacing: 8) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(c.key).font(.mono(13.5)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                                        Text("••••••••").font(.mono(12)).foregroundStyle(T.ink3)
                                    }
                                    Spacer()
                                    Tag(text: c.kind == .added ? "Added" : "Changed", color: c.kind == .added ? T.success : T.warning)
                                }
                                .padding(.horizontal, 16).padding(.vertical, 12)
                            }
                        }
                    }
                } else if let errorText {
                    Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4)
                } else {
                    HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading both Macs").font(.sans(15)).foregroundStyle(T.ink2) }
                }
                if files != nil, let errorText { Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4) }
                if count > 0 {
                    Button { apply() } label: {
                        if saving { ProgressView().tint(T.onAccent) } else { Text("Copy \(count) key\(count == 1 ? "" : "s")") }
                    }
                    .buttonStyle(.oasis(.primary))
                    .disabled(saving)
                    .environment(\.fullWidthButtons, true)
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Copy from \(store.machineLabel(source.mac))", subtitle: repo.repoName)
            } trailing: { HeaderSpacer() }
        }
        .task { await load() }
        .onDisappear { files = nil }
        .onChange(of: phase) { _, p in if p != .active { files = nil; dismiss() } }
        .alert("Add to this Mac's git exclude and save?", isPresented: Binding(get: { excludePath != nil }, set: { if !$0 { excludePath = nil } })) {
            Button("Cancel", role: .cancel) {}
            Button("Add and save") { if let p = excludePath { apply(excluding: [p]) } }
        } message: { Text("\(excludePath ?? "This file") is not ignored by git. The exclude stays on this Mac and does not change .gitignore.") }
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }

    private func load() async {
        guard let remote = await store.freshRepoEnv(source.ref, repo) else { errorText = "\(source.mac) did not answer."; return }
        let local = await store.freshRepoEnv(target, repo)
        do {
            var out: [EnvCopyFile] = []
            for f in remote.files where f.exists {
                let theirs = try await store.revealEnv(source.ref, repo, path: f.path)
                let mine = (local?.files.contains { $0.path == f.path && $0.exists } ?? false) ? try await store.revealEnv(target, repo, path: f.path) : [:]
                out.append(EnvCopyFile(path: f.path, changes: envCopyPlan(local: mine, remote: theirs)))
            }
            files = out
        } catch { errorText = envErrorText(error) }
    }

    private func apply(excluding: Set<String> = []) {
        guard let work = files, !saving else { return }
        saving = true
        errorText = nil
        Task { @MainActor in
            defer { saving = false }
            for f in work where !f.changes.isEmpty {
                do {
                    try await store.setEnv(target, repo, path: f.path, values: Dictionary(uniqueKeysWithValues: f.changes.map { ($0.key, $0.value) }),
                                           exclude: excluding.contains(f.path))
                    files = files?.map { $0.path == f.path ? EnvCopyFile(path: $0.path, changes: []) : $0 }
                } catch {
                    if envNeedsExclude(error) { excludePath = f.path } else { errorText = envErrorText(error) }
                    return
                }
            }
            files = nil
            store.flash("Copied from \(source.mac)")
            dismiss()
        }
    }
}
