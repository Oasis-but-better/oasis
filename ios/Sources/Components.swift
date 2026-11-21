import SwiftUI
import UIKit

// MARK: - Glass

/// The one glass surface: header circles, capsules, the composer and bottom bars.
struct GlassPill: ViewModifier {
    var cornerRadius: CGFloat = 24
    func body(content: Content) -> some View {
        content.glassEffect(.regular, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
    }
}

extension View {
    func glass(_ radius: CGFloat = 24) -> some View { modifier(GlassPill(cornerRadius: radius)) }
}

// MARK: - Floating header (from apps/ios FloatingHeader.swift)

/// 44 pt glass circles and capsules over the content, with no navigation bar.
struct FloatingHeader<Leading: View, Center: View, Trailing: View>: View {
    /// Sheets get more inset: their corners are rounder and the grabber sits on top.
    var inSheet = false
    @ViewBuilder var leading: Leading
    @ViewBuilder var center: Center
    @ViewBuilder var trailing: Trailing

    var body: some View {
        // Both sides take equal shares of the leftover width, so the title stays centred
        // on the screen however many circles each side holds.
        HStack(spacing: 8) {
            HStack(spacing: 8) { leading }.frame(maxWidth: .infinity, alignment: .leading)
            center.layoutPriority(1)
            HStack(spacing: 8) { trailing }.frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(.horizontal, inSheet ? 22 : 16)
        .padding(.top, inSheet ? 18 : 2)
        .padding(.bottom, 8)
        .frame(minHeight: 56)
        .background {
            // The soft scroll edge effect is too faint inside sheets, so sheets fade the canvas in behind the header.
            if inSheet {
                LinearGradient(stops: [.init(color: T.canvas, location: 0.7), .init(color: T.canvas.opacity(0), location: 1)],
                               startPoint: .top, endPoint: .bottom)
                    .padding(.bottom, -20)
                    .ignoresSafeArea(edges: .top)
                    .allowsHitTesting(false)
            }
        }
    }
}

extension View {
    /// Installs a floating header and hides the navigation bar.
    func floatingHeader<L: View, C: View, R: View>(inSheet: Bool = false,
                                                     @ViewBuilder leading: () -> L,
                                                     @ViewBuilder center: () -> C,
                                                     @ViewBuilder trailing: () -> R) -> some View {
        let header = FloatingHeader(inSheet: inSheet, leading: leading, center: center, trailing: trailing)
        return self
            .toolbar(.hidden, for: .navigationBar)
            .safeAreaBar(edge: .top, spacing: 0) { header }
            .scrollEdgeEffectStyle(.soft, for: .top)
            .background(InteractivePopEnabler())
    }
}

struct CircleButton: View {
    let icon: String
    let label: String
    var action: () -> Void

    var body: some View {
        Button(action: action) { CircleFace(icon: icon) }
            .buttonStyle(.glass)
            .buttonBorderShape(.circle)
            .accessibilityLabel(label)
    }
}

struct CircleFace: View {
    let icon: String
    /// Iconoir glyphs fill different shares of their 24 pt canvas; these sizes give each the same optical weight.
    private static let optical: [String: CGFloat] = [
        "nav-arrow-left": 24, "nav-arrow-right": 24, "nav-arrow-down": 24,
        "xmark": 22, "check": 22, "more-horiz": 22, "plus": 22, "arrow-up": 21, "pause": 20, "search": 19,
    ]
    var body: some View {
        // The system glass button style draws the circle, so it gets the native press and light response.
        Icon(icon, size: Self.optical[icon] ?? 19, color: T.ink)
            .frame(width: 32, height: 32)
            .contentShape(Circle())
    }
}

/// One row of a themed header menu. Destructive rows tint both text and icon with `T.danger`.
struct MenuItem: Identifiable {
    let id = UUID()
    let title: String
    let icon: String
    var destructive = false
    var action: () -> Void
}

/// A header circle that opens the native Liquid Glass menu. Item icons are
/// pre-tinted Iconoir glyphs (`ink2`, or `danger` for destructive rows), because
/// the system menu ignores SwiftUI foreground styles. Destructive rows avoid
/// `role: .destructive`, which forces system red onto the text.
struct CircleMenu: View {
    let icon: String
    let label: String
    let items: [MenuItem]

    var body: some View {
        Menu {
            ForEach(Array(items.enumerated()), id: \.element.id) { i, item in
                if i > 0 && item.destructive && !items[i - 1].destructive { Divider() }
                Button(role: item.destructive ? .destructive : nil, action: item.action) {
                    Label {
                        Text(item.title)
                    } icon: {
                        MenuGlyph.image(item.icon, item.destructive ? T.danger : T.ink2)
                    }
                }
                .tint(item.destructive ? T.danger : T.ink)
            }
        } label: { CircleFace(icon: icon) }
            .buttonStyle(.glass)
            .buttonBorderShape(.circle)
            .accessibilityLabel(label)
    }
}

extension View {
    /// A themed confirm sheet for destructive actions; replaces `confirmationDialog`,
    /// whose destructive buttons always render in system red.
    func confirmSheet(_ title: String, isPresented: Binding<Bool>, message: String, confirm: String, action: @escaping () -> Void) -> some View {
        sheet(isPresented: isPresented) {
            ConfirmSheet(title: title, message: message, confirm: confirm, action: action)
        }
    }
}

private struct ConfirmSheet: View {
    let title: String
    let message: String
    let confirm: String
    var action: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.sans(19, .semibold, relativeTo: .title3)).foregroundStyle(T.ink)
            Text(message).font(.sans(15)).foregroundStyle(T.ink2).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 12)
            VStack(spacing: 10) {
                Button(confirm) { dismiss(); action() }.buttonStyle(.oasis(.destructive))
                Button("Cancel") { dismiss() }.buttonStyle(.oasis(.quiet))
            }
            .environment(\.fullWidthButtons, true)
        }
        .padding(.horizontal, 22).padding(.top, 30).padding(.bottom, 8)
        .presentationDetents([.height(270)])
        .presentationDragIndicator(.visible)
        .presentationBackground(T.canvas)
    }
}

struct BackButton: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View { CircleButton(icon: "nav-arrow-left", label: "Back") { dismiss() } }
}

struct MenuButton: View {
    @Environment(Nav.self) private var nav
    var body: some View {
        CircleButton(icon: "menu", label: "Open sidebar") {
            withAnimation(.snappy(duration: 0.28)) { nav.sidebarOpen = true }
        }
    }
}

struct HeaderSpacer: View {
    var body: some View { Color.clear.frame(width: 44, height: 44) }
}

struct HeaderTitle: View {
    let title: String
    var subtitle: String? = nil
    var body: some View {
        VStack(spacing: 1) {
            Text(title).font(.sans(16, .semibold, relativeTo: .headline)).foregroundStyle(T.ink).lineLimit(1)
            if let subtitle {
                Text(subtitle).font(.mono(11)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
            }
        }
    }
}

struct HeaderCapsule<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        HStack(spacing: 6) { content }
            .padding(.horizontal, 14)
            .frame(height: 44)
            .glass(22)
    }
}

/// A hidden navigation bar disables the edge swipe-back; this restores it.
private struct InteractivePopEnabler: UIViewControllerRepresentable {
    func makeUIViewController(context: Context) -> Controller { Controller() }
    func updateUIViewController(_ controller: Controller, context: Context) {}

    final class Controller: UIViewController {
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            guard let nav = navigationController else { return }
            PopDelegate.shared.nav = nav
            nav.interactivePopGestureRecognizer?.delegate = PopDelegate.shared
        }
    }

    final class PopDelegate: NSObject, UIGestureRecognizerDelegate {
        static let shared = PopDelegate()
        weak var nav: UINavigationController?
        func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool { (nav?.viewControllers.count ?? 0) > 1 }
    }
}

// MARK: - Layout pieces

/// The scrolling page every screen sits on.
struct Page<Content: View>: View {
    var spacing: CGFloat = 26
    @ViewBuilder var content: Content
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: spacing) { content }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 32)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(T.canvas)
    }
}

/// A quiet group label above a card. Sentence case, never a navigation title.
struct SectionLabel: View {
    let text: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        HStack {
            Text(text).font(.sans(13, .semibold, relativeTo: .footnote)).foregroundStyle(T.ink2)
            Spacer()
            if let actionTitle, let action {
                Button(actionTitle, action: action).font(.sans(13, .semibold, relativeTo: .footnote)).foregroundStyle(T.accent)
            }
        }
        .padding(.horizontal, 4)
        .padding(.bottom, -14)
    }
}

struct Card<Content: View>: View {
    var padding: CGFloat = 0
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(T.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
    }
}

struct Hairline: View {
    var inset: CGFloat = 50
    var body: some View { Rectangle().fill(T.hairline).frame(height: 0.5).padding(.leading, inset) }
}

/// A card row: grey glyph, title, optional value and chevron.
struct Row<Trailing: View>: View {
    let icon: String?
    let title: String
    var detail: String? = nil
    var iconColor: Color = T.ink2
    var titleColor: Color = T.ink
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 14) {
            if let icon { Icon(icon, size: 20, color: iconColor).frame(width: 22) }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.sans(16, relativeTo: .body)).foregroundStyle(titleColor)
                if let detail { Text(detail).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2) }
            }
            Spacer(minLength: 8)
            trailing
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 13)
        .contentShape(Rectangle())
    }
}

extension Row where Trailing == EmptyView {
    init(icon: String?, title: String, detail: String? = nil, iconColor: Color = T.ink2, titleColor: Color = T.ink) {
        self.init(icon: icon, title: title, detail: detail, iconColor: iconColor, titleColor: titleColor) { EmptyView() }
    }
}

struct Chevron: View {
    var body: some View { Icon("nav-arrow-right", size: 20, color: T.ink3) }
}

struct ValueChevron: View {
    let value: String
    var body: some View {
        HStack(spacing: 6) {
            Text(value).font(.sans(15, relativeTo: .callout)).foregroundStyle(T.ink2)
            Chevron()
        }
    }
}

struct Tag: View {
    let text: String
    var color: Color = T.ink2
    var body: some View {
        Text(text)
            .font(.sans(12, .semibold, relativeTo: .caption))
            .foregroundStyle(color)
            .padding(.horizontal, 9).padding(.vertical, 4)
            .background(color.opacity(0.13), in: Capsule())
    }
}

struct StatusDot: View {
    var color: Color
    var body: some View { Circle().fill(color).frame(width: 8, height: 8) }
}

struct Avatar: View {
    let name: String
    var size: CGFloat = 32
    var body: some View {
        Text(String(name.first ?? "O").uppercased())
            .font(.sans(size * 0.42, .semibold))
            .foregroundStyle(T.onAccent)
            .frame(width: size, height: size)
            .background(T.accent, in: Circle())
    }
}

/// Monospaced block for commands and output.
struct CodeBlock: View {
    let text: String
    var isError = false
    var copyable = false
    @State private var copied = false

    var body: some View {
        HStack(alignment: .top) {
            Text(text)
                .font(.mono(12.5))
                .foregroundStyle(isError ? T.danger : T.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            if copyable {
                Button {
                    UIPasteboard.general.string = text
                    copied = true
                } label: { Icon(copied ? "check" : "copy", size: 16) }
                .buttonStyle(.plain)
                .accessibilityLabel("Copy")
            }
        }
        .padding(12)
        .background(T.well, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

struct Meter: View {
    let value: Double
    var color: Color = T.accent
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(T.well)
                Capsule().fill(color).frame(width: max(6, g.size.width * value))
            }
        }
        .frame(height: 6)
    }
}

// MARK: - Buttons

struct OasisButton: ButtonStyle {
    enum Kind { case primary, secondary, destructive, quiet }
    var kind: Kind = .primary
    var compact = false
    @Environment(\.fullWidthButtons) private var fullWidth
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.sans(compact ? 14 : 16, .semibold, relativeTo: .body))
            .foregroundStyle(fg)
            .padding(.horizontal, compact ? 14 : 20)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: compact ? 36 : 50)
            .opacity(enabled || kind != .secondary ? 1 : 0.45)
            .background(bg, in: Capsule())
            .opacity(configuration.isPressed ? 0.75 : 1)
            .contentShape(Capsule())
    }

    // A disabled filled button drops its fill, so it never reads as ready to tap.
    private var fg: Color {
        if !enabled && kind != .secondary { return T.ink3 }
        switch kind {
        case .primary: return T.onAccent
        case .secondary: return T.ink
        case .destructive: return T.danger
        case .quiet: return T.accent
        }
    }

    private var bg: Color {
        if !enabled && kind != .secondary { return kind == .quiet ? .clear : T.well }
        switch kind {
        case .primary: return T.accent
        case .secondary: return T.well
        case .destructive: return T.danger.opacity(0.12)
        case .quiet: return .clear
        }
    }
}

extension ButtonStyle where Self == OasisButton {
    static var primary: OasisButton { OasisButton(kind: .primary) }
    static var secondary: OasisButton { OasisButton(kind: .secondary) }
    static func oasis(_ kind: OasisButton.Kind, compact: Bool = false) -> OasisButton { OasisButton(kind: kind, compact: compact) }
}

/// A capsule segmented control in the theme.
struct Segmented<V: Hashable>: View {
    let options: [(V, String)]
    @Binding var selection: V

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.0) { option in
                let on = option.0 == selection
                Button { withAnimation(.snappy(duration: 0.2)) { selection = option.0 } } label: {
                    Text(option.1)
                        .font(.sans(14, on ? .semibold : .medium, relativeTo: .subheadline))
                        .foregroundStyle(on ? T.ink : T.ink2)
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .background(on ? T.card : .clear, in: Capsule())
                        .shadow(color: .black.opacity(on ? 0.06 : 0), radius: 2, y: 1)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .background(T.well, in: Capsule())
    }
}

struct Chip: View {
    let title: String
    var count: Int? = nil
    let on: Bool
    var action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(title)
                if let count, count > 0 {
                    Text("\(count)").font(.sans(13, .semibold)).monospacedDigit().foregroundStyle(on ? T.onAccent.opacity(0.75) : T.ink3)
                }
            }
            .font(.sans(14, .medium, relativeTo: .subheadline))
            .foregroundStyle(on ? T.onAccent : T.ink)
            .padding(.horizontal, 14).frame(height: 34)
            .background(on ? T.accent : T.card, in: Capsule())
            .overlay(Capsule().strokeBorder(on ? .clear : T.hairline, lineWidth: 0.5))
        }
        .buttonStyle(.plain)
    }
}

/// A full-width card row for a destructive action, in the pastel danger ink.
struct DangerRow: View {
    let icon: String
    let title: String
    var action: () -> Void
    var body: some View {
        Button(action: action) {
            Card {
                Row(icon: icon, title: title, iconColor: T.danger, titleColor: T.danger) { EmptyView() }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// Picks one of the connected agent CLIs with the native glass menu and brand glyphs.
struct ProviderPicker: View {
    @Environment(AppStore.self) private var store
    @Binding var selection: Provider
    var body: some View {
        Menu {
            ForEach(Provider.allCases) { p in
                Button { selection = p } label: {
                    Label {
                        Text(p.title)
                        Text(store.isConnected(p) ? p.vendor : "Connect in Profile first")
                    } icon: { MenuGlyph.image(p.icon) }
                }
                .disabled(!store.isConnected(p))
            }
        } label: { ValueChevron(value: selection.title) }
        .buttonStyle(.plain)
    }
}

/// Pre-tinted catalog glyphs for native menus, which ignore SwiftUI foreground styles.
enum MenuGlyph {
    /// Draws the glyph at 90% inside its 24 pt canvas so menu icons sit slightly lighter than the text.
    static func image(_ name: String, _ color: Color = T.ink2) -> Image {
        guard let base = UIImage(named: "i-\(name)") else { return Image(systemName: "circle") }
        let tinted = base.withTintColor(UIColor(color), renderingMode: .alwaysOriginal)
        let side: CGFloat = 24, glyph = side * 0.9, inset = (side - glyph) / 2
        let small = UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { _ in
            tinted.draw(in: CGRect(x: inset, y: inset, width: glyph, height: glyph))
        }
        return Image(uiImage: small.withRenderingMode(.alwaysOriginal))
    }
}

/// An outage banner shown while a simulated failure is on.
struct OutageBanner: View {
    @Environment(AppStore.self) private var store
    var body: some View {
        if store.claudeSignedOut {
            banner("lock", "Claude Code is signed out", "Run claude login on mac-mini.", T.warning)
        }
    }

    private func banner(_ icon: String, _ title: String, _ detail: String, _ color: Color) -> some View {
        HStack(spacing: 12) {
            Icon(icon, size: 20, color: color)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.sans(15, .semibold)).foregroundStyle(T.ink)
                Text(detail).font(.sans(13)).foregroundStyle(T.ink2)
            }
            Spacer()
        }
        .padding(14)
        .background(color.opacity(0.1), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(color.opacity(0.25), lineWidth: 0.5))
    }
}

/// Empty state with the display serif.
struct EmptyState: View {
    let icon: String
    let title: String
    let detail: String
    var body: some View {
        VStack(spacing: 10) {
            Icon(icon, size: 30, color: T.ink3)
            Text(title).font(.serif(26)).foregroundStyle(T.ink)
            Text(detail).font(.sans(15)).foregroundStyle(T.ink2).multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    }
}

/// A row that becomes a leading-aligned column at accessibility text sizes, so labels and
/// values stack instead of wrapping word by word. Use `Spacer(minLength: 0)` inside it.
struct AdaptiveStack<Content: View>: View {
    @Environment(\.dynamicTypeSize) private var size
    var alignment: VerticalAlignment = .center
    var spacing: CGFloat = 10
    @ViewBuilder var content: Content

    var body: some View {
        let layout = size.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 6))
            : AnyLayout(HStackLayout(alignment: alignment, spacing: spacing))
        // Fixed vertical size keeps the Spacers between items at zero height in the column form.
        layout { content }.fixedSize(horizontal: false, vertical: size.isAccessibilitySize)
    }
}
