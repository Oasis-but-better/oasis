import SwiftUI
import WebKit

/// A standalone HTML page an agent attached (a chart, a small visual), rendered locked down:
/// no network (a strict Content-Security-Policy), no navigation, no shared website data.
struct HTMLPageView: UIViewRepresentable {
    let html: String
    /// Interactive in the viewer (scroll, pinch zoom); a still preview inline.
    var interactive = false
    /// The page's content height, reported once it has loaded.
    var onHeight: (CGFloat) -> Void = { _ in }

    /// Blocks every remote load; inline styles, scripts, SVG and data: images still work.
    static let policy = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; media-src data: blob:"

    /// The page with the policy and a phone viewport put first in its head.
    static func lockedDown(_ html: String) -> String {
        let head = """
        <meta http-equiv="Content-Security-Policy" content="\(policy)">
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=5">
        """
        if let r = html.range(of: "<head>", options: .caseInsensitive) {
            var s = html; s.insert(contentsOf: head, at: r.upperBound); return s
        }
        return "<!doctype html><html><head>\(head)</head><body>\(html)</body></html>"
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        web.scrollView.isScrollEnabled = interactive
        web.isUserInteractionEnabled = interactive
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.loadHTMLString(Self.lockedDown(html), baseURL: nil)
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        context.coordinator.parent = self
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var parent: HTMLPageView
        private var loaded = false
        init(_ parent: HTMLPageView) { self.parent = parent }

        /// Only the first load (the page itself) runs; links and redirects are refused.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if !loaded { return .allow }
            return .cancel
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            loaded = true
            webView.evaluateJavaScript("Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)") { [weak self] v, _ in
                if let h = v as? Double { self?.parent.onHeight(CGFloat(h)) }
            }
        }
    }
}

/// An HTML attachment inside a message: a still preview at the page's height (capped), its name under it.
/// Tap opens the thread viewer at this page.
struct HTMLAttachmentCard: View {
    @Environment(AppStore.self) private var store
    let attachment: InboxAttachment
    let machine: String
    var open: () -> Void
    @State private var html: String?
    @State private var height: CGFloat = 220
    @State private var failed = false
    @State private var retry = 0

    private struct LoadKey: Equatable {
        let sha: String
        let live: Bool
        let retry: Int
    }

    static let maxHeight: CGFloat = 480

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ZStack {
                RoundedRectangle(cornerRadius: 14).fill(T.card)
                if let html {
                    HTMLPageView(html: html) { h in height = min(max(h, 120), Self.maxHeight) }
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                } else if failed {
                    VStack(spacing: 4) {
                        Text("Could not load the page").font(.sans(13)).foregroundStyle(T.ink2)
                        Text("Tap to retry").font(.sans(11)).foregroundStyle(T.ink3)
                    }
                } else {
                    ProgressView()
                }
            }
            .frame(height: height)
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(T.hairline, lineWidth: 0.5))
            .contentShape(Rectangle())
            .onTapGesture {
                if html != nil { open() } else if failed { failed = false; retry += 1 }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Page: \(attachment.name)")
            .accessibilityAddTraits(.isButton)
            .accessibilityHint(failed ? "Retries loading the page" : "Opens it full screen")
            Text(attachment.name).font(.sans(12)).foregroundStyle(T.ink2).lineLimit(2)
        }
        .task(id: LoadKey(sha: attachment.sha256, live: store.link(of: machine) == .live, retry: retry)) {
            guard html == nil else { return }
            failed = false
            do {
                let d = try await store.blobs.data(attachment.sha256, machine: machine)
                guard !Task.isCancelled else { return }
                html = String(decoding: d, as: UTF8.self)
            } catch {
                guard !Task.isCancelled else { return }
                failed = true
            }
        }
    }
}
