import SwiftUI

// Markdown blocks as views. Shared by the file preview and by inbox replies.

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

/// How a view shows `![alt](src)` blocks. Nil (the default) draws the alt text, as the file preview does.
struct MdImageResolver {
    var make: ([MdImage]) -> AnyView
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

    private func cell(_ s: String, _ col: Int, bold: Bool) -> some View {
        let a = col < aligns.count ? aligns[col] : .left
        return Text(MdStyle.text(s, size: 14, bold: bold, style: .subheadline)).font(.sans(14, bold ? .semibold : .regular, relativeTo: .subheadline)).foregroundStyle(T.ink)
            .multilineTextAlignment(a == .center ? .center : a == .right ? .trailing : .leading)
            .frame(minWidth: 60, maxWidth: 260, alignment: a == .center ? .center : a == .right ? .trailing : .leading)
            .padding(.horizontal, 10).padding(.vertical, 8)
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
