import SwiftUI
import WebKit

// The file preview panes: Markdown, JSON tree, sandboxed HTML and the source view with colouring and find.
// The parsers behind them are the pure FilePreview*.swift files.

enum PreviewMode: String, CaseIterable { case preview = "Preview", source = "Source" }

enum FilePreview {
    /// Markdown, JSON and HTML get a Preview and Source switch. A Markdown file past the size limit opens in Source.
    static func hasPreview(name: String, text: String) -> Bool {
        switch PreviewKind.of(name) {
        case .markdown: text.utf8.count <= Markdown.maxBytes
        case .json, .html: true
        case .other: false
        }
    }
}

/// Chooses the pane for a text file.
struct TextPreview: View {
    let name: String
    let text: String
    let wrap: Bool
    let mode: PreviewMode
    @Binding var finding: Bool

    var body: some View {
        if mode == .preview, FilePreview.hasPreview(name: name, text: text) {
            switch PreviewKind.of(name) {
            case .markdown: MarkdownPreview(text: text)
            case .json: JSONPreview(name: name, text: text, wrap: wrap, finding: $finding)
            case .html: HTMLPreview(html: text)
            case .other: SourceView(name: name, text: text, wrap: wrap, finding: $finding)
            }
        } else {
            SourceView(name: name, text: text, wrap: wrap, finding: $finding)
        }
    }
}

// MARK: - Source

private struct SourceDoc: Sendable {
    var lines: [String]
    var spans: [[SynSpan]]
}

/// Code and plain text with line numbers, light colouring and find. Selectable; scrolls sideways unless lines wrap.
struct SourceView: View {
    let name: String
    let text: String
    let wrap: Bool
    @Binding var finding: Bool
    @State private var doc: SourceDoc?
    @State private var query = ""
    @State private var matches: [FindMatch] = []
    @State private var byLine: [Int: [Int]] = [:]
    @State private var current = 0
    @FocusState private var focused: Bool

    var body: some View {
        Group {
            if let doc {
                let width = CGFloat(String(doc.lines.count).count) * 8 + 10
                ScrollViewReader { proxy in
                    ScrollView(wrap ? .vertical : [.vertical, .horizontal]) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(doc.lines.indices, id: \.self) { i in
                                row(i, doc, width)
                            }
                        }
                        .textSelection(.enabled)
                        .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 32)
                    }
                    .onChange(of: current) { scroll(proxy) }
                    .onChange(of: matches) { scroll(proxy) }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: text) {
            let n = name, t = text
            doc = await Task.detached(priority: .userInitiated) {
                let lines = Lines.split(t)
                var spans: [[SynSpan]] = []
                if t.utf8.count <= Syntax.maxBytes, let lang = Syntax.language(forName: n) { spans = Syntax.tokenize(lines, language: lang) }
                return SourceDoc(lines: lines, spans: spans)
            }.value
        }
        .task(id: query) {
            guard let doc, !query.isEmpty else { matches = []; byLine = [:]; current = 0; return }
            try? await Task.sleep(for: .milliseconds(200))
            if Task.isCancelled { return }
            let q = query, lines = doc.lines
            let found = await Task.detached(priority: .userInitiated) { FileFind.matches(in: lines, query: q) }.value
            var map: [Int: [Int]] = [:]
            for (k, m) in found.enumerated() { map[m.line, default: []].append(k) }
            byLine = map
            current = 0
            matches = found
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { if finding { findBar.onAppear { focused = true } } }
        .onChange(of: finding) { _, on in if on { focused = true } else { query = "" } }
    }

    private func scroll(_ proxy: ScrollViewProxy) {
        guard matches.indices.contains(current) else { return }
        withAnimation(.snappy(duration: 0.2)) { proxy.scrollTo(matches[current].line, anchor: .center) }
    }

    private func row(_ i: Int, _ doc: SourceDoc, _ width: CGFloat) -> some View {
        let ids = byLine[i] ?? []
        let attr = SourceStyle.attributed(doc.lines[i], spans: i < doc.spans.count ? doc.spans[i] : [],
                                          finds: ids.map { matches[$0] }, current: ids.contains(current) ? matches[current] : nil)
        return HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text("\(i + 1)").font(.mono(11)).foregroundStyle(T.ink3).frame(width: width, alignment: .trailing)
            Text(attr).font(.mono(12.5)).foregroundStyle(T.ink)
                .fixedSize(horizontal: !wrap, vertical: true)
                .frame(maxWidth: wrap ? .infinity : nil, alignment: .leading)
        }
        .padding(.vertical, 1)
        .id(i)
    }

    private var findBar: some View {
        HStack(spacing: 4) {
            Icon("search", size: 16, color: T.ink3).padding(.leading, 12)
            TextField("Find in file", text: $query).font(.sans(15)).textInputAutocapitalization(.never).autocorrectionDisabled()
                .focused($focused).submitLabel(.search).onSubmit { step(1) }
            Text(countLabel).font(.mono(12)).foregroundStyle(T.ink2).lineLimit(1)
            Button { step(-1) } label: { Icon("nav-arrow-down", size: 20, color: T.ink).rotationEffect(.degrees(180)).frame(width: 44, height: 44).contentShape(Rectangle()) }
                .accessibilityLabel("Previous match").disabled(matches.isEmpty)
            Button { step(1) } label: { Icon("nav-arrow-down", size: 20, color: T.ink).frame(width: 44, height: 44).contentShape(Rectangle()) }
                .accessibilityLabel("Next match").disabled(matches.isEmpty)
            Button { finding = false } label: { Icon("xmark", size: 18, color: T.ink).frame(width: 44, height: 44).contentShape(Rectangle()) }
                .accessibilityLabel("Close find")
        }
        .buttonStyle(.plain)
        .background(T.card)
        .overlay(alignment: .top) { Rectangle().fill(T.hairline).frame(height: 0.5) }
    }

    private var countLabel: String {
        if query.isEmpty { return "" }
        if matches.isEmpty { return "No matches" }
        return "\(current + 1) of \(matches.count)" + (matches.count >= FileFind.limit ? "+" : "")
    }

    private func step(_ d: Int) {
        guard !matches.isEmpty else { return }
        current = (current + d + matches.count) % matches.count
    }
}

enum SourceStyle {
    static func color(_ k: SynKind) -> Color {
        switch k {
        case .comment: T.ink2
        case .string: T.success
        case .number: T.synNumber
        case .keyword: T.merged
        }
    }

    /// One line with colour spans (Unicode scalar offsets) and find highlights (Character offsets).
    static func attributed(_ line: String, spans: [SynSpan], finds: [FindMatch], current: FindMatch?) -> AttributedString {
        guard !line.isEmpty else { return AttributedString(" ") }
        var a = AttributedString(line)
        var colored: [(Range<AttributedString.Index>, Color)] = []
        let u = a.unicodeScalars
        var at = u.startIndex, off = 0
        for s in spans {
            guard s.start >= off, s.end > s.start else { continue }
            let lo = u.index(at, offsetBy: s.start - off)
            let hi = u.index(lo, offsetBy: s.end - s.start)
            colored.append((lo..<hi, color(s.kind)))
            at = hi; off = s.end
        }
        var marked: [(Range<AttributedString.Index>, Bool)] = []
        let ch = a.characters
        for m in finds {
            let lo = ch.index(ch.startIndex, offsetBy: m.start)
            let hi = ch.index(lo, offsetBy: m.length)
            marked.append((lo..<hi, m == current))
        }
        for (r, c) in colored { a[r].foregroundColor = c }
        for (r, cur) in marked {
            a[r].backgroundColor = cur ? T.accent : T.butter
            a[r].foregroundColor = cur ? T.onAccent : T.ink
        }
        return a
    }
}

// MARK: - Markdown

struct MarkdownPreview: View {
    let text: String
    @State private var blocks: [MdBlock]?

    var body: some View {
        Group {
            if let blocks {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(blocks.indices, id: \.self) { MdBlockView(block: blocks[$0]) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 32)
                    .textSelection(.enabled)
                }
                .environment(\.openURL, OpenURLAction { Markdown.isAllowed($0) ? .systemAction : .discarded })
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: text) {
            let t = text
            blocks = await Task.detached(priority: .userInitiated) { Markdown.parse(t) }.value
        }
    }
}

// MARK: - JSON

struct JSONPreview: View {
    let name: String
    let text: String
    let wrap: Bool
    @Binding var finding: Bool
    @State private var result: Result<JValue, JSONIssue>?
    @State private var expanded: Set<String> = [""]
    @State private var shown: [String: Int] = [:]

    var body: some View {
        Group {
            switch result {
            case .none:
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            case .failure(let issue)?:
                VStack(spacing: 0) {
                    Card(padding: 12) {
                        Text(issue.text).font(.sans(14, relativeTo: .subheadline)).foregroundStyle(T.danger).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 16).padding(.top, 8)
                    SourceView(name: name, text: text, wrap: wrap, finding: $finding)
                }
            case .success(let root)?:
                tree(root)
            }
        }
        .task(id: text) {
            let t = text
            expanded = [""]
            shown = [:]
            result = await Task.detached(priority: .userInitiated) { OrderedJSON.parse(t) }.value
        }
    }

    private func tree(_ root: JValue) -> some View {
        let rows = JSONTree.rows(root, expanded: expanded, shown: shown)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(rows) { row in
                    JSONRowView(row: row) {
                        if expanded.contains(row.id) { expanded.remove(row.id) } else { expanded.insert(row.id) }
                    } more: { parent in
                        shown[parent, default: JSONTree.pageSize] += JSONTree.pageSize
                    }
                }
            }
            .padding(.horizontal, 12).padding(.top, 4).padding(.bottom, 32)
        }
    }
}

private struct JSONRowView: View {
    let row: JRow
    let toggle: () -> Void
    let more: (String) -> Void

    var body: some View {
        let indent = CGFloat(min(row.depth, 16)) * 14
        switch row.kind {
        case .container(let open, let count, let isArray):
            Button(action: toggle) {
                HStack(spacing: 6) {
                    Icon("nav-arrow-right", size: 14, color: T.ink2).rotationEffect(.degrees(open ? 90 : 0))
                    keyLabel
                    Text(isArray ? (count == 1 ? "1 item" : "\(count) items") : (count == 1 ? "1 key" : "\(count) keys"))
                        .font(.mono(12)).foregroundStyle(T.ink2)
                    Spacer(minLength: 0)
                }
                .padding(.leading, indent)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            .contextMenu { copyItems }
        case .leaf:
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Color.clear.frame(width: 14, height: 1)
                keyLabel
                valueText.textSelection(.enabled)
                Spacer(minLength: 0)
            }
            .padding(.leading, indent)
            .frame(minHeight: 32)
            .contextMenu { copyItems }
        case .more(let remaining, let parent):
            Button { more(parent) } label: {
                Text("Show \(min(remaining, JSONTree.pageSize)) more of \(remaining)").font(.sans(14, .medium, relativeTo: .subheadline)).foregroundStyle(T.accent)
                    .padding(.leading, indent).frame(minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder private var keyLabel: some View {
        if let k = row.key {
            Text(row.indexed ? k : JValue.quote(k)).font(.mono(12.5)).foregroundStyle(T.ink2).lineLimit(2)
            Text(":").font(.mono(12.5)).foregroundStyle(T.ink3)
        }
    }

    @ViewBuilder private var valueText: some View {
        switch row.value {
        case .string(let s)?: Text(JValue.quote(s)).font(.mono(12.5)).foregroundStyle(T.success).lineLimit(8)
        case .number(let n)?: Text(n).font(.mono(12.5)).foregroundStyle(T.synNumber)
        case .bool(let b)?: Text(b ? "true" : "false").font(.mono(12.5)).foregroundStyle(T.merged)
        case .null?: Text("null").font(.mono(12.5)).foregroundStyle(T.merged)
        default: EmptyView()
        }
    }

    @ViewBuilder private var copyItems: some View {
        if let v = row.value {
            Button { UIPasteboard.general.string = Self.copyText(v) } label: { Label("Copy value", systemImage: "doc.on.doc") }
        }
        if let k = row.key, !row.indexed {
            Button { UIPasteboard.general.string = k } label: { Label("Copy key", systemImage: "doc.on.doc") }
        }
    }

    private static func copyText(_ v: JValue) -> String {
        if case .string(let s) = v { return s }
        return v.serialized()
    }
}

// MARK: - HTML

/// The page drawn by WebKit with scripts and network off. Inline CSS works.
struct HTMLPreview: View {
    let html: String
    @State private var rules: WKContentRuleList?
    @State private var failed = false

    /// Blocks every network scheme. Compiled once; the preview does not load unless this compiles.
    private static let ruleJSON = """
    [{"trigger":{"url-filter":"^https?://"},"action":{"type":"block"}},
     {"trigger":{"url-filter":"^wss?://"},"action":{"type":"block"}},
     {"trigger":{"url-filter":"^ftp://"},"action":{"type":"block"}}]
    """

    var body: some View {
        VStack(spacing: 0) {
            Text("Scripts and network are off in this preview.").font(.sans(12, relativeTo: .caption)).foregroundStyle(T.ink2)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16).padding(.vertical, 6)
            if let rules {
                SandboxedWebView(html: html, rules: rules)
            } else if failed {
                Card(padding: 16) { Text("This page can't be previewed safely. Switch to Source.").font(.sans(15)).foregroundStyle(T.ink2) }.padding(16)
                Spacer()
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task {
            do {
                let list = try await WKContentRuleListStore.default().compileContentRuleList(forIdentifier: "dev.oasis.preview.block", encodedContentRuleList: Self.ruleJSON)
                if let list { rules = list } else { failed = true }
            } catch { failed = true }
        }
    }
}

private struct SandboxedWebView: UIViewRepresentable {
    let html: String
    let rules: WKContentRuleList

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .nonPersistent()
        cfg.defaultWebpagePreferences.allowsContentJavaScript = false
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.userContentController.add(rules)
        let v = WKWebView(frame: .zero, configuration: cfg)
        v.navigationDelegate = context.coordinator
        v.allowsLinkPreview = false
        v.isInspectable = false
        // Pages are written for a white background, so it stays white in dark mode.
        v.isOpaque = true
        v.backgroundColor = .white
        v.scrollView.backgroundColor = .white
        context.coordinator.load(html, in: v)
        return v
    }

    func updateUIView(_ v: WKWebView, context: Context) {
        if context.coordinator.html != html { context.coordinator.load(html, in: v) }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        var html = ""
        private var initial = false

        func load(_ h: String, in v: WKWebView) {
            html = h
            initial = true
            v.loadHTMLString(h, baseURL: nil)
        }

        /// Only our own load goes through; links, redirects, forms and frames are cancelled.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, preferences: WKWebpagePreferences,
                     decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void) {
            preferences.allowsContentJavaScript = false
            if initial, action.targetFrame?.isMainFrame == true, action.navigationType == .other {
                initial = false
                decisionHandler(.allow, preferences)
            } else {
                decisionHandler(.cancel, preferences)
            }
        }
    }
}
