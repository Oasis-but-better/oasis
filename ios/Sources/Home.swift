import SwiftUI

/// One card per Mac with an open setup check, at the top of Settings. Each opens that Mac's page.
/// With two or more Macs paired, a card is titled "<Mac>: N items need attention".
struct MacSetupCards: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        ForEach(store.machines) { m in
            MacSetupCard(machine: m)
        }
    }
}

/// One Mac's open setup checks (hidden until a check is not green). Opens that Mac's page.
struct MacSetupCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.push) private var push
    let machine: Machine

    var body: some View {
        let open = store.readiness(for: machine.id).filter { $0.status != .ok }
        if !open.isEmpty {
            let count = "\(open.count) \(open.count == 1 ? "item needs" : "items need") attention"
            Button { push(.settings(.mac(machine.id))) } label: {
                Card {
                    HStack(spacing: 12) {
                        StatusDot(color: open.contains { $0.status == .fail } ? T.danger : T.warning)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(store.multiMac ? "\(machine.label): \(count)" : count).font(.sans(16, .semibold)).foregroundStyle(T.ink)
                            Text(open.map(\.title).joined(separator: " · ")).font(.sans(13)).foregroundStyle(T.ink2).lineLimit(1)
                        }
                        Spacer()
                        Chevron()
                    }
                    .padding(.horizontal, 16).padding(.vertical, 14)
                }
            }
            .buttonStyle(.plain)
        }
    }
}
