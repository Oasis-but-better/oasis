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
    let version: String
}

extension AppStore {
    static let home = "mac-mini"

    /// The link to one machine. The iPhone being offline takes every machine down with it.
    func link(of machine: String) -> LinkState {
        if mode == .live { return liveLinks[machine] ?? .unavailable }
        if link == .offline || machine == Self.home { return link }
        return otherLinks[machine] ?? .unavailable
    }

    func machine(of ws: String) -> String { workspace(ws)?.machine ?? Self.home }

    /// A machine's detail line in Profile.
    func detail(of m: Machine) -> String {
        if mode == .live {
            switch link(of: m.id) {
            case .live: return "Oasis \(m.version) · \(m.address)"
            case .reconnecting: return "Reconnecting · \(syncedLabel(of: m.id).lowercasedFirst)"
            case .unavailable: return "Not answering · \(syncedLabel(of: m.id).lowercasedFirst)"
            case .offline: return "This iPhone is offline"
            }
        }
        if m.id == Self.home { return link == .live ? "Oasis \(m.version) · up 6 days" : macDetail }
        switch link(of: m.id) {
        case .live: return "Oasis \(m.version) · \(m.address)"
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

    /// Pairs after you confirm the code the Mac shows. The new machine's workspaces sync in.
    func pair(_ m: Machine) {
        withAnimation(.snappy) { machines.append(Machine(id: m.id, model: m.model, icon: m.icon, address: m.address, paired: "Paired today", version: m.version)) }
        otherLinks[m.id] = .live
        flash("Paired with \(m.id)")
    }

    /// Forgets a machine on this iPhone: its token, cache and workspaces leave the phone. Nothing on the machine changes.
    func revoke(_ id: String) {
        if mode == .live {
            live?.revoke(id)
            if live?.machines.allSatisfy({ $0.id == id }) == true { enterDemo(); withAnimation(.snappy) { onboarded = false } }
            flash("\(id) removed from this iPhone")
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
    @Entry var machine: String = AppStore.home
}

// MARK: - Pairing

/// Daemons found on the tailnet. Pairing shows a code on the Mac; you confirm it matches here.
struct PairMachineSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var confirming: Machine?

    var body: some View {
        NavigationStack {
            Page {
                if let m = confirming {
                    Card(padding: 20) {
                        VStack(spacing: 12) {
                            Icon(m.icon, size: 34)
                            Text("Does \(m.id) show this code?").font(.sans(17, .semibold)).foregroundStyle(T.ink)
                            Text("482 913").font(.mono(30, .medium)).foregroundStyle(T.ink)
                            Text("Run oasis pair on the Mac if it shows nothing.").font(.sans(14)).foregroundStyle(T.ink2)
                        }
                        .frame(maxWidth: .infinity)
                    }
                    VStack(spacing: 10) {
                        Button("The codes match") { store.pair(m); dismiss() }.buttonStyle(.oasis(.primary))
                        Button("Cancel") { withAnimation(.snappy) { confirming = nil } }.buttonStyle(.oasis(.quiet))
                    }
                    .environment(\.fullWidthButtons, true)
                } else {
                    SectionLabel(text: "On your tailnet")
                    Card {
                        if store.discoveredMachines.isEmpty {
                            Text("No other Mac runs the Oasis daemon. Install it, then run oasis pair.").font(.sans(15)).foregroundStyle(T.ink2).padding(16)
                        }
                        ForEach(Array(store.discoveredMachines.enumerated()), id: \.element.id) { i, m in
                            if i > 0 { Hairline() }
                            Row(icon: m.icon, title: m.id, detail: "\(m.model) · Oasis \(m.version) · \(m.address)") {
                                Button("Pair") { withAnimation(.snappy) { confirming = m } }.buttonStyle(.oasis(.primary, compact: true))
                            }
                        }
                    }
                    Text("Oasis looks for daemons on the Tailscale account this iPhone signs in to. Nothing is exposed to the internet.").font(.sans(13)).foregroundStyle(T.ink3).padding(.horizontal, 4)
                }
            }
            .floatingHeader(inSheet: true) { CircleButton(icon: "xmark", label: "Cancel") { dismiss() } } center: { HeaderTitle(title: "Pair a machine") } trailing: { HeaderSpacer() }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(T.canvas)
    }
}

/// Every paired machine with its link, plus pairing and revoking. mac-mini, the first machine, opens its settings.
struct MachinesCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    @State private var pairing = false
    @State private var revoking: String?

    var body: some View {
        Card {
            ForEach(store.machines) { m in
                if m.id == AppStore.home {
                    Button { push(.settings(.mac)) } label: {
                        Row(icon: m.icon, title: m.id, detail: store.detail(of: m)) {
                            HStack(spacing: 10) { StatusDot(color: store.link(of: m.id).color); Chevron() }
                        }
                    }
                    .buttonStyle(.plain)
                } else {
                    Row(icon: m.icon, title: m.id, detail: store.detail(of: m)) {
                        HStack(spacing: 6) {
                            StatusDot(color: store.link(of: m.id).color)
                            Menu {
                                Button(role: .destructive) { revoking = m.id } label: { Label { Text("Remove from this iPhone") } icon: { MenuGlyph.image("trash", T.danger) } }
                            } label: { Icon("more-horiz", size: 18, color: T.ink3).frame(width: 32, height: 32).contentShape(Rectangle()) }
                            .accessibilityLabel("Actions for \(m.id)")
                        }
                    }
                }
                Hairline()
            }
            Row(icon: "sf.iphone", title: "This iPhone", detail: "iPhone 17 Pro · paired Nov 21") { EmptyView() }
            Hairline()
            Button { pairing = true } label: {
                Row(icon: "plus", title: "Pair a machine", detail: "Another Mac with the Oasis daemon", iconColor: T.accent, titleColor: T.accent) { EmptyView() }
            }
            .buttonStyle(.plain)
        }
        .sheet(isPresented: $pairing) { if store.mode == .live { LivePairSheet() } else { PairMachineSheet() } }
        .confirmSheet("Remove \(revoking ?? "") from this iPhone?", isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }),
                      message: "This iPhone forgets its token and cached workspaces. Workers keep running on the Mac; pair again to see them.",
                      confirm: "Remove") { if let id = revoking { store.revoke(id) } }
    }
}
