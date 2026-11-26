import SwiftUI

// MARK: - Keep awake and readiness (Mac page)

/// Whether the Mac may idle-sleep (daemon `keep_awake`). The display may still sleep.
enum KeepAwakeMode: String, CaseIterable {
    case off, whileWorking = "while_working", always
    var title: String {
        switch self { case .off: "Off"; case .whileWorking: "While working"; case .always: "Always" }
    }
    var note: String {
        switch self {
        case .off: "The Mac sleeps when idle."
        case .whileWorking: "Awake while a worker or the agent runs, and 2 minutes after."
        case .always: "Awake the whole time Oasis runs."
        }
    }
}

/// What the Mac says about its keep-awake assertion (`keep_awake` in the snapshot).
struct KeepAwakeState: Equatable {
    var held: Bool
    var reason: String
    var onBattery: Bool

    init(held: Bool, reason: String, onBattery: Bool) { self.held = held; self.reason = reason; self.onBattery = onBattery }
    init?(wire j: JSON) {
        guard let held = j["held"]?.bool else { return nil }
        self.init(held: held, reason: j["reason"]?.string ?? "", onBattery: j["on_battery"]?.bool ?? false)
    }
}

/// One readiness check from the Mac (`readiness`): sleep, restart after power loss, Tailscale, Keychain, autostart.
struct ReadinessCheck: Equatable, Identifiable {
    enum Status: String { case ok, warn, fail }
    var id: String
    var title: String
    var status: Status
    var detail: String
    var hint: String?

    init(id: String, title: String, status: Status, detail: String, hint: String? = nil) {
        self.id = id; self.title = title; self.status = status; self.detail = detail; self.hint = hint
    }
    init?(wire j: JSON) {
        guard let id = j["id"]?.string, let title = j["title"]?.string, let s = Status(rawValue: j["status"]?.string ?? "") else { return nil }
        self.init(id: id, title: title, status: s, detail: j["detail"]?.string ?? "", hint: j["hint"]?.string)
    }

    /// A Mac that is nearly ready: it stays down after a power cut.
    static let demo: [ReadinessCheck] = [
        ReadinessCheck(id: "sleep", title: "Sleep", status: .ok, detail: "System sleep is off"),
        ReadinessCheck(id: "autorestart", title: "Restart after power loss", status: .warn, detail: "Off: stays down after a power cut", hint: "sudo pmset -a autorestart 1"),
        ReadinessCheck(id: "tailscale", title: "Tailscale", status: .ok, detail: "Signed in as mac-mini"),
        ReadinessCheck(id: "keychain", title: "Workspace agent", status: .ok, detail: "Claude Code signed in on this Mac"),
        ReadinessCheck(id: "autostart", title: "Autostart", status: .ok, detail: "LaunchAgent installed"),
    ]
}

/// The keep-awake setting and the assertion's state.
struct KeepAwakeSection: View {
    @Environment(AppStore.self) private var store

    private var state: String {
        guard let s = store.keepAwakeState else { return store.keepAwake.note }
        if s.held { return "Holding the Mac awake · \(s.reason.lowercasedFirst)" }
        return s.reason == "Off" ? store.keepAwake.note : "Not holding · \(s.reason.lowercasedFirst)"
    }

    var body: some View {
        @Bindable var store = store
        SectionLabel(text: "Power")
        Card {
            Menu {
                ForEach(KeepAwakeMode.allCases, id: \.self) { m in Button(m.title) { store.keepAwake = m } }
            } label: { Row(icon: "timer", title: "Keep awake", detail: state) { ValueChevron(value: store.keepAwake.title) } }
            .buttonStyle(.plain)
            Hairline(inset: 16)
            Row(icon: nil, title: "Also on battery", detail: store.keepAwakeOnBattery ? "On: stays awake when unplugged" : "Off: unplugged, the Mac may sleep") {
                Toggle("", isOn: $store.keepAwakeOnBattery).labelsHidden().tint(T.toggle)
            }
        }
    }
}

/// The Mac's readiness checks: a dot per check, a hint for the ones to fix.
struct ReadinessSection: View {
    @Environment(AppStore.self) private var store

    private func color(_ s: ReadinessCheck.Status) -> Color {
        switch s { case .ok: T.success; case .warn: T.warning; case .fail: T.danger }
    }

    var body: some View {
        SectionLabel(text: store.agentsOn ? "Readiness" : "Setup")
        Card {
            if store.readiness.isEmpty {
                Row(icon: nil, title: "Not read yet", detail: "The Mac checks itself when it starts")
            }
            ForEach(Array(store.readiness.enumerated()), id: \.element.id) { i, c in
                if i > 0 { Hairline(inset: 16) }
                HStack(alignment: .top, spacing: 12) {
                    StatusDot(color: color(c.status)).padding(.top, 7)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(c.title).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink).lineLimit(1).truncationMode(.middle)
                        Text(c.detail).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
                        if c.status != .ok, let h = c.hint {
                            Text(h).font(.mono(12)).foregroundStyle(color(c.status)).fixedSize(horizontal: false, vertical: true).textSelection(.enabled) // a command: never cut, so it can be copied whole
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 16).padding(.vertical, 13)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// The daemon's `ws://` address on this Mac's page.
struct DaemonAddressRow: View {
    @Environment(AppStore.self) private var store

    private var address: String {
        guard let host = store.machines.first?.address, !host.isEmpty else { return "—" }
        return PairedMachine.url(for: host)?.absoluteString ?? host
    }

    var body: some View {
        Row(icon: "network", title: "Daemon") {
            Text(address).font(.mono(13)).foregroundStyle(T.ink2).lineLimit(1).truncationMode(.middle)
        }
    }
}
