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


/// Key names that only one side has: in `.env` but not in the template, and in the template but not in `.env`. No values.
func envDrift(_ file: EnvFileInfo) -> (onlyEnv: [String], onlyTemplate: [String]) {
    (file.keys.filter { $0.inEnv && !$0.inTemplate }.map(\.key), file.keys.filter { $0.inTemplate && !$0.inEnv }.map(\.key))
}

/// The template's file name, as the screen names it ("Also add to .env.example"). `.env.example` when the repo has none yet.
func envTemplateName(_ file: EnvFileInfo) -> String { file.template.map { String($0.split(separator: "/").last ?? "") } ?? ".env.example" }

/// "2 keys not in .env.example".
func envDriftLabel(count: Int, template: String) -> String { "\(count) key\(count == 1 ? "" : "s") not in \(template)" }

func isValidEnvKey(_ s: String) -> Bool { s.range(of: "^[A-Za-z_][A-Za-z0-9_.]*$", options: .regularExpression) != nil }

/// Why `key` cannot be saved, or nil. `taken` holds the keys that already have a line in `.env` (minus the one being edited).
func envKeyProblem(_ key: String, taken: Set<String>) -> String? {
    if key.isEmpty { return nil }
    if !isValidEnvKey(key) { return "Use letters, digits, _ or ., starting with a letter or _." }
    if taken.contains(key) { return "\(key) is already in this file." }
    return nil
}

/// One variable from pasted `.env` text. `replaces`: the file already has a line for it.
struct EnvPasteItem: Hashable {
    let key: String
    let value: String
    let replaces: Bool
}

struct EnvPaste: Hashable {
    var items: [EnvPasteItem] = []
    /// Line numbers (from 1) that are not `KEY=value`, a comment or blank.
    var skipped: [Int] = []
}

/// Pasted `.env` text as variables, read like the Mac reads a file: `export`, quotes (double quotes unescape `\n \r \t \" \\`,
/// both may span lines), ` # comment` after a bare value, comment and blank lines skipped. A repeated key: the last one wins,
/// in the place of the first.
func envParsePaste(_ text: String, existing: Set<String> = []) -> EnvPaste {
    let lines = text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    var order: [String] = []
    var found: [String: String] = [:]
    var skipped: [Int] = []
    var i = 0
    while i < lines.count {
        let n = i + 1
        let line = String(lines[i].drop { $0 == " " || $0 == "\t" })
        i += 1
        let bare = line.trimmingCharacters(in: .whitespaces)
        if bare.isEmpty || bare.hasPrefix("#") { continue }
        guard let m = line.firstMatch(of: /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=([ \t]*)(.*)$/) else { skipped.append(n); continue }
        let key = String(m.1)
        var rest = String(m.3)
        let value: String
        if let q = rest.first, q == "'" || q == "\"" {
            var body = String(rest.dropFirst())
            let next = i
            var end = envCloseQuote(body, q)
            while end == nil && i < lines.count {
                body += "\n" + lines[i]
                i += 1
                end = envCloseQuote(body, q)
            }
            // An open quote skips its own line only; the lines after it still count (as the daemon reads them).
            guard let end else { skipped.append(n); i = next; continue }
            let raw = String(body[..<end])
            value = q == "'" ? raw : envUnescape(raw)
        } else if !m.2.isEmpty && rest.hasPrefix("#") {
            value = ""
        } else {
            if let r = rest.range(of: #"\s+#.*$"#, options: .regularExpression) { rest.removeSubrange(r) }
            value = rest.trimmingCharacters(in: .whitespaces)
        }
        if found[key] == nil { order.append(key) }
        found[key] = value
    }
    return EnvPaste(items: order.map { EnvPasteItem(key: $0, value: found[$0] ?? "", replaces: existing.contains($0)) }, skipped: skipped)
}

private func envCloseQuote(_ body: String, _ q: Character) -> String.Index? {
    if q == "'" { return body.firstIndex(of: "'") }
    var i = body.startIndex
    while i < body.endIndex {
        if body[i] == "\\" { i = body.index(after: i); if i == body.endIndex { return nil } }
        else if body[i] == "\"" { return i }
        i = body.index(after: i)
    }
    return nil
}

private func envUnescape(_ raw: String) -> String {
    var out = ""
    var esc = false
    for c in raw {
        if esc {
            switch c {
            case "n": out.append("\n")
            case "r": out.append("\r")
            case "t": out.append("\t")
            case "\"", "\\": out.append(c)
            default: out.append("\\"); out.append(c)
            }
            esc = false
        } else if c == "\\" { esc = true } else { out.append(c) }
    }
    if esc { out.append("\\") }
    return out
}

/// What saving the edit sheet sends: one `env.set` (a rename sets the new key and removes the old one) and the template change.
struct EnvEditPlan: Equatable {
    var values: [String: String] = [:]
    var remove: [String] = []
    var templateAdd: [String] = []
    var templateRemove: [String] = []
}

/// `value` is nil when it did not change and is not needed (no rename). The template follows a rename while the switch stays on.
func envEditPlan(oldKey: String, newKey: String, value: String?, wasInTemplate: Bool, inTemplate: Bool) -> EnvEditPlan {
    let renamed = newKey != oldKey
    var p = EnvEditPlan()
    if let value { p.values[newKey] = value }
    if renamed { p.remove = [oldKey] }
    if inTemplate && (!wasInTemplate || renamed) { p.templateAdd = [newKey] }
    if wasInTemplate && (!inTemplate || renamed) { p.templateRemove = [oldKey] }
    return p
}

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
        try await revealEnvFile(ws, repo, path: path).values
    }

    /// The values and the file's text as written (comments included), from the Mac to this screen only.
    func revealEnvFile(_ ws: WorkspaceRef, _ repo: String, path: String) async throws -> (values: [String: String], content: String) {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        let r = try await live.commandAsync("env.reveal", .obj(["workspace": .string(ws.id), "repo": .string(repo), "path": .string(path)]),
                                            machine: ws.machine, timeoutSeconds: 30)
        var out: [String: String] = [:]
        if case .object(let o)? = r?["values"] { for (k, v) in o { if let s = v.string { out[k] = s } } }
        return (out, r?["content"]?.string ?? "")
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

    /// Replaces the whole file with `content` (Edit as file). The Mac refuses a line that is not `KEY=value`, a comment or blank.
    func setEnvContent(_ ws: WorkspaceRef, _ repo: String, path: String, content: String, exclude: Bool) async throws {
        guard let live else { throw ConnectError.daemon("Not connected to a Mac") }
        _ = try await live.commandAsync("env.set", .obj([
            "workspace": .string(ws.id), "repo": .string(repo), "path": .string(path),
            "content": .string(content),
            "exclude": exclude ? .bool(true) : nil,
        ]), machine: ws.machine, timeoutSeconds: 30)
        loadRepoEnv(ws, repo)
    }

    /// Deletes a key from the `.env`, and from the template too when `fromTemplate`.
    func deleteEnvKey(_ ws: WorkspaceRef, _ repo: String, path: String, key: String, fromTemplate: Bool, exclude: Bool) async throws {
        try await setEnv(ws, repo, path: path, values: [:], remove: [key], exclude: exclude)
        if fromTemplate { try await templateEnv(ws, repo, path: path, remove: [key]) }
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

/// The key an edit sheet opens on.
/// How far a swiped row opens to show its Delete button.
private let envSwipeWidth: CGFloat = 88

private struct EnvKeyTarget: Identifiable {
    var id: String { "\(path)|\(key)" }
    let path: String
    let key: String
}

/// The add sheet: which file, and whether it opens on "Paste .env".
private struct EnvAddTarget: Identifiable {
    let id = UUID()
    var path: String
    var paste: Bool
}

private struct EnvFileTarget: Identifiable {
    var id: String { path }
    let path: String
}

/// A delete waiting for its confirmation. `inTemplate` offers "Delete and remove from <template>".
struct EnvDeleteAsk: Identifiable {
    var id: String { "\(path)|\(key)" }
    let path: String
    let key: String
    let inTemplate: Bool
    let template: String
}

/// A write the Mac refused because git does not ignore the file; `run` retries it with `exclude: true`.
struct EnvExcludeRetry {
    let path: String
    let run: () -> Void
}

extension View {
    func envExcludeAlert(_ retry: Binding<EnvExcludeRetry?>) -> some View {
        let r = retry.wrappedValue
        return alert("Add to this Mac's git exclude and save?", isPresented: Binding(get: { retry.wrappedValue != nil }, set: { if !$0 { retry.wrappedValue = nil } })) {
            Button("Cancel", role: .cancel) {}
            Button("Add and save") { r?.run() }
        } message: { Text("\(r?.path ?? "This file") is not ignored by git. The exclude stays on this Mac and does not change .gitignore.") }
    }

    func envDeleteDialog(_ ask: Binding<EnvDeleteAsk?>, mac: String, perform: @escaping (EnvDeleteAsk, _ fromTemplate: Bool) -> Void) -> some View {
        confirmationDialog("Delete \(ask.wrappedValue?.key ?? "") from \(ask.wrappedValue?.path ?? "")?",
                           isPresented: Binding(get: { ask.wrappedValue != nil }, set: { if !$0 { ask.wrappedValue = nil } }),
                           titleVisibility: .visible, presenting: ask.wrappedValue) { d in
            Button("Delete", role: .destructive) { perform(d, false) }
            if d.inTemplate { Button("Delete and remove from \(d.template)", role: .destructive) { perform(d, true) } }
            Button("Cancel", role: .cancel) {}
        } message: { d in Text("The line goes from \(d.path) on \(mac) now.") }
    }
}

/// The label over a sheet field, in the `SectionLabel` type.
private struct EnvFieldLabel<Trailing: View>: View {
    let text: String
    @ViewBuilder var trailing: Trailing
    var body: some View {
        HStack {
            Text(text).font(.sans(13, .semibold, relativeTo: .footnote)).foregroundStyle(T.ink2)
            Spacer()
            trailing
        }
        .padding(.horizontal, 4)
        .frame(minHeight: 24)
    }
}

extension EnvFieldLabel where Trailing == EmptyView {
    init(text: String) { self.init(text: text) { EmptyView() } }
}

/// A multiline mono field on a card: values, pasted `.env` text, a whole file.
private struct EnvTextEditor: View {
    @Binding var text: String
    var placeholder: String
    var minHeight: CGFloat = 96
    var body: some View {
        ZStack(alignment: .topLeading) {
            if text.isEmpty {
                Text(placeholder).font(.mono(14)).foregroundStyle(T.ink3)
                    .padding(.horizontal, 5).padding(.vertical, 8)
                    .allowsHitTesting(false)
            }
            TextEditor(text: $text)
                .font(.mono(14)).foregroundStyle(T.ink)
                .scrollContentBackground(.hidden)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .frame(minHeight: minHeight)
        }
        .padding(.horizontal, 11).padding(.vertical, 6)
    }
}

/// The fixed mask: never hints at a value's length.
private let envMask = "••••••••"

struct EnvView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var phase
    let workspace: WorkspaceRef
    let repo: String

    /// Revealed values by file path, from `env.reveal`. Memory only: wiped on leave and when the app leaves the foreground.
    @State private var values: [String: [String: String]] = [:]
    /// Rows whose value shows, as `path|key`.
    @State private var shown: Set<String> = []
    /// Rows waiting for `env.reveal`, as `path|key`.
    @State private var revealing: Set<String> = []
    @State private var editing: EnvKeyTarget?
    @State private var adding: EnvAddTarget?
    @State private var fileEditing: EnvFileTarget?
    @State private var askDelete: EnvDeleteAsk?
    /// The row swiped open to show its Delete button, as `path|key`, and the live drag of a row.
    @State private var swiped: String?
    @State private var drag: (id: String, dx: CGFloat)?
    @State private var copySource: EnvCopySource?
    @State private var retry: EnvExcludeRetry?
    @State private var errorText: String?
    @State private var syncing: String?
    @State private var launched = false

    private var ws: Workspace? { store.workspace(workspace) }
    private var info: RepoEnvInfo? { store.repoEnv(workspace, repo) }
    private var machine: String { workspace.machine }
    private var mac: String { store.machineLabel(machine) }
    private var writable: [EnvFileInfo] { (info?.files ?? []).filter { !$0.tracked } }

    var body: some View {
        Group {
            if let ws {
                Page(spacing: 22) {
                    if let info { loaded(ws, info) } else { loadingCard }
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
            if let info, !info.files.isEmpty {
                if !writable.isEmpty { CircleButton(icon: "plus", label: "Add variable") { add(paste: false) } }
                CircleMenu(icon: "more-horiz", label: "Environment actions", items: menuItems(info))
            } else {
                HeaderSpacer()
            }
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
        .task(id: info == nil) { openLaunchSheet() }
        // A sheet or the file editor covering the screen can count as leaving it: values go, open sheets keep their own.
        .onDisappear { wipe() }
        .onChange(of: phase) { _, p in
            guard p != .active else { return }
            wipe()
            editing = nil; adding = nil; fileEditing = nil
        }
        .sheet(item: $copySource) { src in
            EnvCopySheet(target: workspace, repo: repo, source: src).onDisappear { store.loadRepoEnv(workspace, repo) }
        }
        .sheet(item: $editing) { t in
            if let f = info?.files.first(where: { $0.path == t.path }), let k = f.keys.first(where: { $0.key == t.key }) {
                EnvEditSheet(workspace: workspace, repo: repo, file: f, original: k,
                             known: values[t.path]?[t.key], startShown: shown.contains(t.id)) { newKey, value in
                    applySaved(path: t.path, old: t.key, new: newKey, value: value)
                } onDeleted: { forget(t.path) }
            }
        }
        .sheet(item: $adding) { t in
            EnvAddSheet(workspace: workspace, repo: repo, files: writable, path: t.path, paste: t.paste) { path in forget(path) }
        }
        .fullScreenCover(item: $fileEditing) { t in
            EnvFileEditor(workspace: workspace, repo: repo, path: t.path) { forget(t.path) }
        }
        .envDeleteDialog($askDelete, mac: mac) { d, fromTemplate in delete(d, fromTemplate: fromTemplate) }
        .envExcludeAlert($retry)
    }

    private var loadingCard: some View {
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

    @ViewBuilder private func loaded(_ ws: Workspace, _ info: RepoEnvInfo) -> some View {
        if info.files.isEmpty {
            EmptyState(icon: "key", title: "No env file", detail: "This repo has no .env.example and no .env.")
        }
        copyNotice(ws, info)
        if let errorText { Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4) }
        ForEach(info.files) { file in fileSection(file) }
    }

    // MARK: Notices

    /// One line per other Mac that can fill the missing keys.
    @ViewBuilder private func copyNotice(_ ws: Workspace, _ info: RepoEnvInfo) -> some View {
        let missing = info.files.reduce(0) { $0 + $1.keys.filter { !$0.set }.count }
        let sources = store.envCopySources(for: ws, repo: repo)
        if !sources.isEmpty && (missing > 0 || info.files.isEmpty) {
            Card {
                ForEach(Array(sources.enumerated()), id: \.element.id) { i, s in
                    if i > 0 { Hairline() }
                    Button { copySource = s } label: {
                        Row(icon: "copy", title: "Copy from \(store.machineLabel(s.mac))",
                            detail: missing > 0 ? "\(missing) key\(missing == 1 ? " is" : "s are") not set here" : "Shows key names before copying") { Chevron() }
                    }
                    .buttonStyle(.plain)
                }
            }
            .needsMac("Copying env values")
        }
    }

    /// Keys only in `.env`: one compact row, names first, with the action that adds them to the template.
    @ViewBuilder private func driftRow(_ file: EnvFileInfo) -> some View {
        let names = envDrift(file).onlyEnv
        if !names.isEmpty && file.exists && !file.tracked {
            Card {
                Row(icon: "warning-triangle", title: envDriftLabel(count: names.count, template: envTemplateName(file)),
                    detail: names.joined(separator: ", "), detailLines: 2, iconColor: T.warning) {
                    if syncing == file.path {
                        ProgressView().controlSize(.small)
                    } else {
                        Button("Add") { addDrift(file, names) }.buttonStyle(.oasis(.quiet, compact: true))
                            .accessibilityLabel("Add to \(envTemplateName(file))")
                    }
                }
            }
            .needsMac("Changing the template")
        }
    }

    // MARK: Files and rows

    @ViewBuilder private func fileSection(_ file: EnvFileInfo) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            fileHeader(file)
            driftRow(file)
            Card {
                if file.keys.isEmpty {
                    if file.tracked {
                        Row(icon: nil, title: "No variables", titleColor: T.ink2)
                    } else {
                        Button { adding = EnvAddTarget(path: file.path, paste: false) } label: {
                            Row(icon: "plus", title: "Add variable", iconColor: T.accent, titleColor: T.accent)
                        }
                        .buttonStyle(.plain)
                    }
                }
                ForEach(Array(file.keys.enumerated()), id: \.element.key) { i, k in
                    if i > 0 { Hairline(inset: 16) }
                    keyRow(file, k)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            if file.tracked {
                Text("Oasis never edits a file that git tracks.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
        }
    }

    private func fileHeader(_ file: EnvFileInfo) -> some View {
        let set = file.keys.filter(\.set).count
        let template = file.template.map { " · \(envTemplateName(EnvFileInfo(path: file.path, template: $0)))" } ?? " · No template"
        return HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(file.path).font(.mono(14, .medium)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                Text("\(set) of \(file.keys.count) set\(template)").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
            }
            Spacer(minLength: 8)
            if file.tracked { Tag(text: "Tracked by git", color: T.danger) }
            else if file.exists && !file.ignored { Tag(text: "Not ignored", color: T.warning) }
            else if !file.exists { Tag(text: "New") }
        }
        .padding(.horizontal, 4)
    }

    @ViewBuilder private func keyRow(_ file: EnvFileInfo, _ k: EnvKeyInfo) -> some View {
        let id = "\(file.path)|\(k.key)"
        let value = values[file.path]?[k.key]
        let isShown = shown.contains(id) && value != nil
        let canEdit = !file.tracked
        let open: CGFloat = swiped == id ? -envSwipeWidth : 0
        let offset = min(0, max(-envSwipeWidth * 1.4, open + (drag?.id == id ? drag!.dx : 0)))
        ZStack(alignment: .trailing) {
            if canEdit && offset < 0 {
                Button { swiped = nil; askDelete = deleteAsk(file, k) } label: {
                    VStack(spacing: 4) {
                        Icon("trash", size: 19, color: .white)
                        Text("Delete").font(.sans(13, .medium)).foregroundStyle(.white)
                    }
                    .frame(width: max(envSwipeWidth, -offset)).frame(maxHeight: .infinity)
                    .background(T.danger)
                }
                .buttonStyle(.plain)
            }
            rowBody(file, k, id: id, value: value, isShown: isShown)
                .background(T.card)
                .contentShape(Rectangle())
                // A tap, not a Button: a sideways drag must not open the editor.
                .onTapGesture {
                    if swiped != nil { withAnimation(.snappy) { swiped = nil }; return }
                    if canEdit { editing = EnvKeyTarget(path: file.path, key: k.key) }
                }
                .accessibilityAddTraits(.isButton)
                .accessibilityAction(named: "Delete") { if canEdit { askDelete = deleteAsk(file, k) } }
                // Last, so the tap area moves with the row and the Delete button behind it takes taps.
                .offset(x: offset)
        }
        .contextMenu {
            if k.set {
                Button { copy(file.path, k.key) } label: { Label { Text("Copy value") } icon: { MenuGlyph.image("copy") } }
            }
            if canEdit {
                Button { editing = EnvKeyTarget(path: file.path, key: k.key) } label: { Label { Text("Edit") } icon: { MenuGlyph.image("edit-pencil") } }
                Button(role: .destructive) { askDelete = deleteAsk(file, k) } label: { Label { Text("Delete") } icon: { MenuGlyph.image("trash", T.danger) } }
            }
        }
        .simultaneousGesture(DragGesture(minimumDistance: 16).onChanged { g in
            guard canEdit, abs(g.translation.width) > abs(g.translation.height) else { return }
            drag = (id, g.translation.width)
        }.onEnded { g in
            guard drag?.id == id else { return }
            let end = open + g.predictedEndTranslation.width
            withAnimation(.snappy) {
                drag = nil
                swiped = end < -envSwipeWidth / 2 ? id : (swiped == id ? nil : swiped)
            }
        })
    }

    @ViewBuilder private func rowBody(_ file: EnvFileInfo, _ k: EnvKeyInfo, id: String, value: String?, isShown: Bool) -> some View {
        HStack(spacing: 4) {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 8) {
                            Text(k.key).font(.mono(14.5, .medium)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                            if !k.set { Tag(text: "Not set", color: T.warning) }
                        }
                        if isShown, let value, !value.isEmpty {
                            Text(value).font(.mono(13)).foregroundStyle(T.ink2).lineLimit(3).multilineTextAlignment(.leading)
                        } else if k.set && !isShown {
                            Text(envMask).font(.mono(13)).foregroundStyle(T.ink3).accessibilityLabel("Hidden value")
                        } else {
                            Text("Empty").font(.mono(13)).foregroundStyle(T.ink3)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 12)
            if k.set {
                Button { toggle(file.path, k.key) } label: {
                    Group {
                        if revealing.contains(id) { ProgressView().controlSize(.small) }
                        else { Icon(isShown ? "eye-closed" : "eye", size: 19, color: T.ink2) }
                    }
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isShown ? "Hide \(k.key)" : "Show \(k.key)")
            }
        }
        .padding(.leading, 16).padding(.trailing, 6)
    }

    private func deleteAsk(_ file: EnvFileInfo, _ k: EnvKeyInfo) -> EnvDeleteAsk {
        EnvDeleteAsk(path: file.path, key: k.key, inTemplate: k.inTemplate, template: envTemplateName(file))
    }

    private func menuItems(_ info: RepoEnvInfo) -> [MenuItem] {
        var items: [MenuItem] = []
        if info.files.contains(where: { $0.keys.contains(where: \.set) }) {
            items.append(shown.isEmpty
                ? MenuItem(title: "Show all values", icon: "eye", dividerAfter: true) { showAll(info) }
                : MenuItem(title: "Hide values", icon: "eye-closed", dividerAfter: true) { shown = []; values = [:] })
        }
        let files = writable
        for f in files {
            items.append(MenuItem(title: files.count > 1 ? "Edit \(f.path) as file" : "Edit as file", icon: "edit-pencil") { fileEditing = EnvFileTarget(path: f.path) })
        }
        if !files.isEmpty {
            items.append(MenuItem(title: "Paste .env", icon: "journal-page", dividerAfter: true) { add(paste: true) })
        }
        if let ws {
            for s in store.envCopySources(for: ws, repo: repo) {
                items.append(MenuItem(title: "Copy from \(store.machineLabel(s.mac))", icon: "laptop") { copySource = s })
            }
        }
        for f in files where f.exists {
            let names = envDrift(f).onlyEnv
            if !names.isEmpty {
                items.append(MenuItem(title: "Add \(names.count) key\(names.count == 1 ? "" : "s") to \(envTemplateName(f))", icon: "plus") { addDrift(f, names) })
            }
        }
        return items
    }

    // MARK: Actions

    /// Drops every value from memory.
    private func wipe() {
        values = [:]
        shown = []
        revealing = []
    }

    /// After a write that changed several keys or the whole file: the cached values of that file are stale.
    private func forget(_ path: String) {
        values[path] = nil
        shown = shown.filter { !$0.hasPrefix(path + "|") }
    }

    private func applySaved(path: String, old: String, new: String, value: String?) {
        let wasShown = shown.contains("\(path)|\(old)")
        if old != new { values[path]?[old] = nil; shown.remove("\(path)|\(old)") }
        if let value, values[path] != nil { values[path]?[new] = value } else { values[path]?[new] = nil }
        if wasShown && values[path]?[new] != nil { shown.insert("\(path)|\(new)") }
    }

    private func add(paste: Bool) {
        guard let first = writable.first else { return }
        adding = EnvAddTarget(path: first.path, paste: paste)
    }

    @discardableResult private func reveal(_ path: String) async -> [String: String]? {
        if let v = values[path] { return v }
        guard store.reachable("Showing env values", on: machine) else { return nil }
        do {
            let got = try await store.revealEnv(workspace, repo, path: path)
            values[path] = got
            return got
        } catch {
            errorText = envErrorText(error)
            return nil
        }
    }

    private func toggle(_ path: String, _ key: String) {
        let id = "\(path)|\(key)"
        if shown.contains(id) { shown.remove(id); return }
        errorText = nil
        revealing.insert(id)
        Task { @MainActor in
            defer { revealing.remove(id) }
            if await reveal(path) != nil { shown.insert(id) }
        }
    }

    private func showAll(_ info: RepoEnvInfo) {
        errorText = nil
        let ids = info.files.flatMap { f in f.keys.filter(\.set).map { "\(f.path)|\($0.key)" } }
        revealing.formUnion(ids)
        Task { @MainActor in
            defer { revealing.subtract(ids) }
            for f in info.files where f.exists {
                guard await reveal(f.path) != nil else { return }
                shown.formUnion(f.keys.filter(\.set).map { "\(f.path)|\($0.key)" })
            }
        }
    }

    /// The value goes to this iPhone's pasteboard only (no Handoff) and expires after two minutes.
    private func copy(_ path: String, _ key: String) {
        Task { @MainActor in
            guard let v = await reveal(path)?[key] else { return }
            UIPasteboard.general.setItems([["public.utf8-plain-text": v]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
            store.flash("Copied \(key)")
        }
    }

    private func delete(_ d: EnvDeleteAsk, fromTemplate: Bool, exclude: Bool = false) {
        guard store.reachable("Deleting an env key", on: machine) else { return }
        errorText = nil
        Task { @MainActor in
            do {
                try await store.deleteEnvKey(workspace, repo, path: d.path, key: d.key, fromTemplate: fromTemplate, exclude: exclude)
                values[d.path]?[d.key] = nil
                shown.remove(d.id)
                store.flash("Deleted \(d.key)")
            } catch {
                if envNeedsExclude(error) { retry = EnvExcludeRetry(path: d.path) { delete(d, fromTemplate: fromTemplate, exclude: true) } }
                else { errorText = envErrorText(error) }
            }
        }
    }

    private func addDrift(_ file: EnvFileInfo, _ names: [String]) {
        guard store.reachable("Changing the template", on: machine), syncing == nil else { return }
        syncing = file.path
        errorText = nil
        Task { @MainActor in
            defer { syncing = nil }
            do {
                try await store.templateEnv(workspace, repo, path: file.path, add: names)
                store.flash("Added to \(envTemplateName(file))")
            } catch { errorText = envErrorText(error) }
        }
    }

    /// `-envSheet add|edit:<KEY>|file|paste` (screenshots): opens that sheet once the files are known.
    private func openLaunchSheet() {
        guard !launched, let flag = UserDefaults.standard.string(forKey: "envSheet"), info != nil else { return }
        launched = true
        let files = writable
        switch flag {
        case "add": add(paste: false)
        case "paste": add(paste: true)
        case "file": if let f = files.first(where: \.exists) ?? files.first { fileEditing = EnvFileTarget(path: f.path) }
        case let s where s.hasPrefix("edit:"):
            let key = String(s.dropFirst(5))
            if let f = files.first(where: { $0.keys.contains { $0.key == key } }) { editing = EnvKeyTarget(path: f.path, key: key) }
        default: break
        }
    }
}

// MARK: - Edit sheet

/// One variable: key (rename), value (hidden until its eye), "In <template>", delete. Save sends one `env.set`.
private struct EnvEditSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    let workspace: WorkspaceRef
    let repo: String
    let file: EnvFileInfo
    let original: EnvKeyInfo
    /// The value when the screen already revealed it.
    let known: String?
    let startShown: Bool
    var onSaved: (_ key: String, _ value: String?) -> Void
    var onDeleted: () -> Void

    @State private var key = ""
    @State private var value = ""
    /// The value as the Mac has it; nil until revealed.
    @State private var baseline: String?
    @State private var visible = false
    @State private var inTemplate = false
    @State private var started = false
    @State private var loading = false
    @State private var saving = false
    @State private var errorText: String?
    @State private var askDelete: EnvDeleteAsk?
    @State private var retry: EnvExcludeRetry?

    private var path: String { file.path }
    private var template: String { envTemplateName(file) }
    private var machine: String { workspace.machine }
    private var newKey: String { key.trimmingCharacters(in: .whitespaces) }
    private var problem: String? {
        envKeyProblem(newKey, taken: Set(file.keys.filter { $0.inEnv && $0.key != original.key }.map(\.key)))
    }
    private var valueChanged: Bool { baseline.map { $0 != value } ?? false }
    private var dirty: Bool { newKey != original.key || valueChanged || inTemplate != original.inTemplate }
    private var canSave: Bool { dirty && !newKey.isEmpty && problem == nil && !saving }

    var body: some View {
        NavigationStack {
            Page(spacing: 22) {
                VStack(alignment: .leading, spacing: 8) {
                    EnvFieldLabel(text: "Key")
                    Card {
                        TextField("KEY_NAME", text: $key)
                            .font(.mono(16)).foregroundStyle(T.ink)
                            .textInputAutocapitalization(.characters).autocorrectionDisabled()
                            .padding(.horizontal, 16).frame(minHeight: 50)
                    }
                    if let problem { Text(problem).font(.sans(13)).foregroundStyle(T.danger).padding(.horizontal, 4) }
                }
                VStack(alignment: .leading, spacing: 8) {
                    EnvFieldLabel(text: "Value") {
                        // Hide only: while masked, the field itself is the one show control.
                        if visible && baseline != nil && original.set {
                            Button { visible = false } label: {
                                Icon("eye-closed", size: 19, color: T.ink2).frame(width: 44, height: 32).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Hide value")
                        }
                    }
                    Card {
                        if visible && baseline != nil {
                            EnvTextEditor(text: $value, placeholder: "Empty")
                        } else {
                            Button { show() } label: {
                                HStack(spacing: 10) {
                                    Text(envMask).font(.mono(16)).foregroundStyle(T.ink3)
                                    Spacer()
                                    if loading { ProgressView().controlSize(.small) }
                                    else { Icon("eye", size: 19, color: T.ink2) }
                                }
                                .padding(.horizontal, 16).frame(minHeight: 50)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Show value")
                            .needsMac("Showing env values")
                        }
                    }
                }
                Card {
                    Toggle(isOn: $inTemplate) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("In \(template)").font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink)
                            Text("The key name only. The value stays in \(path).").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                        }
                    }
                    .tint(T.toggle)
                    .padding(.horizontal, 16).padding(.vertical, 11)
                }
                if let errorText { Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4) }
                DangerRow(icon: "trash", title: "Delete variable") {
                    askDelete = EnvDeleteAsk(path: path, key: original.key, inTemplate: original.inTemplate, template: template)
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Edit variable", subtitle: path)
            } trailing: {
                if saving { ProgressView().controlSize(.small).frame(width: 44, height: 44) }
                else {
                    CircleButton(icon: "check", label: "Save") { save() }
                        .disabled(!canSave)
                        .needsMac("Saving env values")
                }
            }
        }
        .onAppear {
            guard !started else { return }
            started = true
            key = original.key
            inTemplate = original.inTemplate
            if let known { value = known; baseline = known; visible = startShown }
            else if !original.set { value = ""; baseline = ""; visible = true }
        }
        .onDisappear { value = ""; baseline = nil }
        .onChange(of: phase) { _, p in if p != .active { value = ""; baseline = nil; dismiss() } }
        .envDeleteDialog($askDelete, mac: store.machineLabel(machine)) { d, fromTemplate in delete(d, fromTemplate: fromTemplate) }
        .envExcludeAlert($retry)
        .interactiveDismissDisabled(dirty)
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }

    private func show() {
        if baseline != nil { visible = true; return }
        guard store.reachable("Showing env values", on: machine), !loading else { return }
        loading = true
        errorText = nil
        Task { @MainActor in
            defer { loading = false }
            do {
                let v = try await store.revealEnv(workspace, repo, path: path)[original.key] ?? ""
                value = v
                baseline = v
                visible = true
            } catch { errorText = envErrorText(error) }
        }
    }

    private func save(exclude: Bool = false) {
        guard canSave, store.reachable("Saving env values", on: machine) else { return }
        saving = true
        errorText = nil
        let renamed = newKey != original.key
        Task { @MainActor in
            defer { saving = false }
            do {
                var sent: String? = valueChanged ? value : nil
                // A rename needs the value under the new key, even when it stays hidden.
                // A key only the template names has no line in the file to move.
                if renamed && sent == nil && original.inEnv {
                    if let baseline { sent = baseline } else { sent = try await store.revealEnv(workspace, repo, path: path)[original.key] ?? "" }
                }
                let plan = envEditPlan(oldKey: original.key, newKey: newKey, value: sent, wasInTemplate: original.inTemplate, inTemplate: inTemplate)
                if !plan.values.isEmpty || !plan.remove.isEmpty {
                    try await store.setEnv(workspace, repo, path: path, values: plan.values, remove: plan.remove, exclude: exclude)
                }
                // Names only: no value goes to the template.
                if !plan.templateAdd.isEmpty || !plan.templateRemove.isEmpty {
                    try await store.templateEnv(workspace, repo, path: path, add: plan.templateAdd, remove: plan.templateRemove)
                }
                onSaved(newKey, baseline == nil ? nil : value)
                store.flash(renamed ? "Renamed to \(newKey)" : "Saved \(newKey)")
                value = ""
                baseline = nil
                dismiss()
            } catch {
                if envNeedsExclude(error) { retry = EnvExcludeRetry(path: path) { save(exclude: true) } }
                else { errorText = envErrorText(error) }
            }
        }
    }

    private func delete(_ d: EnvDeleteAsk, fromTemplate: Bool, exclude: Bool = false) {
        guard store.reachable("Deleting an env key", on: machine) else { return }
        saving = true
        errorText = nil
        Task { @MainActor in
            defer { saving = false }
            do {
                try await store.deleteEnvKey(workspace, repo, path: d.path, key: d.key, fromTemplate: fromTemplate, exclude: exclude)
                onDeleted()
                store.flash("Deleted \(d.key)")
                dismiss()
            } catch {
                if envNeedsExclude(error) { retry = EnvExcludeRetry(path: d.path) { delete(d, fromTemplate: fromTemplate, exclude: true) } }
                else { errorText = envErrorText(error) }
            }
        }
    }
}

// MARK: - Add sheet

/// A new variable, or a pasted `.env` split into variables. Save writes them all in one `env.set`.
private struct EnvAddSheet: View {
    enum Mode: Hashable { case one, paste }

    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    let workspace: WorkspaceRef
    let repo: String
    /// The files Oasis may write (not tracked).
    let files: [EnvFileInfo]
    @State var path: String
    var paste: Bool
    var onSaved: (_ path: String) -> Void

    @State private var mode: Mode = .one
    @State private var key = ""
    @State private var value = ""
    @State private var pasteText = ""
    @State private var toTemplate = true
    @State private var started = false
    @State private var saving = false
    @State private var errorText: String?
    @State private var retry: EnvExcludeRetry?

    private var file: EnvFileInfo { files.first { $0.path == path } ?? EnvFileInfo(path: path) }
    private var template: String { envTemplateName(file) }
    private var machine: String { workspace.machine }
    private var newKey: String { key.trimmingCharacters(in: .whitespaces) }
    /// A key that already has a value is edited from the list; a key the template names but `.env` lacks is filled here.
    private var problem: String? { envKeyProblem(newKey, taken: Set(file.keys.filter(\.set).map(\.key))) }
    private var parsed: EnvPaste { envParsePaste(pasteText, existing: Set(file.keys.filter(\.inEnv).map(\.key))) }
    private var inTemplate: Set<String> { Set(file.keys.filter(\.inTemplate).map(\.key)) }
    /// What Save writes.
    private var plan: [String: String] {
        switch mode {
        case .one: return newKey.isEmpty || problem != nil ? [:] : [newKey: value]
        case .paste: return Dictionary(parsed.items.map { ($0.key, $0.value) }, uniquingKeysWith: { _, b in b })
        }
    }
    private var templateKeys: [String] { plan.keys.filter { !inTemplate.contains($0) }.sorted() }
    private var dirty: Bool { !key.isEmpty || !value.isEmpty || !pasteText.isEmpty }

    var body: some View {
        NavigationStack {
            Page(spacing: 22) {
                Segmented(options: [(Mode.one, "One"), (Mode.paste, "Paste .env")], selection: $mode)
                if files.count > 1 {
                    Card {
                        Row(icon: "page", title: "File") {
                            Menu {
                                ForEach(files) { f in Button(f.path) { path = f.path } }
                            } label: { ValueChevron(value: path) }
                        }
                    }
                }
                if mode == .one { oneForm } else { pasteForm }
                if mode == .one ? !inTemplate.contains(newKey) : !templateKeys.isEmpty {
                    Card {
                        Toggle(isOn: $toTemplate) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(mode == .one ? "Also add to \(template)" : "Also add new keys to \(template)")
                                    .font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink)
                                Text("Key names only. Values stay in \(path).").font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                            }
                        }
                        .tint(T.toggle)
                        .padding(.horizontal, 16).padding(.vertical, 11)
                    }
                }
                if let errorText { Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4) }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: mode == .one ? "Add variable" : "Paste .env", subtitle: path)
            } trailing: {
                if saving { ProgressView().controlSize(.small).frame(width: 44, height: 44) }
                else {
                    CircleButton(icon: "check", label: "Save") { save() }
                        .disabled(plan.isEmpty)
                        .needsMac("Saving env values")
                }
            }
        }
        .onAppear {
            guard !started else { return }
            started = true
            mode = paste ? .paste : .one
        }
        .onDisappear { wipe() }
        .onChange(of: phase) { _, p in if p != .active { wipe(); dismiss() } }
        .envExcludeAlert($retry)
        .interactiveDismissDisabled(dirty)
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }

    @ViewBuilder private var oneForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            EnvFieldLabel(text: "Key")
            Card {
                TextField("KEY_NAME", text: $key)
                    .font(.mono(16)).foregroundStyle(T.ink)
                    .textInputAutocapitalization(.characters).autocorrectionDisabled()
                    .padding(.horizontal, 16).frame(minHeight: 50)
            }
            if let problem { Text(problem).font(.sans(13)).foregroundStyle(T.danger).padding(.horizontal, 4) }
        }
        VStack(alignment: .leading, spacing: 8) {
            EnvFieldLabel(text: "Value")
            Card { EnvTextEditor(text: $value, placeholder: "Empty") }
        }
    }

    @ViewBuilder private var pasteForm: some View {
        let p = parsed
        VStack(alignment: .leading, spacing: 8) {
            EnvFieldLabel(text: "Lines of KEY=value") {
                PasteButton(payloadType: String.self) { strings in
                    Task { @MainActor in pasteText = strings.joined(separator: "\n") }
                }
                .labelStyle(.titleOnly)
                .buttonBorderShape(.capsule)
                .controlSize(.small)
                .tint(T.accent)
            }
            Card { EnvTextEditor(text: $pasteText, placeholder: "API_KEY=…\nexport REGION=eu", minHeight: 150) }
            if !p.skipped.isEmpty {
                Text("Skipped line\(p.skipped.count == 1 ? "" : "s") \(p.skipped.map(String.init).joined(separator: ", ")): not KEY=value")
                    .font(.sans(13)).foregroundStyle(T.warning).padding(.horizontal, 4)
            }
        }
        if !p.items.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                EnvFieldLabel(text: "\(p.items.count) variable\(p.items.count == 1 ? "" : "s")")
                Card {
                    ForEach(Array(p.items.enumerated()), id: \.element.key) { i, item in
                        if i > 0 { Hairline(inset: 16) }
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(item.key).font(.mono(14.5, .medium)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                                Text(item.value.isEmpty ? "Empty" : envMask).font(.mono(13)).foregroundStyle(T.ink3)
                            }
                            Spacer(minLength: 8)
                            Tag(text: item.replaces ? "Replaces" : "New", color: item.replaces ? T.warning : T.success)
                        }
                        .padding(.horizontal, 16).padding(.vertical, 11)
                    }
                }
            }
        }
    }

    private func wipe() {
        key = ""
        value = ""
        pasteText = ""
    }

    private func save(exclude: Bool = false) {
        let values = plan
        guard !values.isEmpty, !saving, store.reachable("Saving env values", on: machine) else { return }
        let names = toTemplate ? templateKeys : []
        saving = true
        errorText = nil
        Task { @MainActor in
            defer { saving = false }
            do {
                try await store.setEnv(workspace, repo, path: path, values: values, exclude: exclude)
                // Names only: no value goes to the template.
                if !names.isEmpty { try await store.templateEnv(workspace, repo, path: path, add: names) }
                onSaved(path)
                store.flash(values.count == 1 ? "Saved \(values.keys.first ?? "")" : "Saved \(values.count) variables")
                wipe()
                dismiss()
            } catch {
                if envNeedsExclude(error) { retry = EnvExcludeRetry(path: path) { save(exclude: true) } }
                else { errorText = envErrorText(error) }
            }
        }
    }
}

// MARK: - Edit as file

/// The whole `.env` as text, comments included. Save replaces the file; Cancel discards. The text leaves memory on close.
private struct EnvFileEditor: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    let workspace: WorkspaceRef
    let repo: String
    let path: String
    var onSaved: () -> Void

    @State private var text = ""
    @State private var baseline: String?
    @State private var saving = false
    @State private var errorText: String?
    @State private var retry: EnvExcludeRetry?

    private var machine: String { workspace.machine }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .top, spacing: 10) {
                    Icon("eye", size: 18, color: T.warning)
                    Text("Values are visible here. Closing the editor clears the file from this iPhone.")
                        .font(.sans(14, relativeTo: .subheadline)).foregroundStyle(T.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(T.warning.opacity(0.10), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                if let errorText { Text(errorText).font(.sans(14)).foregroundStyle(T.danger).padding(.horizontal, 4) }
                if baseline != nil {
                    EnvTextEditor(text: $text, placeholder: "KEY=value", minHeight: 200)
                        .frame(maxHeight: .infinity, alignment: .top)
                        .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                } else if errorText == nil {
                    HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading \(path)").font(.sans(15)).foregroundStyle(T.ink2) }
                        .padding(.horizontal, 4)
                    Spacer()
                } else {
                    Spacer()
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 12)
            .background(T.canvas.ignoresSafeArea())
            .floatingHeader {
                CircleButton(icon: "xmark", label: "Cancel") { dismiss() }
            } center: {
                HeaderTitle(title: "Edit as file", subtitle: path)
            } trailing: {
                if saving { ProgressView().controlSize(.small).frame(width: 44, height: 44) }
                else {
                    CircleButton(icon: "check", label: "Save") { save() }
                        .disabled(baseline == nil || text == baseline)
                        .needsMac("Saving env values")
                }
            }
        }
        .task { await load() }
        .onDisappear { text = ""; baseline = nil }
        .onChange(of: phase) { _, p in if p != .active { text = ""; baseline = nil; dismiss() } }
        .envExcludeAlert($retry)
    }

    private func load() async {
        guard baseline == nil, store.reachable("Showing env values", on: machine) else { return }
        do {
            let got = try await store.revealEnvFile(workspace, repo, path: path).content
            text = got
            baseline = got
        } catch { errorText = envErrorText(error) }
    }

    private func save(exclude: Bool = false) {
        guard let baseline, text != baseline, !saving, store.reachable("Saving env values", on: machine) else { return }
        saving = true
        errorText = nil
        let content = text
        Task { @MainActor in
            defer { saving = false }
            do {
                try await store.setEnvContent(workspace, repo, path: path, content: content, exclude: exclude)
                onSaved()
                store.flash("Saved \(path)")
                text = ""
                self.baseline = nil
                dismiss()
            } catch {
                if envNeedsExclude(error) { retry = EnvExcludeRetry(path: path) { save(exclude: true) } }
                else { errorText = envErrorText(error) }
            }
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
