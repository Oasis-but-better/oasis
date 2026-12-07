import SwiftUI

// Markdown blocks as views, for the file preview and PR bodies, with images loaded through `MdImageLoader`.

enum MdStyle {
    /// Inline Markdown in the app fonts: bold and italic from the sans faces, code in mono on a chip.
    static func text(_ s: String, size: CGFloat = 16, bold: Bool = false, style: Font.TextStyle = .body) -> AttributedString {
        var a = Markdown.inline(s)
        var edits: [(Range<AttributedString.Index>, Font?, Bool, Bool)] = []
        for run in a.runs {
            let i = run.inlinePresentationIntent ?? []
            let strong = bold || i.contains(.stronglyEmphasized)
            var f: Font? = nil
            if i.contains(.code) { f = .mono(size - 2) }
            else if strong && i.contains(.emphasized) { f = .sans(size, .bold, relativeTo: style).italic() }
            else if strong { f = .sans(size, .bold, relativeTo: style) }
            else if i.contains(.emphasized) { f = .sans(size, relativeTo: style).italic() }
            edits.append((run.range, f, i.contains(.code), run.link != nil))
        }
        for (r, f, code, link) in edits {
            if let f { a[r].font = f }
            if code { a[r].foregroundColor = T.codeInk; a[r].backgroundColor = T.codeBg }
            if link { a[r].foregroundColor = T.accent; a[r].underlineStyle = .single }
        }
        return a
    }
}

/// How a view shows `![alt](src)` blocks. Nil (the default) draws the alt text.
struct MdImageResolver {
    var make: ([MdImage]) -> AnyView
    /// Smaller images, for table cells.
    var compact: ([MdImage]) -> AnyView = { _ in AnyView(EmptyView()) }

    /// Images drawn inline from `loader`; a tap opens them in a zoomable viewer.
    static func loading(_ loader: MdImageLoader) -> MdImageResolver {
        MdImageResolver(make: { AnyView(MdImageStack(images: $0, loader: loader)) },
                        compact: { AnyView(MdImageStack(images: $0, loader: loader, compact: true)) })
    }
}

/// Reads an image's bytes for a Markdown view. `scope` keeps the cache apart per Mac and file.
struct MdImageLoader {
    var scope: String
    var load: @MainActor (String) async throws -> Data
}

/// Largest image a Markdown view draws.
let mdImageMaxBytes = 10 * 1024 * 1024

/// Decoded images by scope and source, kept while memory allows.
@MainActor private let mdImageCache: NSCache<NSString, UIImage> = {
    let c = NSCache<NSString, UIImage>()
    c.totalCostLimit = 64 * 1024 * 1024
    return c
}()

struct MdImageStack: View {
    let images: [MdImage]
    let loader: MdImageLoader
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(images.indices, id: \.self) { MdImageThumb(image: images[$0], loader: loader, compact: compact) }
        }
    }
}

/// One image: a placeholder while it loads, the alt text if it cannot, else the picture. A tap opens the viewer.
private struct MdImageThumb: View {
    let image: MdImage
    let loader: MdImageLoader
    let compact: Bool
    @State private var loaded: UIImage?
    @State private var failed = false
    @State private var viewing: URL?

    var body: some View {
        Group {
            if let ui = loaded {
                Button { viewing = viewerFile(ui) } label: {
                    Image(uiImage: ui).resizable().scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                        .frame(maxWidth: min(ui.size.width, compact ? 160 : .infinity), maxHeight: compact ? 320 : 480, alignment: .leading)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(image.alt.isEmpty ? "Image" : image.alt)
                .accessibilityHint("Opens the image")
            } else if failed {
                HStack(spacing: 8) {
                    Icon("media-image", size: 18, color: T.ink3)
                    Text(image.alt.isEmpty ? "Image not loaded" : image.alt).font(.sans(14, relativeTo: .subheadline)).foregroundStyle(T.ink2)
                }
                .frame(minHeight: 32)
            } else {
                RoundedRectangle(cornerRadius: 10, style: .continuous).fill(T.well)
                    .frame(width: compact ? 140 : nil, height: compact ? 100 : 160).frame(maxWidth: compact ? nil : .infinity)
                    .overlay(ProgressView().controlSize(.small))
                    .accessibilityLabel("Loading image")
            }
        }
        .task(id: image.src) { await load() }
        .sheet(item: $viewing) { url in MdImageViewer(url: url, title: image.alt) }
    }

    private func load() async {
        let key = "\(loader.scope)|\(image.src)" as NSString
        if let hit = mdImageCache.object(forKey: key) { loaded = hit; return }
        do {
            let data = try await loader.load(image.src)
            guard data.count <= mdImageMaxBytes, let ui = UIImage(data: data) else { failed = true; return }
            mdImageCache.setObject(ui, forKey: key, cost: data.count)
            loaded = ui
        } catch {
            failed = true
        }
    }

    /// The viewer needs a file: the decoded image as PNG in the temp folder.
    private func viewerFile(_ ui: UIImage) -> URL? {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("md-image-\(UInt(bitPattern: image.src.hashValue)).png")
        guard let data = ui.pngData(), (try? data.write(to: url, options: .atomic)) != nil else { return nil }
        return url
    }
}

/// The system Quick Look viewer for one image: pinch to zoom, share, markup.
private struct MdImageViewer: View {
    let url: URL
    let title: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        QuickLookView(url: url)
            .ignoresSafeArea(edges: .bottom)
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: title.isEmpty ? "Image" : title)
            } trailing: {
                HeaderSpacer()
            }
            .presentationBackground(T.canvas)
    }
}

extension EnvironmentValues {
    @Entry var mdImageResolver: MdImageResolver? = nil
}

struct MdBlockView: View {
    let block: MdBlock
    @Environment(\.mdImageResolver) private var resolver
    private var mdImages: (([MdImage]) -> AnyView)? { resolver?.make }

    var body: some View {
        switch block {
        case .heading(let level, let t):
            let sizes: [CGFloat] = [26, 22, 19, 17, 16, 15]
            let styles: [Font.TextStyle] = [.title, .title2, .title3, .headline, .body, .subheadline]
            let k = min(max(level, 1), 6) - 1
            VStack(alignment: .leading, spacing: 6) {
                Text(MdStyle.text(t, size: sizes[k], bold: true, style: styles[k])).font(.sans(sizes[k], .bold, relativeTo: styles[k])).foregroundStyle(T.ink)
                if level <= 2 { Rectangle().fill(T.hairline).frame(height: 0.5) }
            }
            .padding(.top, level <= 2 ? 6 : 2)
            .accessibilityAddTraits(.isHeader)
        case .paragraph(let t):
            if let pr = PRLink(markdownLink: t) {
                PRChip(pr: pr)
            } else {
                Text(MdStyle.text(t)).font(.sans(16)).lineSpacing(4).foregroundStyle(T.ink)
            }
        case .code(_, let t):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(t.isEmpty ? " " : t).font(.mono(12.5)).foregroundStyle(T.ink).fixedSize(horizontal: true, vertical: true).padding(12)
            }
            .background(T.well, in: RoundedRectangle(cornerRadius: 12))
        case .quote(let inner):
            HStack(alignment: .top, spacing: 12) {
                Capsule().fill(T.hairline).frame(width: 3)
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(inner.indices, id: \.self) { MdBlockView(block: inner[$0]) }
                }
                .foregroundStyle(T.ink2)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .list(let ordered, let start, let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(items.indices, id: \.self) { i in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        marker(ordered: ordered, number: start + i, item: items[i])
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(items[i].blocks.indices, id: \.self) { MdBlockView(block: items[i].blocks[$0]) }
                        }
                    }
                }
            }
        case .table(let header, let aligns, let rows):
            MdTable(header: header, aligns: aligns, rows: rows)
        case .rule:
            Rectangle().fill(T.hairline).frame(height: 0.5).padding(.vertical, 6)
        case .images(let imgs):
            if let images = mdImages {
                images(imgs)
            } else {
                // File preview: no loader, so an image shows as its alt text.
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(imgs.indices, id: \.self) { Text(imgs[$0].alt.isEmpty ? "image" : imgs[$0].alt).font(.sans(15)).foregroundStyle(T.ink2) }
                }
            }
        }
    }

    @ViewBuilder private func marker(ordered: Bool, number: Int, item: MdItem) -> some View {
        if let done = item.checked {
            Icon(done ? "check-circle" : "circle", size: 18, color: done ? T.ink : T.ink2)
                .accessibilityElement(children: .ignore).accessibilityLabel(done ? "Done" : "Not done")
        } else if ordered {
            Text("\(number).").font(.mono(13)).foregroundStyle(T.ink2).frame(minWidth: 22, alignment: .trailing)
        } else {
            Text("•").font(.sans(16)).foregroundStyle(T.ink2).frame(minWidth: 12)
        }
    }
}

struct MdTable: View {
    let header: [String]
    let aligns: [MdAlign]
    let rows: [[String]]
    @Environment(\.mdImageResolver) private var resolver

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow { ForEach(header.indices, id: \.self) { cell(header[$0], $0, bold: true) } }
                    .background(T.well)
                ForEach(rows.indices, id: \.self) { r in
                    Rectangle().fill(T.hairline).frame(height: 0.5).gridCellColumns(header.count)
                    GridRow { ForEach(rows[r].indices, id: \.self) { cell(rows[r][$0], $0, bold: false) } }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(T.hairline, lineWidth: 0.5))
        }
    }

    /// A cell's text, and its images under it when the view can load them.
    private func cell(_ s: String, _ col: Int, bold: Bool) -> some View {
        let a = col < aligns.count ? aligns[col] : .left
        let split = resolver == nil ? (text: s, images: []) : Markdown.splitImages(s)
        return VStack(alignment: a == .center ? .center : a == .right ? .trailing : .leading, spacing: 6) {
            if !split.text.isEmpty || split.images.isEmpty {
                Text(MdStyle.text(split.text, size: 14, bold: bold, style: .subheadline)).font(.sans(14, bold ? .semibold : .regular, relativeTo: .subheadline)).foregroundStyle(T.ink)
                    .multilineTextAlignment(a == .center ? .center : a == .right ? .trailing : .leading)
            }
            if let resolver, !split.images.isEmpty {
                resolver.compact(split.images)
            }
        }
        .frame(minWidth: 60, maxWidth: 260, alignment: a == .center ? .center : a == .right ? .trailing : .leading)
        .padding(.horizontal, 10).padding(.vertical, 8)
    }
}


// MARK: - Image sources

/// `gh.asset` reads waiting for their reply, by Mac and URL.
@MainActor
final class AssetHub {
    var waiters: [String: [CheckedContinuation<Data, Error>]] = [:]

    func finish(_ key: String, _ result: Result<Data, Error>) {
        for w in waiters.removeValue(forKey: key) ?? [] { w.resume(with: result) }
    }
}

enum MdImageSource {
    static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff"]

    /// GitHub images go through the Mac's `gh.asset` (private repos and attachments need its sign-in).
    static func isGitHub(_ url: URL) -> Bool {
        guard let h = url.host?.lowercased() else { return false }
        return h == "github.com" || h.hasSuffix(".githubusercontent.com")
    }

    /// A relative image path in a Markdown file, as a workspace path from the file's folder. Nil for a URL, an
    /// anchor, a path that leaves the workspace, or a file that is not an image.
    static func resolve(_ src: String, from file: String) -> String? {
        var s = src
        if let cut = s.firstIndex(where: { $0 == "?" || $0 == "#" }) { s = String(s[..<cut]) }
        s = s.removingPercentEncoding ?? s
        guard !s.isEmpty, !s.contains("://"), !s.hasPrefix("data:"), !s.hasPrefix("mailto:") else { return nil }
        var parts: [String] = s.hasPrefix("/") ? [] : file.split(separator: "/").dropLast().map(String.init)
        for p in s.split(separator: "/") {
            switch p {
            case ".": continue
            case "..":
                guard !parts.isEmpty else { return nil }
                parts.removeLast()
            default: parts.append(String(p))
            }
        }
        guard let last = parts.last, imageExtensions.contains((last as NSString).pathExtension.lowercased()) else { return nil }
        return parts.joined(separator: "/")
    }

    /// A public https image, read straight from its host with the size cap.
    static func download(_ url: URL) async throws -> Data {
        guard url.scheme?.lowercased() == "https" else { throw FileError(message: "Only https images load") }
        let (bytes, response) = try await URLSession.shared.bytes(from: url)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { throw FileError(message: "Image not found") }
        if response.expectedContentLength > Int64(mdImageMaxBytes) { throw FileError(message: "Image over 10 MB") }
        var data = Data()
        for try await b in bytes {
            data.append(b)
            if data.count > mdImageMaxBytes { throw FileError(message: "Image over 10 MB") }
        }
        return data
    }
}

extension AppStore {
    /// One image from GitHub through the Mac's gh sign-in (`gh.asset`).
    func fetchGhAsset(_ url: String, machine m: String) async throws -> Data {
        guard let live else { throw FileError(message: "Not connected to your Mac") }
        let key = "\(m)|\(url)"
        return try await withCheckedThrowingContinuation { c in
            let first = assetHub.waiters[key] == nil
            assetHub.waiters[key, default: []].append(c)
            guard first else { return }
            live.read("gh.asset", .obj(["url": .string(url)]), machine: m) { [weak self] err in
                self?.assetHub.finish(key, .failure(FileError(message: err)))
            }
        }
    }

    func receiveGhAsset(_ v: JSON, machine m: String) {
        guard let url = v["url"]?.string else { return }
        let key = "\(m)|\(url)"
        if let data = Data(base64Encoded: v["data"]?.string ?? ""), !data.isEmpty {
            assetHub.finish(key, .success(data))
        } else {
            assetHub.finish(key, .failure(FileError(message: "Image not loaded")))
        }
    }

    /// A URL image: GitHub hosts through the Mac, other https hosts directly.
    func loadImageURL(_ src: String, machine m: String) async throws -> Data {
        guard let url = URL(string: src), url.scheme?.lowercased() == "https" else { throw FileError(message: "Only https images load") }
        return MdImageSource.isGitHub(url) ? try await fetchGhAsset(src, machine: m) : try await MdImageSource.download(url)
    }

    /// Images in a PR body: absolute URLs only.
    func prImageLoader(machine m: String) -> MdImageLoader {
        MdImageLoader(scope: m) { [weak self] src in
            guard let self else { throw FileError(message: "Image not loaded") }
            return try await self.loadImageURL(src, machine: m)
        }
    }

    /// Images in a workspace Markdown file: a relative path loads the file from the Mac (`fs.read`), images only,
    /// at most 10 MB; a URL loads as in a PR body.
    func fileImageLoader(_ ws: WorkspaceRef, file: String) -> MdImageLoader {
        MdImageLoader(scope: "\(ws.key)|\(file)") { [weak self] src in
            guard let self else { throw FileError(message: "Image not loaded") }
            if src.contains("://") { return try await self.loadImageURL(src, machine: ws.machine) }
            guard let path = MdImageSource.resolve(src, from: file) else { throw FileError(message: "Not an image in this workspace") }
            let dir = (path as NSString).deletingLastPathComponent
            let name = (path as NSString).lastPathComponent
            // No size yet: list the folder first, so the cap holds before any byte downloads.
            if self.folder(ws, dir, hidden: false) == nil && self.folder(ws, dir, hidden: true) == nil {
                self.loadFolder(ws, dir, hidden: false)
                for _ in 0..<50 where self.folder(ws, dir, hidden: false) == nil { try await Task.sleep(nanoseconds: 100_000_000) }
            }
            let listed = (self.folder(ws, dir, hidden: false) ?? self.folder(ws, dir, hidden: true))?.entries.first { $0.name == name }
            guard let listed else { throw FileError(message: "Image not found") }
            if let size = listed.size, size > mdImageMaxBytes { throw FileError(message: "Image over 10 MB") }
            let url = try await self.fetchFile(ws, path, size: listed.size, modified: listed.modified)
            let bytes = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
            guard bytes <= mdImageMaxBytes else { throw FileError(message: "Image over 10 MB") }
            return try Data(contentsOf: url)
        }
    }
}

// MARK: - Pull request link

/// A GitHub pull request link, as in `https://github.com/owner/repo/pull/42`.
struct PRLink: Equatable {
    var url: URL
    var repo: String
    var number: Int

    init?(url: URL) {
        let p = url.pathComponents.filter { $0 != "/" }
        guard url.host?.lowercased() == "github.com", p.count >= 4, p[2] == "pull", let n = Int(p[3]) else { return nil }
        self.url = url; repo = p[1]; number = n
    }

    init?(string: String) {
        guard let u = URL(string: string) else { return nil }
        self.init(url: u)
    }

    /// A paragraph that is only `[text](pr url)`.
    init?(markdownLink s: String) {
        let t = s.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("["), t.hasSuffix(")"), let mid = t.range(of: "](", options: .backwards) else { return nil }
        self.init(string: String(t[mid.upperBound..<t.index(before: t.endIndex)]))
    }
}

struct PRChip: View {
    let pr: PRLink
    @Environment(\.openURL) private var openURL

    var body: some View {
        Button { openURL(pr.url) } label: {
            HStack(spacing: 8) {
                Icon("git-pull-request", size: 18, color: T.success)
                Text("PR #\(pr.number)").font(.sans(14, .semibold)).foregroundStyle(T.ink)
                Text(pr.repo).font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1)
                Icon("open-new-window", size: 14, color: T.ink3)
            }
            .padding(.horizontal, 12).frame(minHeight: 36)
            .background(T.well, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Pull request \(pr.number) in \(pr.repo)")
    }
}
