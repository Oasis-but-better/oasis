import SwiftUI

// MARK: - Machines

/// A Mac running the Oasis daemon on your tailnet. The iPhone pairs with each one and keeps a
/// separate link, cache and sync position per machine. A workspace lives on the machine where it
/// was created; its folder, workers and session never move.
struct Machine: Identifiable, Hashable {
    /// The MagicDNS name, which is also the display name.
    let id: String
    let model: String
    let icon: String
    let address: String
    let paired: String
    var version: String
    /// The Mac's display name from its snapshot ("MacBook Pro"). Empty until one arrives.
    var name: String = ""
    var label: String { name.isEmpty ? id : name }
}

extension AppStore {
    nonisolated static let home = "mac-mini"

    /// The link to one machine. The iPhone being offline takes every machine down with it.
    func link(of machine: String) -> LinkState {
        if mode == .live { return liveLinks[machine] ?? .unavailable }
        if link == .offline || machine == Self.home { return link }
        return otherLinks[machine] ?? .unavailable
    }

    /// The selected machine's id: the saved pick while it is still paired, else the first machine.
    var selectedMachineID: String {
        machines.contains { $0.id == selectedMachineRaw } ? selectedMachineRaw : primaryMachineName
    }
    var selectedMachine: Machine? { machines.first { $0.id == selectedMachineID } }
    var selectedMachineLabel: String { selectedMachine?.label ?? primaryMachineLabel }

    /// The first machine: its name, or "your Mac" while none is connected. Live mode never shows the demo's mac-mini.
    var primaryMachineName: String { machines.first?.id ?? "your Mac" }

    /// The machine a workspace lives on, for status lines and banners.
    /// The primary Mac's display name ("MacBook Pro"), for text. Keys and commands use `primaryMachineName`.
    var primaryMachineLabel: String { machines.first?.label ?? "your Mac" }

    /// The display name of the Mac a workspace lives on, for text.
    func machineName(for workspaceID: String) -> String {
        let id = machine(of: workspaceID)
        return machines.first { $0.id == id }?.label ?? id
    }

    /// The id of the Mac a workspace lives on: the key for links and commands.
    func machine(of ws: String) -> String { workspace(ws)?.machine ?? primaryMachineName }

    /// A machine's detail line in Profile.
    func detail(of m: Machine) -> String {
        if mode == .live {
            switch link(of: m.id) {
            case .live: return "Oasis \(m.version)"
            case .reconnecting: return "Reconnecting · \(syncedLabel(of: m.id).lowercasedFirst)"
            case .unavailable: return "Not answering · \(syncedLabel(of: m.id).lowercasedFirst)"
            case .offline: return "This iPhone is offline"
            }
        }
        if m.id == Self.home { return link == .live ? "Oasis \(m.version)" + (macUptime.map { " · up \($0)" } ?? "") : macDetail }
        switch link(of: m.id) {
        case .live: return "Oasis \(m.version)"
        case .unavailable: return "Not answering · lid closed since 8:40 AM"
        case .reconnecting: return "Reconnecting"
        case .offline: return "This iPhone is offline"
        }
    }

    /// Machines on the tailnet that run the daemon but are not paired yet.
    var discoveredMachines: [Machine] {
        [Machine(id: "studio", model: "Mac Studio", icon: "sf.macstudio", address: "100.91.4.22", paired: "", version: "0.1.0")]
            .filter { d in !machines.contains { $0.id == d.id } }
    }

    /// Connects a Mac found on the tailnet. Its workspaces sync in.
    func pair(_ m: Machine) {
        withAnimation(.snappy) { machines.append(Machine(id: m.id, model: m.model, icon: m.icon, address: m.address, paired: "Connected today", version: m.version)) }
        otherLinks[m.id] = .live
        flash("Connected to \(m.id)")
    }

    /// Forgets a machine on this iPhone: its token, cache and workspaces leave the phone. Nothing on the machine changes.
    func revoke(_ id: String) {
        if mode == .live {
            live?.revoke(id)
            if live?.machines.allSatisfy({ $0.id == id }) == true { leaveLive(); withAnimation(.snappy) { onboarded = false } }
            flash("\(id) forgotten")
            return
        }
        guard id != Self.home else { return }
        let gone = Set(workspaces.filter { $0.machine == id }.map(\.id))
        withAnimation(.snappy) {
            machines.removeAll { $0.id == id }
            workspaces.removeAll { gone.contains($0.id) }
            tasks.removeAll { gone.contains($0.workspace) }
            prs.removeAll { gone.contains($0.workspace) }
            plans = plans.filter { !gone.contains($0.value.workspace) }
        }
        waitingActions.removeAll { $0.machine == id }
        otherLinks[id] = nil
        flash("\(id) removed from this iPhone")
    }
}

extension EnvironmentValues {
    /// The machine the current screen's workspace lives on; controls that need it check its link.
    @Entry var machine: String = "your Mac"
}

// MARK: - Connecting

/// Macs of the same Tailscale account that run Oasis. The tailnet is the login, so one tap connects.
struct PairMachineSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Page {
                SectionLabel(text: "On your tailnet")
                Card {
                    if store.discoveredMachines.isEmpty {
                        Text("No other Mac runs Oasis. Install it there and run oasis.").font(.sans(15)).foregroundStyle(T.ink2).padding(16)
                    }
                    ForEach(Array(store.discoveredMachines.enumerated()), id: \.element.id) { i, m in
                        if i > 0 { Hairline() }
                        Row(icon: m.icon, title: m.label, detail: "\(m.model) · Oasis \(m.version) · \(m.address)") {
                            Button("Connect") { store.pair(m); dismiss() }.buttonStyle(.oasis(.primary, compact: true))
                        }
                    }
                }
                Text("Oasis finds Macs on the Tailscale account this iPhone uses. Nothing is exposed to the internet.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Cancel") { dismiss() } } center: { HeaderTitle(title: "Connect a Mac") } trailing: { HeaderSpacer() }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }
}

/// Every machine with its link, plus connecting and forgetting. The first machine opens its settings.
struct MachinesCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @State private var pairing = false
    @State private var revoking: String?

    var body: some View {
        Card {
            ForEach(store.machines) { m in
                if m.id == store.primaryMachineName {
                    Button { push(.settings(.mac)) } label: {
                        Row(icon: m.icon, title: m.label, detail: store.detail(of: m)) {
                            HStack(spacing: 10) { StatusDot(color: store.link(of: m.id).color); Chevron() }
                        }
                    }
                    .buttonStyle(.plain)
                } else {
                    Row(icon: m.icon, title: m.label, detail: store.detail(of: m)) {
                        HStack(spacing: 6) {
                            StatusDot(color: store.link(of: m.id).color)
                            Menu {
                                Button(role: .destructive) { revoking = m.id } label: { Label { Text("Forget this Mac") } icon: { MenuGlyph.image("trash", T.danger) } }
                            } label: { Icon("more-horiz", size: 18, color: T.ink3).frame(width: 32, height: 32).contentShape(Rectangle()) }
                            .accessibilityLabel("Actions for \(m.id)")
                        }
                    }
                }
                Hairline()
            }
            Row(icon: "sf.iphone", title: "This iPhone", detail: store.mode == .live ? UIDevice.current.name : "iPhone 17 Pro · paired Nov 21") { EmptyView() }
            Hairline()
            Button { pairing = true } label: {
                Row(icon: "plus", title: store.mode == .live ? "Connect another Mac" : "Connect another Mac", detail: store.mode == .live ? "Type its name on your tailnet" : "Another Mac with the Oasis daemon", iconColor: T.accent, titleColor: T.accent) { EmptyView() }
            }
            .buttonStyle(.plain)
        }
        .sheet(isPresented: $pairing) { if store.mode == .live { LivePairSheet() } else { PairMachineSheet() } }
        .confirmSheet("Forget \(revoking ?? "")?", isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }),
                      message: "This iPhone drops its cached workspaces. Workers keep running on the Mac. Connect again to see them.",
                      confirm: "Forget") { if let id = revoking { store.revoke(id) } }
    }
}

// MARK: - Machine pane

/// The sheet behind Home's header pill. One machine: its detail. Several: pick the one Home shows.
/// The pick is app-side only; every paired machine keeps its own link either way.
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
                    settingsLink
                } else if let m = store.machines.first {
                    Card {
                        row("Name", m.label)
                        Hairline()
                        row("State", stateWords(m))
                        if !m.model.isEmpty { Hairline(); row("Model", m.model) }
                        Hairline()
                        row("Oasis", m.version)
                        if m.id == store.primaryMachineName, let up = store.macUptime { Hairline(); row("Up", up) }
                        if !m.address.isEmpty { Hairline(); row("Address", m.address, mono: true) }
                        if m.id == store.primaryMachineName, !store.readiness.isEmpty {
                            let open = store.readiness.filter { $0.status != .ok }
                            Hairline()
                            row("Readiness", open.isEmpty ? "All \(store.readiness.count) checks pass" : "\(store.readiness.count - open.count) of \(store.readiness.count) ready")
                        }
                    }
                    settingsLink
                } else {
                    Text("No machine is connected.").font(.sans(16)).foregroundStyle(T.ink2)
                }
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Close") { dismiss() } } center: { HeaderTitle(title: store.machines.count > 1 ? "Your machines" : (store.machines.first?.label ?? "Machine")) } trailing: { HeaderSpacer() }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }

    private func stateWords(_ m: Machine) -> String {
        switch store.link(of: m.id) {
        case .live: return "Online"
        case .reconnecting: return "Reconnecting"
        case .unavailable: return "Not answering"
        case .offline: return "This iPhone is offline"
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
                    if m.label != m.id { Text(m.id).font(.mono(12)).foregroundStyle(T.ink3) }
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

    /// The settings page holds the first machine's data only, so it opens for that one.
    private var settingsLink: some View {
        let other = store.selectedMachineID != store.primaryMachineName
        return Button { dismiss(); push(.settings(.mac)) } label: {
            Card { Row(icon: "settings", title: "Machine settings", detail: other ? "Opens \(store.primaryMachineLabel)" : "Readiness, keep awake, accounts") { Chevron() } }
        }
        .buttonStyle(.plain)
    }
}
