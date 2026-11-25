import SwiftUI

extension Connection {
    static let all: [Connection] = Provider.allCases.map { .agent($0) } + [.github, .tailscale]

    var title: String {
        switch self {
        case .agent(let p): p.title
        case .github: "GitHub"
        case .tailscale: "Tailscale"
        }
    }

    var icon: String {
        switch self {
        case .agent(let p): p.icon
        case .github: "github"
        case .tailscale: "tailscale"
        }
    }

    /// What the row says after the title: the account when connected. Nothing otherwise.
    @MainActor func detail(_ store: AppStore) -> String? {
        switch self {
        case .agent(let p): store.planLabel(p)
        case .github: store.githubConnected ? "@\(store.github)" : nil
        case .tailscale: store.tailscaleConnected ? "you.ts.net" : nil
        }
    }
}

/// One connection row. Every connection reads the same way: a status dot and word, then a
/// chevron into its page, where connecting and disconnecting happen.
struct ConnectionRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let connection: Connection
    @Environment(\.dynamicTypeSize) private var type

    var body: some View {
        let on = store.isConnected(connection)
        Button { push(.connection(connection)) } label: {
            HStack(spacing: 14) {
                Icon(connection.icon, size: 20, color: T.ink2).frame(width: 22)
                Text(connection.title).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(1).layoutPriority(1)
                Spacer(minLength: 8)
                let note = on ? (connection.detail(store) ?? "") : "Not connected"
                if !type.isAccessibilitySize {
                    Text(note).font(.sans(13, relativeTo: .footnote)).foregroundStyle(on ? T.ink2 : T.ink3)
                        .lineLimit(1).truncationMode(.middle)
                }
                StatusDot(color: on ? T.success : T.ink3)
                Chevron()
            }
            .padding(.horizontal, 16).padding(.vertical, 13)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// The page behind a connection row: status, what it is used for, and the one action that changes it.
struct ConnectionView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let connection: Connection
    @State private var confirmDisconnect = false

    var body: some View {
        let on = store.isConnected(connection)
        Page {
            VStack(spacing: 10) {
                Icon(connection.icon, size: 34, color: T.ink)
                    .frame(width: 72, height: 72)
                    .background(T.card, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(T.hairline, lineWidth: 0.5))
                Text(connection.title).font(.serif(28)).foregroundStyle(T.ink)
                HStack(spacing: 6) {
                    StatusDot(color: on ? T.success : T.ink3)
                    Text(on ? "Connected on \(store.primaryMachineName)" : "Not connected").font(.sans(14)).foregroundStyle(T.ink2)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 8)

            Card { details(on) }

            if on {
                DangerRow(icon: "xmark-circle", title: "Disconnect") { confirmDisconnect = true }.needsMac("Disconnect")
            } else {
                VStack(spacing: 10) {
                    Button("Connect") { connect() }.buttonStyle(.primary).needsMac("Connect")
                    Text(liveHint ?? hint).font(.sans(13)).foregroundStyle(T.ink2).multilineTextAlignment(.center)
                }
            }
        }
        .floatingHeader { BackButton() } center: { HeaderTitle(title: connection.title) } trailing: { HeaderSpacer() }
        .confirmSheet("Disconnect \(connection.title)?", isPresented: $confirmDisconnect, message: consequence, confirm: "Disconnect") {
            withAnimation { store.setConnected(connection, false) }
            store.flash("\(connection.title) disconnected")
        }
    }

    @ViewBuilder private func details(_ on: Bool) -> some View {
        switch connection {
        case .agent(let p):
            Row(icon: nil, title: "Account") { value(store.planLabel(p) ?? "—") }
            Hairline(inset: 16)
            Row(icon: nil, title: "Version") { value(store.versionLabel(p) ?? "Not installed") }
            Hairline(inset: 16)
            Row(icon: nil, title: "Used by") { value(usedBy(p)) }
        case .github:
            Row(icon: nil, title: "Account") { value(on ? "@\(store.github)" : "—") }
            Hairline(inset: 16)
            Row(icon: nil, title: "Repos Oasis can use") { value(on ? "14" : "—") }
            Hairline(inset: 16)
            Button { push(.settings(.github)) } label: { Row(icon: nil, title: "Review and merge settings") { Chevron() } }
                .buttonStyle(.plain)
        case .tailscale:
            Row(icon: nil, title: "Tailnet") { value(on ? "you.ts.net" : "—") }
            Hairline(inset: 16)
            Row(icon: nil, title: store.primaryMachineName) { value(on ? (store.machines.first?.address ?? "—") : "—") }
        }
    }

    private func value(_ text: String) -> some View {
        Text(text).font(.mono(13)).foregroundStyle(T.ink2)
    }

    private func usedBy(_ p: Provider) -> String {
        let roles = [store.workerProvider == p ? "Workers" : nil].compactMap { $0 }
        return roles.isEmpty ? "Nothing yet" : roles.joined(separator: ", ")
    }

    /// The CLI's own sign-in hint when the Mac reports one.
    private var liveHint: String? {
        guard store.mode == .live, case .agent(let p) = connection else { return nil }
        return store.workerClis[p]?.hint
    }

    private var hint: String {
        switch connection {
        case .agent(.claude): "Runs claude login on \(store.primaryMachineName). Finish signing in on the Mac."
        case .agent(let p): "Signs \(p.title) in on \(store.primaryMachineName) with your \(p.vendor) account."
        case .github: "Opens GitHub to approve the Oasis app for your repos."
        case .tailscale: "Opens Tailscale to add this iPhone to your tailnet."
        }
    }

    private var consequence: String {
        switch connection {
        case .agent(let p): "Workspaces that use \(p.title) stop until you pick another agent."
        case .github: "Workers keep their branches, but Oasis cannot open or merge pull requests."
        case .tailscale: "This iPhone reaches \(store.primaryMachineName) only on the same Wi-Fi."
        }
    }

    private func connect() {
        if case .agent(.claude) = connection { store.claudeSignedOut = false }
        withAnimation { store.setConnected(connection, true) }
        store.flash("\(connection.title) connected")
    }
}
