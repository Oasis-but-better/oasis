import SwiftUI
import QuickLook
import UniformTypeIdentifiers

// The workspace folder on the Mac, browsed like the Files app. Live mode reads `fs.list` and downloads with `fs.read`
// a chunk at a time (docs/protocol.md); a downloaded file lands in Caches under its own name, so Quick Look and the
// share sheet see the real name and type.

// MARK: - Model

struct FsItem: Identifiable, Hashable {
    enum Kind: String { case dir, file, link }
    var id: String { name }
    let name: String
    var kind: Kind
    var size: Int?
    var modified: Date?
    /// modified, added, deleted, renamed, untracked or conflicted.
    var git: String?
    /// Set on a folder that is one of the workspace's repos.
    var repo: String?
}

struct FsFolder {
    var path: String
    var entries: [FsItem]
    var repo: String?
    var readAt: Date?
}

/// A download under way: bytes so far of `size`.
struct FileDownload { var received: Int; var size: Int }

@MainActor
@Observable
final class FileHub {
    var dirs: [String: FsFolder] = [:]
    var errors: [String: String] = [:]
    /// Downloads by `machine|workspace|path`, and the finished local copies.
    var downloads: [String: FileDownload] = [:]
    var local: [String: URL] = [:]
    fileprivate var waiters: [String: [CheckedContinuation<URL, Error>]] = [:]
    fileprivate var handles: [String: FileHandle] = [:]
    fileprivate var targets: [String: (url: URL, modified: Date?)] = [:]

    static func key(_ parts: String...) -> String { parts.joined(separator: "|") }

    func apply(dir v: JSON, machine: String) {
        guard let ws = v["workspace"]?.string else { return }
        let path = v["path"]?.string ?? ""
        let entries = (v["entries"]?.array ?? []).compactMap { e -> FsItem? in
            guard let name = e["name"]?.string else { return nil }
            return FsItem(name: name, kind: FsItem.Kind(rawValue: e["kind"]?.string ?? "file") ?? .file, size: e["size"]?.int,
                          modified: e["modified"]?.string.flatMap(Wire.date), git: e["git"]?.string, repo: e["repo"]?.string)
        }
        let key = Self.key(machine, ws, path)
        dirs[key] = FsFolder(path: path, entries: entries, repo: v["repo"]?.string, readAt: v["read_at"]?.string.flatMap(Wire.date))
        errors[key] = nil
    }

    fileprivate func finish(_ key: String, _ result: Result<URL, Error>) {
        try? handles[key]?.close()
        handles[key] = nil
        targets[key] = nil
        downloads[key] = nil
        if case .success(let url) = result { local[key] = url }
        for w in waiters.removeValue(forKey: key) ?? [] { w.resume(with: result) }
    }
}

struct FileError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

// MARK: - Reads

extension AppStore {
    func loadFolder(_ ws: WorkspaceRef, _ path: String, hidden: Bool) {
        guard let live else { return }
        let m = ws.machine
        let key = FileHub.key(m, ws.id, path)
        live.read("fs.list", .obj(["workspace": .string(ws.id), "path": .string(path), "hidden": hidden ? .bool(true) : nil]), machine: m) { [weak self] err in
            self?.fileHub.errors[key] = err
        }
    }

    func folder(_ ws: WorkspaceRef, _ path: String, hidden: Bool) -> FsFolder? {
        fileHub.dirs[FileHub.key(ws.machine, ws.id, path)]
    }

    /// Where a file from the Mac is kept on the phone: Caches/OasisFiles/<machine>/<workspace>/<path>.
    private func localURL(_ m: String, _ ws: String, _ path: String) -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("OasisFiles", isDirectory: true)
        return base.appendingPathComponent(m, isDirectory: true).appendingPathComponent(ws, isDirectory: true).appendingPathComponent(path)
    }

    /// The file on the phone, downloaded from the Mac when the copy here is missing or older (same size and date = current).
    func fetchFile(_ ws: WorkspaceRef, _ path: String, size: Int?, modified: Date?) async throws -> URL {
        let m = ws.machine
        let key = FileHub.key(m, ws.id, path)
        let url = localURL(m, ws.id, path)
        if let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
           let s = size, (attrs[.size] as? Int) == s,
           let mod = modified, let have = attrs[.modificationDate] as? Date, abs(have.timeIntervalSince(mod)) < 1 {
            fileHub.local[key] = url
            return url
        }
        guard let live else { throw FileError(message: "Not connected to your Mac") }
        return try await withCheckedThrowingContinuation { c in
            let first = fileHub.waiters[key] == nil
            fileHub.waiters[key, default: []].append(c)
            guard first else { return }
            do {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                let part = url.appendingPathExtension("part")
                FileManager.default.createFile(atPath: part.path, contents: nil)
                fileHub.handles[key] = try FileHandle(forWritingTo: part)
                fileHub.targets[key] = (url, modified)
                fileHub.downloads[key] = FileDownload(received: 0, size: size ?? 0)
                live.read("fs.read", .obj(["workspace": .string(ws.id), "path": .string(path)]), machine: m) { [weak self] err in
                    self?.fileHub.finish(key, .failure(FileError(message: err)))
                }
            } catch {
                fileHub.finish(key, .failure(error))
            }
        }
    }

    /// One `fs_file` chunk: append it, then ask for the next or finish.
    func receiveFileChunk(_ v: JSON, machine m: String) {
        guard let ws = v["workspace"]?.string, let path = v["path"]?.string else { return }
        let key = FileHub.key(m, ws, path)
        guard let h = fileHub.handles[key], let target = fileHub.targets[key] else { return }
        let data = Data(base64Encoded: v["data"]?.string ?? "") ?? Data()
        do { try h.write(contentsOf: data) } catch { fileHub.finish(key, .failure(error)); return }
        let size = v["size"]?.int ?? 0
        fileHub.downloads[key] = FileDownload(received: (v["offset"]?.int ?? 0) + data.count, size: size)
        if let next = v["next_offset"]?.int, let live {
            live.read("fs.read", .obj(["workspace": .string(ws), "path": .string(path), "offset": .num(next)]), machine: m) { [weak self] err in
                self?.fileHub.finish(key, .failure(FileError(message: err)))
            }
            return
        }
        try? h.close()
        fileHub.handles[key] = nil
        let part = target.url.appendingPathExtension("part")
        do {
            try? FileManager.default.removeItem(at: target.url)
            try FileManager.default.moveItem(at: part, to: target.url)
            let mod = v["modified"]?.string.flatMap(Wire.date) ?? target.modified
            if let mod { try? FileManager.default.setAttributes([.modificationDate: mod], ofItemAtPath: target.url.path) }
            fileHub.finish(key, .success(target.url))
        } catch {
            fileHub.finish(key, .failure(error))
        }
    }
}

// MARK: - Look

enum FileLook {
    /// Checked before the system type: iOS says `.ts` is an MPEG-2 video.
    private static let code: Set<String> = ["swift", "ts", "tsx", "js", "jsx", "py", "rb", "go", "rs", "java", "kt", "c", "h", "m", "cpp", "cs", "php", "sh", "zsh", "json", "yml", "yaml", "toml", "html", "css", "scss", "sql", "xml"]

    /// A small, quiet set, all drawn grey: folder, link, lock for secrets, code, image, video, and a page for the rest.
    static func icon(_ e: FsItem) -> String {
        if e.kind == .dir { return "folder" }
        if e.kind == .link { return "link" }
        let ext = (e.name as NSString).pathExtension.lowercased()
        if ["env", "pem", "key", "p8", "p12"].contains(ext) || e.name.hasPrefix(".env") { return "lock" }
        if code.contains(ext) { return "code" }
        if let t = UTType(filenameExtension: ext) {
            if t.conforms(to: .image) { return "media-image" }
            if t.conforms(to: .movie) { return "media-video" }
        }
        return "page"
    }

    static func gitColor(_ g: String?) -> Color? {
        switch g {
        case "untracked", "added": T.success
        case "deleted", "conflicted": T.danger
        case "modified", "renamed": T.warning
        default: nil
        }
    }

    static func gitLetter(_ g: String?) -> String? {
        switch g {
        case "untracked": "U"
        case "added": "A"
        case "deleted": "D"
        case "conflicted": "!"
        case "modified": "M"
        case "renamed": "R"
        default: nil
        }
    }

    static func size(_ n: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(n), countStyle: .file) }

    /// Text the phone shows itself (code, config, notes); everything else goes to Quick Look.
    static func isText(_ url: URL) -> Bool {
        let ext = url.pathExtension.lowercased()
        if !code.contains(ext), let t = UTType(filenameExtension: ext),
           [UTType.image, .movie, .audio, .pdf, .archive, .spreadsheet, .presentation].contains(where: { t.conforms(to: $0) }) { return false }
        guard let h = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? h.close() }
        let head = (try? h.read(upToCount: 8192)) ?? Data()
        return !head.contains(0) && String(data: head, encoding: .utf8) != nil
    }
}

// MARK: - Browser

enum FileSort: String, CaseIterable { case name = "Name", date = "Date", size = "Size" }

struct FileBrowserView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let workspace: WorkspaceRef
    let path: String
    @AppStorage("files.hidden") private var hidden = false
    @AppStorage("files.sort") private var sort: FileSort = .name
    @State private var filter = ""
    @State private var shareURL: URL?
    @State private var shareError: String?

    private var key: String { FileHub.key(workspace.machine, workspace.id, path) }
    /// The Mac (with several paired) and the folder's parent path.
    private var folderSubtitle: String? {
        let parts = [store.multiMac ? store.machineLabel(workspace.machine) : nil,
                     path.contains("/") ? (path as NSString).deletingLastPathComponent : nil].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
    private var title: String { path.isEmpty ? (store.workspace(workspace)?.name ?? workspace.id) : (path as NSString).lastPathComponent }

    var body: some View {
        let f = store.folder(workspace, path, hidden: hidden)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                if let f {
                    if (f.entries.count) > 12 { FilterField(text: $filter) }
                    let rows = sorted(f.entries).filter { filter.isEmpty || $0.name.localizedCaseInsensitiveContains(filter) }
                    if rows.isEmpty {
                        Card(padding: 16) { Text(filter.isEmpty ? "This folder is empty" : "No matches").font(.sans(15)).foregroundStyle(T.ink2) }
                    } else {
                        Card {
                            ForEach(Array(rows.enumerated()), id: \.element.id) { i, e in
                                if i > 0 { Hairline() }
                                Button { open(e) } label: { FileRow(entry: e, download: store.fileHub.downloads[FileHub.key(workspace.machine, workspace.id, child(e))]) }
                                    .buttonStyle(.plain)
                                    .contextMenu { menu(e) }
                            }
                        }
                    }
                    if let at = f.readAt { Text("Read \(at.shortAgo)").font(.sans(12)).foregroundStyle(T.ink3).frame(maxWidth: .infinity) }
                } else {
                    Card(padding: 16) {
                        if let err = store.fileHub.errors[key] { Text(err).font(.sans(15)).foregroundStyle(T.ink2) }
                        else if store.link(of: workspace.machine) != .live { Text("Waiting for your Mac").font(.sans(15)).foregroundStyle(T.ink2) }
                        else { HStack(spacing: 10) { ProgressView().controlSize(.small); Text("Reading the folder on your Mac").font(.sans(15)).foregroundStyle(T.ink2) } }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
        }
        .background(T.canvas)
        .task(id: hidden) { store.loadFolder(workspace, path, hidden: hidden) }
        .sheet(item: $shareURL) { ShareSheet(items: [$0]).presentationDetents([.medium, .large]) }
        .alert("Couldn't get the file", isPresented: Binding(get: { shareError != nil }, set: { if !$0 { shareError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: { Text(shareError ?? "") }
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: title, subtitle: folderSubtitle)
        } trailing: {
            HStack(spacing: 8) {
                RefreshButton { store.loadFolder(workspace, path, hidden: hidden) }
                CircleMenu(icon: "more-horiz", label: "Folder options", items: [
                    MenuItem(title: hidden ? "Hide hidden files" : "Show hidden files", icon: hidden ? "eye-closed" : "eye", dividerAfter: true) { hidden.toggle() },
                ] + FileSort.allCases.map { s in
                    MenuItem(title: "Sort by \(s.rawValue.lowercased())" + (sort == s ? " ✓" : ""), icon: "sort") { sort = s }
                })
            }
        }
    }

    private func child(_ e: FsItem) -> String { path.isEmpty ? e.name : path + "/" + e.name }

    private func sorted(_ list: [FsItem]) -> [FsItem] {
        list.sorted { a, b in
            if (a.kind == .dir) != (b.kind == .dir) { return a.kind == .dir }
            switch sort {
            case .name: return a.name.localizedStandardCompare(b.name) == .orderedAscending
            case .date: return (a.modified ?? .distantPast) > (b.modified ?? .distantPast)
            case .size: return (a.size ?? 0) > (b.size ?? 0)
            }
        }
    }

    private func open(_ e: FsItem) {
        if e.kind == .dir { push(.files(workspace: workspace, path: child(e))); return }
        // The Mac refuses to send a `.env`; its values open in the Environment screen.
        if e.name == ".env", let ws = store.workspace(workspace), let repo = envRepo(for: child(e), in: ws) {
            push(.env(workspace: workspace, repo: repo))
            return
        }
        push(.file(workspace: workspace, path: child(e)))
    }

    @ViewBuilder private func menu(_ e: FsItem) -> some View {
        if e.kind != .dir {
            Button { share(e) } label: { Label("Share…", systemImage: "square.and.arrow.up") }
        }
        if let repo = e.repo {
            Button { push(.commitGraph(workspace: workspace, repo: repo)) } label: { Label("Commit graph", systemImage: "point.3.connected.trianglepath.dotted") }
        }
        Button { UIPasteboard.general.string = child(e) } label: { Label("Copy path", systemImage: "doc.on.doc") }
    }

    private func share(_ e: FsItem) {
        Task {
            do { shareURL = try await store.fetchFile(workspace, child(e), size: e.size, modified: e.modified) }
            catch { shareError = error.localizedDescription }
        }
    }
}

private struct FileRow: View {
    let entry: FsItem
    let download: FileDownload?

    var body: some View {
        HStack(spacing: 14) {
            Icon(FileLook.icon(entry), size: 20).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(entry.name).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                Text(detail).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1)
            }
            Spacer(minLength: 8)
            if let d = download, d.size > 0 {
                ProgressView(value: Double(d.received), total: Double(d.size)).progressViewStyle(.circular).controlSize(.small)
            }
            if let letter = FileLook.gitLetter(entry.git), let c = FileLook.gitColor(entry.git) {
                Text(letter).font(.mono(12)).foregroundStyle(c).accessibilityLabel(entry.git ?? "")
            }
            if entry.kind == .dir { Chevron() }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .contentShape(Rectangle())
    }

    private var detail: String {
        var parts: [String] = []
        if let r = entry.repo { parts.append(r) } else if entry.kind == .dir { parts.append("Folder") }
        if let s = entry.size, entry.kind != .dir { parts.append(FileLook.size(s)) }
        if let m = entry.modified { parts.append(m.shortAgo) }
        return parts.joined(separator: " · ")
    }
}

private struct FilterField: View {
    @Binding var text: String
    var body: some View {
        HStack(spacing: 8) {
            Icon("search", size: 16, color: T.ink3)
            TextField("Filter", text: $text).font(.sans(15)).textInputAutocapitalization(.never).autocorrectionDisabled()
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(T.card, in: Capsule())
        .overlay(Capsule().strokeBorder(T.hairline, lineWidth: 0.5))
    }
}

extension URL: @retroactive Identifiable { public var id: String { absoluteString } }

// MARK: - One file

struct FilePreviewView: View {
    @Environment(AppStore.self) private var store
    let workspace: WorkspaceRef
    let path: String
    @State private var url: URL?
    @State private var text: String?
    @State private var error: String?
    @State private var wrap = false
    @State private var mode: PreviewMode = .preview
    @State private var finding = false

    private var name: String { (path as NSString).lastPathComponent }
    private var parent: String { (path as NSString).deletingLastPathComponent }
    private var entry: FsItem? { store.folder(workspace, parent, hidden: true)?.entries.first { $0.name == name } ?? store.folder(workspace, parent, hidden: false)?.entries.first { $0.name == name } }
    private var key: String { FileHub.key(workspace.machine, workspace.id, path) }

    var body: some View {
        Group {
            if let text {
                TextPreview(name: name, text: text, wrap: wrap, mode: showsSource ? .source : .preview, finding: $finding)
                    .environment(\.mdImageResolver, .loading(store.fileImageLoader(workspace, file: path)))
            } else if let url {
                QuickLookView(url: url).ignoresSafeArea(edges: .bottom)
            } else if let error {
                VStack { Card(padding: 16) { Text(error).font(.sans(15)).foregroundStyle(T.ink2) }; Spacer() }.padding(16)
            } else {
                VStack(spacing: 12) {
                    if let d = store.fileHub.downloads[key], d.size > 0 {
                        ProgressView(value: Double(d.received), total: Double(d.size)).frame(maxWidth: 220)
                        Text("\(FileLook.size(d.received)) of \(FileLook.size(d.size))").font(.mono(12)).foregroundStyle(T.ink2)
                    } else {
                        ProgressView()
                        Text("Getting the file from your Mac").font(.sans(15)).foregroundStyle(T.ink2)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(T.canvas)
        .safeAreaInset(edge: .top, spacing: 0) {
            if let text, hasPreview(text) {
                Segmented(options: PreviewMode.allCases.map { ($0, $0.rawValue) }, selection: $mode)
                    .frame(maxWidth: 220).padding(.top, 4).padding(.bottom, 6).frame(maxWidth: .infinity)
            }
        }
        .onChange(of: mode) { finding = false }
        .task { await load() }
        .floatingHeader { BackButton() } center: {
            HeaderTitle(title: name, subtitle: entry?.size.map(FileLook.size) ?? (parent.isEmpty ? nil : parent))
        } trailing: {
            HStack(spacing: 8) {
                if let text, showsSource || !hasPreview(text) {
                    CircleButton(icon: "search", label: finding ? "Close find" : "Find in file") { finding.toggle() }
                    CircleButton(icon: wrap ? "list" : "page", label: wrap ? "Don't wrap lines" : "Wrap lines") { wrap.toggle() }
                }
                if let url {
                    ShareLink(item: url) { CircleFace(icon: "share-ios") }
                        .buttonStyle(.glass).buttonBorderShape(.circle).accessibilityLabel("Share")
                } else { HeaderSpacer() }
            }
        }
    }

    private func hasPreview(_ text: String) -> Bool { FilePreview.hasPreview(name: name, text: text) }
    /// Source is chosen, or the file has no preview.
    private var showsSource: Bool { mode == .source || !(text.map(hasPreview) ?? false) }

    private func load() async {
        do {
            let u = try await store.fetchFile(workspace, path, size: entry?.size, modified: entry?.modified)
            if FileLook.isText(u), (try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) ?? 0 < 2_000_000 {
                text = (try? String(contentsOf: u, encoding: .utf8)) ?? ""
            }
            url = u
        } catch {
            self.error = error.localizedDescription
        }
    }
}

/// The system preview: images, PDF, video, audio, Office and iWork files, with its own zoom and markup.
struct QuickLookView: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Source { Source(url: url) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let c = QLPreviewController()
        c.dataSource = context.coordinator
        return c
    }
    func updateUIViewController(_ c: QLPreviewController, context: Context) {
        if context.coordinator.url != url { context.coordinator.url = url; c.reloadData() }
    }

    final class Source: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
    }
}

/// The system share sheet: AirDrop, Save to Files, Messages and the rest.
struct ShareSheet: UIViewControllerRepresentable {
    let items: [Any]
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: items, applicationActivities: nil) }
    func updateUIViewController(_ c: UIActivityViewController, context: Context) {}
}
