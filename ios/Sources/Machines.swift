import SwiftUI

extension AppStore {
    func link(of machine: String) -> LinkState {
        liveLinks[machine] ?? .unavailable
    }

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

    /// Macs that are not connected or have setup checks open: the Settings tab's badge.
    var macsNeedingAttention: Int {
        machines.filter { m in link(of: m.id) != .live || readiness(for: m.id).contains { $0.status != .ok } }.count
    }

    func revoke(_ id: String) {
        live?.revoke(id)
        flash("\(id) forgotten")
    }
}

extension EnvironmentValues {
    @Entry var machine: String = "your Mac"
}

extension LinkState {
    /// The word in a Mac section header.
    var stateWord: String {
        switch self {
        case .live: "Connected"
        case .reconnecting: "Connecting"
        case .unavailable, .offline: "Offline"
        }
    }
}

/// A Mac's header over its workspaces: icon, name, link state and model. Shown only with several Macs paired.
struct MacSectionHeader: View {
    @Environment(AppStore.self) private var store
    let mid: String

    var body: some View {
        let link = store.link(of: mid)
        let m = store.machine(for: mid)
        HStack(spacing: 8) {
            Icon(m?.icon ?? "sf.macmini", size: 18)
            Text(store.machineLabel(mid)).font(.sans(15, .semibold, relativeTo: .subheadline)).foregroundStyle(T.ink).lineLimit(1)
            Spacer(minLength: 8)
            StatusDot(color: link.color)
            Text(link.stateWord).font(.sans(13, relativeTo: .footnote)).foregroundStyle(T.ink2).lineLimit(1)
        }
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(store.machineLabel(mid)), \(link.stateWord)")
    }
}

/// One Mac's slice of the workspace list.
struct MacSection {
    let mac: String
    let workspaces: [Workspace]
    let paired: Bool
}

/// Every paired Mac in paired order, empty ones included; workspaces of an unpaired Mac come last.
func macSections(_ list: [Workspace], macs: [String]) -> [MacSection] {
    var order = macs
    for w in list where !order.contains(w.machine) { order.append(w.machine) }
    return order.map { m in MacSection(mac: m, workspaces: list.filter { $0.machine == m }, paired: macs.contains(m)) }
}
