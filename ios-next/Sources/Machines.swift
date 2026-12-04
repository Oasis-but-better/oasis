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

    /// Macs that are not connected or have setup checks open: the Settings tab's badge.
    var macsNeedingAttention: Int {
        machines.filter { m in link(of: m.id) != .live || readiness(for: m.id).contains { $0.status != .ok } }.count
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
