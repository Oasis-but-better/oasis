import SwiftUI

extension AppStore {
    func link(of machine: String) -> LinkState {
        liveLinks[machine] ?? .unavailable
    }

    var link: LinkState { link(of: selectedMachineID) }
    var macOffline: Bool { link != .live }

    func macUptime(for m: String) -> String? {
        guard link(of: m) == .live, let start = macStartedAt(for: m) else { return nil }
        let secs = Int(Date.now.timeIntervalSince(start))
        if secs < 60 { return "up just now" }
        let mins = secs / 60
        if mins < 60 { return "up \(mins)m" }
        let hours = mins / 60
        if hours < 24 { return "up \(hours)h \(mins % 60)m" }
        return "up \(hours / 24)d \(hours % 24)h"
    }

    func detail(of m: Machine) -> String {
        switch link(of: m.id) {
        case .live:
            return ["Online", workspaceRoot(for: m.id)?.abbreviatingHome].compactMap { $0 }.joined(separator: " · ")
        case .reconnecting:
            return "Reconnecting · \(syncedLabel(of: m.id).lowercasedFirst)"
        case .unavailable:
            return "Offline · \(syncedLabel(of: m.id).lowercasedFirst)"
        case .offline:
            return "iPhone offline · \(syncedLabel(of: m.id).lowercasedFirst)"
        }
    }

    func revoke(_ id: String) {
        let wasSelected = selectedMachineID == id
        live?.revoke(id)
        if wasSelected, let next = machines.first {
            selectedMachineRaw = next.id
        }
        flash("\(id) forgotten")
    }
}

extension EnvironmentValues {
    @Entry var machine: String = "your Mac"
}

// MARK: - Machines list card

struct MachinesCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @State private var pairing = false
    @State private var revoking: String?

    var body: some View {
        Card {
            ForEach(store.machines) { m in
                Button {
                    store.selectedMachineRaw = m.id
                    push(.settings(.mac))
                } label: {
                    Row(icon: m.icon, title: m.label, detail: store.detail(of: m)) {
                        Chevron()
                    }
                }
                .buttonStyle(.plain)
                .contextMenu {
                    Button(role: .destructive) { revoking = m.id } label: {
                        Label("Forget this Mac", systemImage: "trash")
                    }
                }
                Hairline()
            }
            Row(icon: "sf.iphone", title: "This iPhone", detail: UIDevice.current.name) { EmptyView() }
            Hairline()
            Button { pairing = true } label: {
                Row(icon: "plus", title: "Connect another Mac", detail: "Tailscale name or QR code",
                    iconColor: T.accent, titleColor: T.accent) { EmptyView() }
            }
            .buttonStyle(.plain)
        }
        .sheet(isPresented: $pairing) { LivePairSheet() }
        .confirmSheet("Forget \(revoking ?? "")?", isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }),
                      message: "This iPhone drops its cached workspaces for that Mac. Local folders stay untouched on the Mac.",
                      confirm: "Forget") {
            if let id = revoking { store.revoke(id) }
        }
    }
}

// MARK: - Machine pane

struct MachinePane: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Page {
                if store.machines.count > 1 {
                    Card {
                        ForEach(Array(store.machines.enumerated()), id: \.element.id) { i, m in
                            if i > 0 { Hairline() }
                            machineRow(m)
                        }
                    }
                }
                if let m = store.selectedMachine {
                    Card {
                        row("Name", m.label)
                        Hairline()
                        row("State", stateWords(m))
                        if !m.model.isEmpty { Hairline(); row("Model", m.model) }
                        if !m.version.isEmpty { Hairline(); row("Oasis", m.version) }
                        if let root = store.workspaceRoot(for: m.id) { Hairline(); row("Workspace Home", root, mono: true) }
                        if let up = store.macUptime(for: m.id) { Hairline(); row("Up", up) }
                        if !m.address.isEmpty { Hairline(); row("Address", m.address, mono: true) }
                        let checks = store.readiness(for: m.id)
                        if !checks.isEmpty {
                            let open = checks.filter { $0.status != .ok }
                            Hairline()
                            row("Setup", open.isEmpty ? "All \(checks.count) checks pass" : "\(checks.count - open.count) of \(checks.count) ready")
                        }
                    }
                    Button {
                        dismiss()
                        push(.settings(.mac))
                    } label: {
                        Card {
                            Row(icon: "settings", title: "Machine settings", detail: "Setup checks, Workspace Home, keep awake, CLIs") {
                                Chevron()
                            }
                        }
                    }
                    .buttonStyle(.plain)
                } else {
                    Text("No machine is connected.").font(.sans(16)).foregroundStyle(T.ink2)
                }
            }
            .floatingHeader(inSheet: true) {
                CircleButton(icon: "xmark", label: "Close") { dismiss() }
            } center: {
                HeaderTitle(title: store.machines.count > 1 ? "Your machines" : (store.selectedMachine?.label ?? "Machine"))
            } trailing: {
                RefreshButton { await store.refreshLive() }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }

    private func stateWords(_ m: Machine) -> String {
        switch store.link(of: m.id) {
        case .live: "Online"
        case .reconnecting: "Reconnecting"
        case .unavailable: "Not answering"
        case .offline: "This iPhone is offline"
        }
    }

    private func machineRow(_ m: Machine) -> some View {
        let l = store.link(of: m.id)
        let selected = m.id == store.selectedMachineID
        let seen = l == .live ? "" : " · " + store.syncedLabel(of: m.id).lowercasedFirst
        return Button {
            withAnimation(.snappy) { store.selectedMachineRaw = m.id }
            dismiss()
        } label: {
            HStack(spacing: 14) {
                StatusDot(color: l.color)
                VStack(alignment: .leading, spacing: 2) {
                    Text(m.label).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink)
                    Text(stateWords(m) + seen).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2)
                    if let root = store.workspaceRoot(for: m.id) {
                        Text(root).font(.mono(12)).foregroundStyle(T.ink3)
                    }
                }
                Spacer(minLength: 8)
                if selected { Icon("check", size: 20, color: T.accent) }
            }
            .padding(.horizontal, 16).padding(.vertical, 12)
            .contentShape(Rectangle())
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(selected ? .isSelected : [])
        }
        .buttonStyle(.plain)
    }

    private func row(_ title: String, _ value: String, mono: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.sans(16, relativeTo: .body)).foregroundStyle(T.ink)
            Spacer(minLength: 12)
            Text(value).font(mono ? .mono(14) : .sans(16, relativeTo: .body)).foregroundStyle(T.ink2).multilineTextAlignment(.trailing)
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }
}
